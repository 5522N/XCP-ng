# host_maintenance (roadmap 2.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One owner-approved plan (`host_maintenance`, Touch ID) runs a whole host reboot or power-off cycle: guests down in order, host down, wait, host back, guests up, checks. It survives a Mac restart and can be stopped safely. A second owner verb (`host_guests_up`) starts the guests that a cycle left down.

**Architecture:** The guest-down / host-down / guest-up steps move out of `firmware-apply.sh` into a shared zsh library (`scripts/lib/host-cycle.zsh`), with a small Python helper that is the only writer of the per-plan state file (`scripts/lib/cycle-state.py`). `firmware-apply.sh` and the new `host-maintenance.sh` both call it. The broker gains the two verbs, a `resuming` status that re-attaches a job after a Mac restart, a Stop route, and pure helpers in a new `broker/maintenance.ts`. The agent gains two change tools and the console a running-plan card with a Stop button.

**Tech Stack:** zsh (scripts and stub tests), Python 3 stdlib (`/usr/bin/python3 -I`, state file), Node 24 TypeScript run directly (broker, agent), headless-Chrome UI tests (existing `web-dev/`).

**Spec:** `docs/superpowers/specs/2026-12-11-host-maintenance-design.md` (binding, including the owner's decisions and Claude Code's calls marked in it). Phase 13 background: `docs/superpowers/specs/2026-12-10-firmware-updates-design.md`, plan `docs/superpowers/plans/2026-12-10-firmware-updates.md`.

## Global Constraints

- AGENTS.md is binding for every task. No IP address, MAC, domain, guest VM name or user name from the site in any tracked file. Fixtures use the RFC 5737 ranges and the self-test ranges the hook allows. Copy the fixture `site.conf` block from `firmware-apply-stubtest.sh`; do not invent new values.
- Secrets are never printed. Nothing here reads the Keychain except through the existing scripts (`ilo-redfish.sh`, `xo-api.sh`, `autopilot-ctl.sh`).
- Only the owner approves. Both new verbs need the owner's passkey (`decision.via === "passkey"`), never policy, a window or the autopilot. Stop needs no Touch ID and is NEVER exposed as an MCP tool or an agent (model) tool.
- No builder makes a live host change. Stub tests, `HOSTMAINT_DRYRUN=1` and `FWAPPLY_DRYRUN=1` only. The live proof is Task 11, run by the controller with the owner present.
- Builders work in their own git worktree. The controller copies in `projects/xcpng-migration/site.conf`, `projects/management-agent/remediation.json`, `projects/management-agent/agent/model.conf` and `projects/xcpng-migration/LOG.md`, and links `node_modules`. Parallel test runs use their own temporary directories (`mktemp -d`, a unique `--basetemp`-style folder per builder).
- The job never presses the iLO power button or sends any iLO power action. It reads the iLO's `PowerState` only, with the read-only monitor account (`ILO_USER_ITEM=ILO_MONITOR_USER ILO_PW_ITEM=ILO_MONITOR_PASSWORD`). Power-off goes through dom0 (`xe host-disable` + `xe host-shutdown`).
- Exact values, pinned from the spec:
  - Waits: `T_DOM0_BACK=1200` (new boot id, 20 min), `T_XO=900` (XO API, 15 min), `T_HEALTH=900` (host-health all PASS, 15 min), `T_ADDR=600` (addresses, 10 min), `T_ARC=600` (Azure Arc Connected, 10 min). Unchanged from firmware-apply.sh: `T_HALT=300`, `T_SHUT=660`, `T_CALL=60`.
  - Power-off reminders: first after `T_REMIND_FIRST=7200` (2 h), then every `T_REMIND_EVERY=21600` (6 h), counted from the `host_off` time. After a resume, the next reminder is the next slot after now: overdue slots are skipped, never sent in a burst.
  - Last line: `MAINT_OK <mode>` or `MAINT_FAILED <mode> <code>: <detail>`, where `<mode>` is `reboot`, `poweroff` or `guests-up`. Nothing is printed after it. A dry run ends `MAINT_DRYRUN <mode> nothing changed`, which never settles a plan as done.
  - Dry run: `HOSTMAINT_DRYRUN=1` exactly. Any other non-empty value is refused in one line (`MAINT_FAILED <mode> args: …`).
  - State file: `~/.local/share/vmh000-xcpng/maintenance/<plan id>.json`, file mode 600, folder mode 700.
  - State names, in order: `recorded` → `guests_down` → (`flashed`, firmware only) → `host_off` | `host_rebooting` → `host_back` → `guests_up` → `checks_ok` → `done`. Final states: `done`, `failed`, `stopped`, `held_unhealthy`.
  - Push texts (fixed, no VM names, no guest text). `PUSH` is normal priority, `PUSH!` is emergency:
    - `PUSH maintenance: guests shutting down`
    - `PUSH host is off: safe to work on it` (poweroff)
    - `PUSH host rebooting` (reboot)
    - `PUSH host back: starting guests`
    - `PUSH maintenance done: all guests up`
    - `PUSH! maintenance FAILED: <code>`
    - `PUSH host still off: guests are down` (reminder)
    - `PUSH! host back but unhealthy: guests held down`
    - `PUSH maintenance stopped: host is off, guests are down; power on and approve 'start guests' when ready`
    - `PUSH maintenance stopped before the host went down: guests restarted`
- British English in prose and comments; zsh conventions of AGENTS.md (EXIT traps at the top level, `&&` chains, `${(qq)…}` across ssh, no variable named `path`). Every touched file must parse with its real parser (`zsh -n`, `bash -n`, `python3 -m py_compile`, `module.stripTypeScriptTypes`).

## Rulings on spec ambiguities (binding for builders)

1. **State file format.** "Appends a line" to a `.json` file means JSON Lines: one JSON object per line, appended and fsynced. Line 1 is the `recorded` record. Later lines are `{"step":…,"at":…}` (plus a few named fields) or `{"run":{"pid":N,"start":"<ps lstart>"},"at":…}`. The only writer is `scripts/lib/cycle-state.py`. The broker reads with its own TypeScript reader (`maintenance.ts readCycleState`), which applies the same shapes. The "last step" is the last line that has a `step`.
2. **`stopped` vs `host_guests_up`.** `stopped` means the broker never resumes that plan. Whether `host_guests_up` may run is a separate rule (`guestsUpEligible`): the cycle's plan is final and its state is not `done`. So a Stop while the host is off stays eligible. A guests-up on a cycle whose guests never went down starts nothing; it is idempotent, so that is harmless.
3. **Push case and priority.** Push texts are lower case as listed in the spec's push list. Priorities are as in Global Constraints. A held or stopped ending sends its own text only, never the generic `maintenance FAILED`.
    - A Stop before any guest went down sends no push.
    - A Stop during guests down (back-out done) sends `maintenance stopped before the host went down: guests restarted`.
    - A resume back-out that cannot reach dom0 within `T_DOM0_BACK` restarts nothing. It ends `MAINT_FAILED <mode> resumed` with `guests_held` true and `PUSH! maintenance FAILED: resumed`, never the "guests restarted" text. It is probably a power-off that landed before its marker.
    - One push text is not in the spec: ruling 4's `host is on but dom0 is not answering`.
4. **Power-off wait after PowerState On.** No timeout ends the wait. After the iLO reads On, the job waits for a new boot id. If none comes within `T_DOM0_BACK`, it sends `PUSH! host is on but dom0 is not answering: check the iLO` once and keeps waiting. Reminders continue.
5. **Power-off not confirmed.** `T_OFF=600`. If the iLO does not read `Off` within 10 min of `host-shutdown`:
   - dom0 still answers with the OLD boot id: run `xe host-enable`, bring the guests back, end `MAINT_FAILED poweroff not-off`;
   - dom0 does not answer: send `PUSH! maintenance FAILED: not-off`, end `MAINT_FAILED poweroff not-off` and start no guests (as firmware's dom0-timeout).
6. **Stop after the point of no return.** A Stop during a reboot, the wait after it, or guests up or checks changes nothing. The job logs `stop requested after the host went down: finishing the cycle` and ends with whatever the checks give (`MAINT_OK` when they pass). A Stop during the power-off wait, before the iLO reads On, ends at once. Once the iLO reads On, a Stop finishes the cycle.
7. **Health hold and the autopilot.** In `held_unhealthy` (and after a Stop while the host is off) the autopilot stays OFF. Otherwise it would start the held keep-running guests. `host_guests_up` restores it from the recorded prior state.
8. **Firmware resume boundary.** Firmware writes `flashed` after a cleanly read smart-component exit code. It writes `host_back` once XO answers after the reboot, or right after `flashed` when the exit code is 0 (the host never went down). The broker never resumes a firmware plan whose last step is `guests_down`, `flashed` or `host_rebooting`: the plan ends `interrupted` and the owner gets a push to look. From `host_back` onwards a resumed firmware job reads the version back, removes the package, starts the guests and runs the checks. From `recorded` (guests still going down, nothing flashed) it backs out.
9. **Who resumes firmware.** `firmware-apply.sh <key> <sha256>` with environment `FWAPPLY_RESUME=1` and `FWAPPLY_PLAN_ID=<plan id>`. The arguments are unchanged, so the phase 13 check `args 2 <key> <sha>` still holds. Its last line is still `FIRMWARE_OK <key> <to>` / `FIRMWARE_FAILED …`.
10. **Stop scope.** Stop is for `host_maintenance` only. The broker refuses a Stop of `host_firmware` and `host_guests_up` (409). Phase 13's TERM handling stays as it is.
11. **Who proposes `host_guests_up`.** The agent, when the owner asks, with args `{ plan: <cycle plan id> }`.
    - The broker also proposes it by itself, with key `console-guests-up-<cycle plan id>[-<n>]` (so the console runs it after approval). It does this for a `host_maintenance` plan that ended with guests held (final line with `guests_held: true`: `held_unhealthy`, a Stop while the host was off, or a failure after `guests_down`), at the first poll where the verb's gate passes, which needs the host reachable again (ruling 14).
    - If that card expires unapproved while the cycle is still eligible, the broker proposes it again with the next suffix, at most once per 24 h and at most 7 times.
    - Firmware cycles are never auto-proposed.
    - The `host_guests_up` gate is NOT `maintenanceRefusal`: it is lock, A1/A2, host reachable and `guestsUpEligible`. The guests come from the state file and XO's list is not needed (XO may be the thing that is down).
12. **Resume limits and the lock.** At most `MAINT_RESUME_MAX = 3` resumes per plan.
    - A resume needs proof that the script itself is dead (its `run` line's pid gone, or alive with another start time), not only the `zsh -c` wrapper.
    - The broker first releases the plan's OWN old lock record (`lockRelease(holder(p))`, by holder name, as `settle()` does today), then takes it again. A reused pid of the dead wrapper can therefore never keep the lock for ever.
    - While the operation lock is held by someone else, the plan stays `resuming` and is retried at every poll.
13. **Resume logs and pushes.** Resume run n (1, 2, 3) logs to `plans/<id>.r<n>.log` with exit file `plans/<id>.r<n>.exit`. `pushes.offset` resets to 0 and `pushes.sent` carries over. The push cap is per plan: `MAINT_PUSH_MAX = 40` for `host_maintenance` and `host_guests_up`, 10 for `host_firmware` (unchanged). Reminders stop after `T_REMIND_MAX=20`, so the cap leaves room for the ending pushes.
14. **Refusal list.** The `host_maintenance` gate is exactly the spec's refusals. It does NOT copy `firmwareGate`'s host-reboot rules (no alert-finding rule, no 26 h backup rule). "The hardware monitor reports the host unreachable" CANNOT be read from `silentSince`: `decideHung` (hw-rules.ts) clears it whenever the iLO power is not On, so a powered-off host shows `null`. Instead:
    - hardware.ts keeps the last tick's probes and exposes a read-only `hostReachable(): { reachable: boolean | null; at: string | null }`.
    - `reachable` is `true` when the probes are at most 2 min old, power is `On` and dom0 or XAPI answered; `false` when they are fresh and not; `null` when there are no fresh probes.
    - `HwGate` gains `host_reachable: boolean | null`, and both gates refuse unless it is `true`.
    - No hardware status at all is also a refusal (fail closed).
15. **"Existing tests pass unchanged"** means every existing case and assertion is kept word for word. Only fixture set-up may change: the file copy lists in `firmware-apply-stubtest.sh` and `firmware-apply-test.sh` section 9 gain `lib/host-cycle.zsh` and `lib/cycle-state.py`, and the `sed` of `T_*` keeps working because the `T_*` lines stay in `firmware-apply.sh`.
16. **Health after a long power-off.** `host-health.sh` gains `HOST_HEALTH_OFF_S=<seconds>` (digits only, at most 2592000). It extends the SD config backup age limit (129600 s) by that many seconds: dom0 makes no backup while it is off. `host-maintenance.sh` passes the time between `host_off` and `host_back`. Every other check is unchanged.
17. **Console job log.** The console has no job-log view yet. A running card shows the last 15 lines through a new agent route `GET /api/plans/<id>/job?lines=N`, which proxies the broker's existing `GET /v1/plans/<id>/job`. There is no new tab.

## Review Focus

1. **A power-off longer than 36 h.** dom0 takes no config backup while off, so `host-health.sh` check 9 fails. Expected: the guests still come back. Test: Task 2, `host-maintenance-test.sh` "HOST_HEALTH_OFF_S extends only the pool-db age limit".
2. **A multi-day power-off wait.** The console lists only the 10 newest decisions, so the running plan and its Stop button must not fall off the page. Test: Task 9, ui-test "running host_maintenance card shows Stop even with 10 newer decisions".
3. **Stub tests shorten every wait.** The real values (20/15/15/10/10 min, 2 h, 6 h, 10 min) must still be in the source. Test: Task 2, "pinned time limits are the spec's".
4. **The wrapper dies but the script lives** (someone kills the `zsh -c` wrapper). `settle()` must not start a resume beside a live job, which would start guests twice. Test: Task 7, "a live run pid in the state file blocks the resume".
5. **Another claimant holds the operation lock after a Mac restart** (the patch run, an autopilot runbook). The plan stays `resuming` and starts once the lock is free; it never falls to `interrupted`. Its own stale record never blocks it. Test: Task 7, "lock held at resume: stays resuming, retried, then started" (with a DIFFERENT holder) and "the plan's own old lock record is released, then re-taken".

Next most likely, also pinned by tests:
- A Stop pressed in the first seconds, before the state file exists. Task 7, "Stop before recorded reaches the script".
- A powered-off host read as "reachable" by the gate. Task 6, "host_reachable false or null refuses".

---

## File structure

| File | Task | Responsibility |
|---|---|---|
| `projects/xcpng-migration/scripts/lib/host-cycle.zsh` (new) | 1 | Shared cycle functions, lifted from firmware-apply.sh, plus power-off, iLO power read and state helpers |
| `projects/xcpng-migration/scripts/lib/cycle-state.py` (new) | 1 | The only writer and the shell-side reader of the state file |
| `projects/xcpng-migration/scripts/host-cycle-test.sh` (new) | 1 | Stub unit test of the library and cycle-state.py |
| `projects/xcpng-migration/scripts/firmware-apply.sh` | 1, 4 | Refactored onto the library (1); state file and resume (4) |
| `projects/xcpng-migration/scripts/firmware-apply-stubtest.sh`, `firmware-apply-test.sh` | 1, 4 | Copy lists gain `lib/` (1); resume cases (4) |
| `projects/xcpng-migration/scripts/host-maintenance.sh` (new) | 2, 3 | The job: modes (2); resume, Stop, guests-up (3) |
| `projects/xcpng-migration/scripts/host-maintenance-test.sh` (new) | 2 | Parse, dry runs, refusals, constants, host-health allowance |
| `projects/xcpng-migration/scripts/host-maintenance-stubtest.sh` (new) | 2, 3 | Live paths against stubs |
| `projects/xcpng-migration/scripts/host-health.sh` | 2 | `HOST_HEALTH_OFF_S` |
| `projects/management-agent/broker/maintenance.ts` (new) | 5 | Pure helpers: state reader, resume decision, gate, card texts, constants |
| `projects/management-agent/broker/maintenance-selftest.ts` (new), `broker/fixtures/maintenance/*.json` (new) | 5, 6, 7 | Broker self-test of the above and of the verbs |
| `projects/management-agent/broker/plans.ts`, `plans-selftest.ts` (export `world`) | 6, 7 | Verbs, execute, pushes (6); resuming, Stop, auto-proposal, firmware resume (7) |
| `projects/management-agent/broker/broker.ts`, `broker/hardware.ts`, `broker/hardware-selftest.ts` | 5, 6, 7 | Self-test wiring (5), `hostReachable` and `host_reachable` (6), Stop route (7) |
| `projects/management-agent/agent/src/writes.ts`, `skills.ts`, `incidents.ts`, `triage-context.ts` | 8 | Agent tools, instructions, host windows, `resuming` |
| `projects/management-agent/agent/src/ui.ts`, `web/approvals.js`, `cli.ts`, `web-dev/fixtures.js`, `web-dev/mock-api.js`, `agent/tests/hostplans-ui-test.ts` (new) | 9 | Running card, Stop, job lines, `cli.ts stop`, no Stop over MCP |
| `AGENTS.md` | 10 | Test-table rows |

## Parallelism

| Wave | Tasks (each in its own worktree) | Waits for |
|---|---|---|
| A | **1** (library + firmware refactor), **5** (broker pure helpers), **8** (agent tools), **9** (console + CLI) | nothing; Interfaces below are frozen |
| B | **2** (job modes), **4** (firmware resume), **6** (broker verbs) | 2 and 4 wait for 1; 6 waits for 5 |
| C | **3** (resume, Stop, guests-up in the job), **7** (broker resume, Stop, auto-proposal) | 3 waits for 2; 7 waits for 6 (and reads 4's env contract) |
| D | **10** (integration: AGENTS.md, full regression, cross-checks) | all of 1-9 |
| E | **11** (live proof, controller with the owner) | 10 and the owner's OK |

Tasks 2 and 4 touch different files (host-maintenance.sh vs firmware-apply.sh). Both treat `lib/` as frozen after Task 1: a library change needed later goes back to the controller, never into a parallel branch. Tasks 6 and 7 are serial on `plans.ts`.

---

### Task 1: Shared library and firmware-apply.sh on it (behaviour unchanged)

**Files:**
- Create: `projects/xcpng-migration/scripts/lib/host-cycle.zsh`, `projects/xcpng-migration/scripts/lib/cycle-state.py`, `projects/xcpng-migration/scripts/host-cycle-test.sh`
- Modify: `projects/xcpng-migration/scripts/firmware-apply.sh` (lines 108-216 helpers and traps, 493-613 dom0 helpers, 647-816 `dom0_rpm` body), `firmware-apply-stubtest.sh` (copy list, l.22-23), `firmware-apply-test.sh` (copy list in section 9, l.~118)

**Interfaces:**
- Consumes: nothing new.
- Produces. The library is sourced as `source $here/lib/host-cycle.zsh`; sourcing defines functions only. Callers must set, before calling anything: `here`, `P`, the `T_*` constants (`T_HALT T_SHUT T_DOM0_BACK T_XO T_HEALTH T_ADDR T_ARC T_CALL`, plus `T_OFF` for power-off), `DRY`, `stop_req`, `CYCLE_ACTOR` (autopilot-ctl actor text), `CYCLE_WHAT` (word in "autopilot switched off for the <what>"; firmware: `update`), and site.conf loaded through `site.sh`.
  - Globals the library owns (`typeset -g`; on_exit handlers read them): arrays `run_uuids down_uuids`, assoc `vname`, scalars `xo_uuid agw_uuid boot0 boot1 went_away ap_prior ap_changed ap_restore_failed rebooting back_missing arc_bad`, and `CYCLE_CODE CYCLE_DETAIL`. These two are set by every failing function: CODE is a firmware-style code word, DETAIL is the base text with no "nothing was flashed"-style suffix.
  - Lifted unchanged (renamed only). `say`, `lim`, `push [-e] <text>` (DRY → nothing), `ap_read`, `SSHO`, `DSSH`, `dom0 <s> <cmd>`, `fwd <s> <fw-dom0.sh cmd> <args…>`, `xo <path> [curl args]`, `power_state <uuid>`, `UUID_RE`, `xo_wait <s>` (keeps its `(( stop_req )) && return 1`), `arc_linux`, `arc_windows`.
  - `cycle_autopilot_off` = old `ap_off` (returns 0/1). `cycle_autopilot_restore` = old `ap_restore`.
  - `cycle_record_guests` returns 0, or 1 with CODE/DETAIL. Failures: `xo` "SITE_XO_UUID is not set in site.conf: the XO VM cannot be told apart"; `xo` "XO did not answer with the VM list"; `guests-state` "a VM is <st> (<name>): a host reboot with it is not a clean path"; `xo` "the XO VM (SITE_XO_UUID) is not in XO's running list"; `prepare` "dom0 did not give its boot id". On success it fills `run_uuids vname xo_uuid agw_uuid boot0` and says "running guests recorded: N (XO VM included)".
  - `cycle_guests_down` returns 0, or:
    - 1 = a guest did not halt (CODE `guest-halt`, DETAIL "<name> did not halt cleanly (state '<st>')");
    - 2 = stop requested at the top of a guest iteration (CODE `stopped`, DETAIL "stop requested while shutting the guests down");
    - 3 = the running-VM check failed (CODE `running-vm`, DETAIL "could not list running VMs on dom0 (exit N)" or "a VM is still running on the host").

    In ALL three failure cases it has already called `cycle_bring_back` (this is the spec's "back out"). Firmware's order (bring back, remove package, restore autopilot) is unchanged because the caller does the rest. The autopilot restore stays with the caller: a departure from the spec's wording, so the firmware final lines stay identical. The shutdown order is unchanged: the others, then the gateway, the XO VM last from dom0.
  - `cycle_assert_none_running` returns 0, or 1 (sets `CYCLE_DETAIL`). It is the `xe vm-list power-state=running is-control-domain=false --minimal` check.
  - `cycle_host_reboot_send` sets `rebooting=1`, sends disable + reboot (the exact dom0 command of l.756), says "host-reboot sent (ssh exit N)…".
  - `cycle_wait_boot <boot0> <limit_s>` = the loop of l.758-785 (sleep 60, then poll every 15 s). Returns 0 (new id in `boot1`, `rebooting=0`), 10 (never rebooted: answered the old id throughout; it has run `xe host-enable` and set `rebooting=0`), or 11 (went away, no new id: touches nothing). It calls the hook `cycle_on_gone` (a function the caller may define; a no-op by default) once, at the first silent read or the first new id.
  - `cycle_wait_xo` = l.788-793. Returns 0 (XO answers), or 1 (CODE `xo`, DETAIL "XO's API did not answer within T_XO s after the reboot").
  - `cycle_host_reboot`, a thin wrapper under the spec's name: `cycle_host_reboot_send`, then `cycle_wait_boot $boot0 $T_DOM0_BACK`, then `cycle_wait_xo`, then the hook `cycle_on_back` (no-op by default), then `cycle_health_wait "$@"`. It returns the first failure's code, or 4 when only health failed. It exists so the spec's function name is real and tested (host-cycle-test.sh: "cycle_host_reboot: send, new id, XO, hooks called once each, health failure → 4"). host-maintenance.sh calls the parts (its resume and power-off paths join the sequence midway) and firmware-apply.sh too (its messages sit between them).
  - `cycle_health_wait [env assignments…]` = old `health_wait`; it passes the assignments to host-health.sh through `env`, and returns 0/1.
  - `cycle_bring_back` = old `bring_back`, unchanged (sets `back_missing`).
  - `cycle_arc_check` = old `arc_check`: prints names, returns 0/1.
  - `cycle_guests_up` = `cycle_bring_back` then `cycle_arc_check` into `arc_bad`. Returns a bit mask: 0 all good, 1 addresses missing, 2 Arc bad, 3 both.
  - New: `cycle_ilo_power` prints `On`, `Off` or empty. It reads `Systems/1/` `PowerState` through `ilo-redfish.sh` with the monitor account, under `lim 45`.
  - New: `cycle_host_poweroff` runs `cycle_assert_none_running` first (1 → CODE `running-vm`). Then it sends `h=$(xe host-list --minimal) && xe host-disable uuid=$h && xe host-shutdown uuid=$h`, and polls `cycle_ilo_power` every 15 s for up to `T_OFF`. Returns 0 (iLO read Off). 20: not off and dom0 answers with the `boot0` id; it has run `xe host-enable`; CODE `not-off`. 21: not off and dom0 silent; CODE `not-off`; touches nothing more.
  - New state helpers (zsh wrappers around cycle-state.py; `CYCLE_STATE` holds the file path):
    - `cycle_state_path <plan id>` prints `~/.local/share/vmh000-xcpng/maintenance/<id>.json`, and makes the folder (mode 700).
    - `cycle_state_init <job> <mode> <plan id> [fw fields]` writes the `recorded` line from the globals.
    - `cycle_state_step <step> [key=value…]` appends a step line.
    - `cycle_state_run` appends this script's `run` line.
    - `cycle_state_load <file>` returns 0/1 and sets `run_uuids vname xo_uuid agw_uuid boot0 ap_prior`, plus `cs_last cs_job cs_mode cs_plan cs_final cs_reached_down cs_host_off_epoch` and, for firmware, `cs_fw_key cs_fw_component cs_fw_version cs_pkg_name cs_up_dir`.
    - Every helper is a no-op returning 0 when `CYCLE_STATE` is empty or `DRY` is 1.
  - `cycle-state.py` (`/usr/bin/python3 -I`), exit 0 ok, 1 with one `ERROR <why>` line:
    - `init <file> <json>` creates the file (O_EXCL, mode 600), validates and writes line 1. Line 1 holds `v:1`, `step:"recorded"`, `at` (ISO UTC), `job` (`maintenance`|`firmware`), `mode` (`reboot`|`poweroff`|`firmware`), `plan` (`^p-[a-z0-9]{10,40}$`), `boot0` (`^[0-9a-f-]{36}$`), `xo_uuid` (uuid), `agw_uuid` (uuid or ""), `ap_prior` (`on`|`off`), `guests` (`[{uuid,name}]`, recorded order; name control-stripped, at most 60 characters). Firmware adds `key`, `component`, `version`, `pkg_name`, `up_dir`.
    - `step <file> <step> [k=v…]` checks the step against the names above. The only keys it accepts are `guests_held` (`0`/`1` → bool) and `rc` (digits).
    - `run <file> <pid>` writes `{"run":{"pid":N,"start":S},"at":…}`. S is `ps -o lstart= -p N` run with `LC_ALL=C TZ=UTC`, trimmed: the same text as `plans.ts processStart`.
    - `load <file>` prints shell-safe lines: `LAST <step>`, `JOB`, `MODE`, `PLAN`, `BOOT0`, `XO`, `AGW <uuid|->`, `AP`, `GUEST <uuid> <name>` (one per guest, in order), `FINAL 0|1`, `REACHED_DOWN 0|1`, `HOSTOFF <epoch|->`, and `FW <key> <component> <version> <pkg_name> <up_dir>` for firmware. Every value passes the strict shape first. Any bad line → `ERROR`.

- [ ] **Step 1: Write the failing test `host-cycle-test.sh`.** It uses the stub style of `firmware-apply-stubtest.sh` (a temporary tree; HOME temporary; ssh, curl and sleep shims; xo-api.sh, ilo-redfish.sh, autopilot-ctl.sh and host-health.sh stubs; a fake host in a state folder). A small driver script sources the library and calls one function per case. Checks, one PASS/FAIL line each, exit = failures:
  - "cycle-state: init writes mode 600 in a 700 folder; a second init refuses"
  - "cycle-state: step rejects an unknown step and an unknown key"
  - "cycle-state: load round-trips guests in order, AGW -, HOSTOFF epoch after a host_off step"
  - "cycle-state: a hand-edited line with a bad uuid or a newline in a name → ERROR"
  - "cycle-state: run line start equals `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>`"
  - "record: a Paused VM → 1, CODE guests-state, nothing shut"
  - "record: SITE_XO_UUID unset → 1, CODE xo"
  - "guests_down: order is others, gateway, XO from dom0 (xe vm-shutdown)"
  - "guests_down: a stuck guest → 1, CODE guest-halt, halted ones started again (XO first, then the gateway), XO never shut"
  - "guests_down: stop_req=1 before the second guest → 2, CODE stopped, first guest started again"
  - "guests_down: a VM still running after the halts → 3, CODE running-vm, halted guests started again"
  - "wait_boot: new id → 0; old id throughout → 10 and host-enable sent; old id then silence → 11 and no host-enable"
  - "poweroff: host-shutdown sent after the running-VM check; iLO Off → 0; the iLO is read with ILO_MONITOR_USER only and no iLO POST/PATCH is ever made"
  - "poweroff: iLO stays On and dom0 answers boot0 → 20, host-enable sent; iLO stays On and dom0 silent → 21, no host-enable"
  - "guests_up: XO started first when halted, then the gateway; Arc names reported in arc_bad"
  - "state helpers are no-ops when CYCLE_STATE is empty"

- [ ] **Step 2: Run it to see it fail.** Run `zsh projects/xcpng-migration/scripts/host-cycle-test.sh`. Expected: FAIL (the library does not exist).

- [ ] **Step 3: Write `cycle-state.py`**, with the interface above. Comment on each subcommand its inputs, outputs and failure lines.

- [ ] **Step 4: Write `lib/host-cycle.zsh`.** Move the code; do not rewrite it. Each function body is the firmware-apply.sh text with only two kinds of edit: `undo_and_fail`/`fail` become `CYCLE_CODE=…; CYCLE_DETAIL=…; return N`, and the renames above. Each function gets a header comment: inputs (globals read), outputs (globals set), return codes. Add `cycle_host_poweroff`, `cycle_ilo_power` and the state helpers.

- [ ] **Step 5: Refactor `firmware-apply.sh` onto it.**
  - Keep the `T_*` block and `CYCLE_ACTOR="firmware-apply.sh (broker job, $key_safe)"`, `CYCLE_WHAT=update`. Source the library just after `set -u … P=${here:h}`; if it is missing, use `refuse args "lib/host-cycle.zsh is missing"`.
  - Rename the calls in `finish`, `on_exit`, `undo_and_fail` and `dom0_rpm` to the `cycle_*` names.
  - After a library failure, firmware appends its own suffixes, so every final line is byte-identical to today. `cycle_guests_down` failures go to `fw_cleanup_and_fail <code> <detail>` = package cleanup + `fail`, with no second bring-back and with `back_missing` appended as `undo_and_fail` does now:
    - 1 → `fw_cleanup_and_fail guest-halt "$CYCLE_DETAIL; nothing was flashed, the host was not rebooted"`;
    - 2 → `stopped "…; nothing was flashed"`;
    - 3 → `running-vm "$CYCLE_DETAIL; nothing was flashed"`.
  - Firmware pushes stay in firmware-apply.sh.

- [ ] **Step 6: Update only the copy lists** in `firmware-apply-stubtest.sh` (also `mkdir -p $X/scripts/lib` and copy both lib files) and `firmware-apply-test.sh` section 9 (`$LT/scripts/lib`). No case or assertion text changes.

- [ ] **Step 7: Run every test.** Expected: all PASS, with the same case count as before for the two firmware tests (record the counts before Step 4):
  ```
  zsh projects/xcpng-migration/scripts/host-cycle-test.sh
  zsh projects/xcpng-migration/scripts/firmware-apply-test.sh
  zsh projects/xcpng-migration/scripts/firmware-apply-stubtest.sh
  zsh -n projects/xcpng-migration/scripts/lib/host-cycle.zsh && zsh -n projects/xcpng-migration/scripts/firmware-apply.sh
  /usr/bin/python3 -m py_compile projects/xcpng-migration/scripts/lib/cycle-state.py
  ```
  Also run a dry run of each shipped catalogue entry with its real SHA-256 (`FWAPPLY_DRYRUN=1 zsh projects/xcpng-migration/scripts/firmware-apply.sh <key> <sha256>`). Expected: `FIRMWARE_DRYRUN <key> <version> package verified; nothing changed`, the same as on master. `fw-dom0-sbxtest.sh` is unaffected: it drives `host/fw-dom0.sh` only, which does not change. Say so in the report; it needs a sandbox, so do not run it.

- [ ] **Step 8: Commit.** `git add` the lib folder, both scripts and both firmware tests, and commit with `git commit -m "host-cycle: shared cycle library lifted from firmware-apply.sh (behaviour unchanged), cycle-state.py, stub unit test"`.

---

### Task 2: host-maintenance.sh, both modes, health hold, dry run

**Files:**
- Create: `projects/xcpng-migration/scripts/host-maintenance.sh`, `host-maintenance-test.sh`, `host-maintenance-stubtest.sh`
- Modify: `projects/xcpng-migration/scripts/host-health.sh` (check 9, l.~68-71, and the header list)

**Interfaces:**
- Consumes: everything Task 1 produces.
- Produces. Usage `host-maintenance.sh <reboot|poweroff> <plan id>`. Task 3 adds `resume <plan id>` and `guests-up <cycle plan id> <plan id>`; Task 2 already parses those shapes and answers `MAINT_FAILED <x> args: not implemented yet` so Task 3 only fills them.
  - Exit 0 only with the last line `MAINT_OK <mode>`. Everything else exits 1 with `MAINT_FAILED <mode> <code>: <detail>` (detail at most 400 characters, control characters replaced).
  - Codes: `args lock site xo guests-state prepare autopilot guest-halt running-vm stopped reboot dom0-timeout not-off health addresses arc state resumed host-off aborted`. A combination like firmware's is written `<first>+`.
  - Globals Task 3 relies on: `mode plan_id CYCLE_STATE cyc_phase` (`before` | `off_wait` | `finishing`), `stop_req stop_off stop_late`.
  - Functions Task 3 relies on:
    - `maint_finish <ok|failed|held|stopped> [<code> <detail>]` restores the autopilot (except `held` and `stopped` after `guests_down`), appends the final state line (`done` | `failed` | `held_unhealthy` | `stopped`, with `guests_held`), writes records, pushes, prints the last line and exits.
    - `maint_back <host-down-epoch>` runs host_back → health → guests → checks from a host that is back.
    - `maint_poweroff_wait` is the wait loop.
    - `maint_reboot_wait` is boot id + XO.
  - Lock check: same as firmware-apply.sh l.246-264, with holder exactly `broker-plan:<plan id>`. On failure: `MAINT_FAILED <mode> lock: …`.
  - Records: one LOG.md line per phase, `**HH:MM Host maintenance <mode> <PHASE>** (host-maintenance.sh, broker job of an approved host_maintenance plan <plan id>): <text>`. PHASE is one of STARTED, GUESTS DOWN, HOST OFF, HOST REBOOTING, HOST BACK, OK, FAILED, HELD, STOPPED. When `guests_down` was reached, one CHANGES.md row at the end: `| <date time> (host-maintenance.sh, approved plan <plan id>) | ${SITE_HOST_NAME} | Host maintenance <mode>: <result> | None needed: the cycle restarts what it stopped; guests held down are started by the owner's 'start guests' plan (host_guests_up) |`.
  - host-health.sh: `HOST_HEALTH_OFF_S` must match `^[0-9]{1,7}$` and be at most 2592000, else it is ignored and the script says so in one `INFO` line. When valid, check 9's age limit is `129600 + HOST_HEALTH_OFF_S`.

- [ ] **Step 1: Write `host-maintenance-test.sh`** (no stubs of the host needed):
  - "zsh -n host-maintenance.sh, host-health.sh"
  - "pinned time limits are the spec's": grep `^T_DOM0_BACK=1200`, `^T_XO=900`, `^T_HEALTH=900`, `^T_ADDR=600`, `^T_ARC=600`, `^T_REMIND_FIRST=7200`, `^T_REMIND_EVERY=21600`, `^T_REMIND_MAX=20`, `^T_OFF=600` in host-maintenance.sh, and the same five shared values in firmware-apply.sh
  - "dry run reboot: exit 0, last line `MAINT_DRYRUN reboot nothing changed`, mentions host-disable + host-reboot and 1200/900/900/600/600 s, no PUSH line, no state file under HOME" (HOME temporary)
  - "dry run poweroff: mentions host-shutdown, the iLO PowerState read, the 2 h / 6 h reminders and 'you press the power button', never an iLO power action"
  - "HOSTMAINT_DRYRUN of true, yes, 0, 2 and ' 1' → one line `MAINT_FAILED <mode> args: HOSTMAINT_DRYRUN…`"
  - "bad mode, a missing or malformed plan id → `MAINT_FAILED … args:`"
  - "live run without the broker's maintenance lock, with another kind, another pid, another holder, or a holder for another plan id → `MAINT_FAILED <mode> lock:`" (the `live()` wrapper of firmware-apply-test.sh section 9, in a copied tree)
  - "HOST_HEALTH_OFF_S extends only the pool-db age limit": run a copy of host-health.sh in a temporary tree with an ssh shim printing canned sections (pool-db age 200000 s, everything else healthy), an xo-api.sh stub and a shimmed second ssh. Without the variable: check 9 FAIL. With `HOST_HEALTH_OFF_S=100000`: PASS. With `abc` or `99999999`: FAIL plus one INFO line.

- [ ] **Step 2: Write `host-maintenance-stubtest.sh`.** Start from the harness of `firmware-apply-stubtest.sh` (copied tree with `lib/`, stubs, PATH shims, shortened `T_*` by `sed`; `T_REMIND_FIRST=0 T_REMIND_EVERY=0`).
  - Add to the ssh shim: `*host-shutdown*` marks the host off and writes no new boot id until the "iLO" turns on. Add to the ilo-redfish.sh stub: `Systems/1/` returns `PowerState` from the fake host. Flag `off-reads=N` keeps it `Off` for N reads, then `On` and a new boot id. Flag `never-off` keeps it `On`.
  - Add a host-health.sh stub with flag `unhealthy` (exit 1, logs its env).
  - The wrapper runs the job as a child, like the broker, with a lock record for `broker-plan:p-stubmaint0001`.
  - Cases:
  - "M1 reboot: exit 0, last line exactly `MAINT_OK reboot`; shutdown order others, gateway, XO from dom0; host-disable + host-reboot sent; state steps exactly recorded,guests_down,host_rebooting,host_back,guests_up,checks_ok,done; state file mode 600"
  - "M1 pushes in order: guests shutting down, host rebooting, host back: starting guests, maintenance done: all guests up; no PUSH line holds an address or a guest name"
  - "M1 autopilot off then on; LOG.md has STARTED … OK; CHANGES.md row 'Host maintenance reboot'"
  - "M2 poweroff (off-reads=3): host-shutdown sent, no host-reboot, `PUSH host is off: safe to work on it`, steps …,guests_down,host_off,host_back,…,done; host-health run with HOST_HEALTH_OFF_S set; MAINT_OK poweroff; the calls log shows no iLO POST and no Actions/ call"
  - "M3 reminders (off-reads=8): at least two `PUSH host still off: guests are down`, never more than T_REMIND_MAX"
  - "M4 stuck guest: `MAINT_FAILED reboot guest-halt: …`; no host-disable; halted guests started again; XO never shut; autopilot restored; final state failed, guests_held false; `PUSH! maintenance FAILED: guest-halt`"
  - "M5 poweroff + unhealthy: `MAINT_FAILED poweroff health: …`; no xe vm-start of any recorded guest but XO after host back; final state held_unhealthy guests_held true; `PUSH! host back but unhealthy: guests held down` and no `maintenance FAILED` push; autopilot left off"
  - "M6 reboot + unhealthy: guests started, Arc checked, `MAINT_FAILED reboot health:`"
  - "M7 noreboot: host-enable, guests back, `MAINT_FAILED reboot reboot:`"
  - "M8 dies: `MAINT_FAILED reboot dom0-timeout:`, PUSH!, no host-enable and no vm-start; state host_rebooting then failed guests_held true"
  - "M9 never-off, dom0 answering: host-enable, guests back, `MAINT_FAILED poweroff not-off:`; no host_off step written"
  - "M10 refusals before anything changes: a Paused VM (guests-state), SITE_XO_UUID unset (xo), XO VM not running (xo): no shutdown call, no autopilot change, no state file"

- [ ] **Step 3: Run both tests to see them fail.** Run `zsh projects/xcpng-migration/scripts/host-maintenance-test.sh; zsh projects/xcpng-migration/scripts/host-maintenance-stubtest.sh`. Expected: FAIL (no script).

- [ ] **Step 4: Change `host-health.sh`** as in Interfaces; document the variable in the header.

- [ ] **Step 5: Write `host-maintenance.sh`.**
  - The header documents usage, the last-line contract, the dry run, the codes, the steps and the pushes, as firmware-apply.sh's header does.
  - Top level: `set -u; umask 077`, the `T_*` block, then the library. Then traps: `TRAPTERM`/`TRAPHUP`/`TRAPINT` act on `cyc_phase`: `before` → `stop_req=1`; `off_wait` → `stop_off=1`; `finishing` → `stop_late=1` + say "stop requested after the host went down: finishing the cycle". All return 0. The EXIT trap `on_exit` sits at the top level.
  - Flow for both modes:
    1. Check `HOSTMAINT_DRYRUN`, the arguments and the lock.
    2. Load `site.sh`.
    3. `cycle_record_guests`.
    4. `cycle_autopilot_off`.
    5. `CYCLE_STATE=$(cycle_state_path $plan_id)`, then `cycle_state_init maintenance $mode $plan_id`, then `cycle_state_run`.
    6. Push "guests shutting down", then `cycle_guests_down`, then `cycle_state_step guests_down`.
  - reboot: `cycle_host_reboot_send`; `cycle_on_gone` writes `host_rebooting` once; then `cycle_wait_boot`.
  - poweroff: `cycle_host_poweroff`, then `host_off`, then the push, then `maint_poweroff_wait`.
  - `maint_poweroff_wait` polls the iLO every 60 s, sends reminders from `cs_host_off_epoch` (Task 3 resumes with it), and checks `stop_off`. On `On` it sets `cyc_phase=finishing` and waits for a new boot id (ruling 4).
  - Both modes then: `maint_back`, which is `cycle_wait_xo` → `host_back` → `cycle_health_wait` (poweroff passes `HOST_HEALTH_OFF_S`) → hold (poweroff only) → push "host back" → `cycle_guests_up` → `guests_up` → checks → `checks_ok` → `maint_finish ok`.
  - Stop handling before the host goes down: at each checkpoint (before the autopilot, inside the guests-down loop through the library's `stop_req`, before the power action), `maint_finish stopped`. Before any guest was shut it sends no push and restores the autopilot. After a back-out it pushes `maintenance stopped before the host went down: guests restarted` (ruling 3).
  - `cycle_guests_down` returning 1 or 3 → the guests are already back (library) → `maint_finish failed <code> …` with `guests_held` false. Add stub case "M4b a VM still running after the halts: `MAINT_FAILED reboot running-vm:`, guests started again, no host-disable".
  - `on_exit` (an unexpected exit):
    - in `before` after `guests_down` started: `cycle_bring_back`, restore the autopilot, append `failed`;
    - otherwise: append `failed` with `guests_held=1` if `guests_down` was reached.
    - Then `PUSH! maintenance FAILED: aborted` and the last line `MAINT_FAILED <mode> aborted: …`.

- [ ] **Step 6: Run both tests.** Expected: all PASS.

- [ ] **Step 7: Commit.** `git commit -m "host-maintenance.sh: reboot and poweroff cycles on the shared library, health hold, dry run; host-health HOST_HEALTH_OFF_S"`

---

### Task 3: host-maintenance.sh resume, Stop at every step, guests-up

**Files:**
- Modify: `projects/xcpng-migration/scripts/host-maintenance.sh`, `host-maintenance-stubtest.sh`

**Interfaces:**
- Consumes: Task 2's globals and `maint_*` functions; Task 1's `cycle_state_load`.
- Produces:
  - `host-maintenance.sh resume <plan id>`. Lock holder `broker-plan:<plan id>`. Mode comes from the state file; the last line uses it.
  - `host-maintenance.sh guests-up <cycle plan id> <plan id>`. Lock holder `broker-plan:<plan id>`. It appends to the CYCLE's state file. Its last line is `MAINT_OK guests-up` / `MAINT_FAILED guests-up <code>: …`.
  - Resume rules by `cs_last`. Each run first appends a `run` line.
    - `recorded`, `guests_down` → back out. It never sends a power action.
      - It waits for dom0 to answer with any boot id, up to `T_DOM0_BACK`. If dom0 never answers: start nothing, append `failed` with `guests_held=1`, `PUSH! maintenance FAILED: resumed`, `MAINT_FAILED <mode> resumed: dom0 did not answer; guests not started`.
      - Otherwise: `xe host-enable`, `down_uuids=run_uuids`, `cycle_bring_back`, restore the autopilot from `ap_prior`, push `maintenance stopped before the host went down: guests restarted`, `MAINT_FAILED <mode> resumed: …`.
    - `host_rebooting` → `maint_reboot_wait` with a fresh `T_DOM0_BACK`, then `maint_back`.
    - `host_off` → `maint_poweroff_wait`, reminders timed from `cs_host_off_epoch`, the next one being the next slot after now.
    - `host_back` → `maint_back` (health again; the hold applies to poweroff).
    - `guests_up` → `cycle_guests_up` (already-running guests are not started again), then checks.
    - `checks_ok` → restore the autopilot, `done`, `MAINT_OK`.
    - Final states → `MAINT_FAILED <mode> state: the cycle already ended (<last>); nothing to resume`, with no host or guest call.
    - Unreadable file → `MAINT_FAILED <mode> state: …`.
  - guests-up preconditions:
    - the cycle state is readable and not `done`; else `state`;
    - dom0 answers a boot id; else `host-off`.
    - It does not run health.
    - Then `cycle_guests_up`, `cycle_arc_check`, and the autopilot restored from `ap_prior` (`ap_changed=1` when `ap_prior` is `on`). It appends `guests_up`, `checks_ok` and `done` (or `failed` with `guests_held`). Pushes: `maintenance done: all guests up`, or `PUSH! maintenance FAILED: <code>`.

- [ ] **Step 1: Add the failing cases** to `host-maintenance-stubtest.sh`. State fixtures are written with `cycle-state.py` itself. TERM is injected by a stub-side flag `term-at=<call substring>`: the first matching call runs `kill -TERM $(<$S/jobpid)`; the wrapper writes the job's pid to `$S/jobpid`.
  - "R1 resume recorded (one guest halted): it alone started, autopilot on, `PUSH maintenance stopped before the host went down: guests restarted`, `MAINT_FAILED reboot resumed:`, no host-disable/reboot/shutdown call"
  - "R2 resume guests_down: the same, and xe host-enable sent"
  - "R2b resume guests_down with dom0 silent (fake host off): no vm-start, `PUSH! maintenance FAILED: resumed`, no 'guests restarted' push, final failed guests_held true"
  - "R4b resume host_off whose host_off time is 20 h old (T_REMIND_* not shortened in this case, wait ends at once): no reminder burst, at most one reminder"
  - "R3 resume host_rebooting (fake host already on a new boot id): no reboot call, guests up, `MAINT_OK reboot`"
  - "R4 resume host_off (off-reads=2): waits, `MAINT_OK poweroff`; HOSTOFF from the file drives the first reminder"
  - "R5 resume host_back with unhealthy (poweroff): held_unhealthy, no guest start"
  - "R6 resume guests_up with all guests running: no xe vm-start at all, `MAINT_OK reboot`"
  - "R7 resume checks_ok: only the autopilot call, `MAINT_OK`"
  - "R8 resume done / failed / stopped / held_unhealthy: `MAINT_FAILED <mode> state:` and the calls log is empty"
  - "R9 resume with a hand-corrupted file: `MAINT_FAILED … state:`"
  - "R10 resume refused under a lock held for another plan id: `lock:`"
  - "S1 stop during recording (term-at the first XO list call): nothing shut, autopilot unchanged or restored, final stopped guests_held false, no push"
  - "S2 stop during guests down (term-at the first clean_shutdown): the halted guest started again, no host-disable, stopped guests_held false, `PUSH maintenance stopped before the host went down: guests restarted`"
  - "S3 stop during the reboot wait (term-at host-reboot): cycle finished, `MAINT_OK reboot`, log line 'finishing the cycle'"
  - "S4 stop in the power-off wait (term-at the first Systems/1/ read after host_off): ends at once `MAINT_FAILED poweroff stopped:`; final stopped guests_held true; `PUSH maintenance stopped: host is off, guests are down; power on and approve 'start guests' when ready`; no vm-start; autopilot not switched on"
  - "S5 stop during guests up (term-at the first xe vm-start): all started, checks run, `MAINT_OK reboot`"
  - "G1 guests-up after held_unhealthy: XO first if halted, the gateway, then the rest; Arc; autopilot on; `MAINT_OK guests-up`; the cycle's state ends guests_up,checks_ok,done"
  - "G2 guests-up refused: state done → `MAINT_FAILED guests-up state:`; dom0 silent → `host-off`; lock for another id → lock"
  - "G3 guests-up on a cycle that never reached guests_down (guests running): no vm-start, `MAINT_OK guests-up`"

- [ ] **Step 2: Run to see them fail.** Run `zsh projects/xcpng-migration/scripts/host-maintenance-stubtest.sh`. Expected: the R, S and G cases FAIL; M1-M10 still PASS.

- [ ] **Step 3: Implement** `resume` and `guests-up`, and the checkpoint calls Task 2 left for Stop, in `host-maintenance.sh`.

- [ ] **Step 4: Run.** Run `zsh -n …/host-maintenance.sh && zsh …/host-maintenance-stubtest.sh && zsh …/host-maintenance-test.sh`. Expected: all PASS.

- [ ] **Step 5: Commit.** `git commit -m "host-maintenance.sh: resume from every recorded step, Stop at every step, guests-up"`

---

### Task 4: Firmware state file and resume (phase 13 behaviour extended, old cases unchanged)

**Files:**
- Modify: `projects/xcpng-migration/scripts/firmware-apply.sh`, `firmware-apply-stubtest.sh` (new cases appended after the existing ones), `firmware-apply-test.sh` (new argument cases appended)

**Interfaces:**
- Consumes: Task 1.
- Produces, for Task 7:
  - environment `FWAPPLY_PLAN_ID` (`^p-[a-z0-9]{10,40}$`, else `refuse args`). When it is set, a live run also requires the lock holder to be exactly `broker-plan:$FWAPPLY_PLAN_ID`.
  - `FWAPPLY_RESUME` is `1` or unset; anything else is refused (args). `FWAPPLY_RESUME=1` needs `FWAPPLY_PLAN_ID` and is refused together with `FWAPPLY_DRYRUN=1`.
  - Without `FWAPPLY_PLAN_ID` nothing new happens: no state file, exactly today's behaviour.
  - Steps written (dom0-rpm only):
    - `recorded`, after `cycle_autopilot_off`, with key, component, version, pkg_name, up_dir;
    - `run`;
    - `guests_down`;
    - `flashed rc=<n>`, after a cleanly read RC 0 or 1;
    - `host_rebooting`, through `cycle_on_gone`;
    - `host_back`, after `cycle_wait_xo`, or at once after `flashed` when RC is 0;
    - `guests_up`, `checks_ok`, and `done` or `failed`.
  - Resume mode (`FWAPPLY_RESUME=1`). It runs after the catalogue entry and the R5 checks and skips the package step. It reads the state and refuses unless the state's key and version equal the entry's.
    - last `recorded` → back out: bring back, remove the package (`fwd cleanup`), restore the autopilot, `FIRMWARE_FAILED <key> resumed: …`.
    - last ∈ `host_back guests_up checks_ok` → `read_version`, cleanup, `cycle_bring_back`, `cycle_arc_check`, then the same fails list and final line as step 8 today; health runs again (`cycle_health_wait`) and joins the fails list as now.
    - any other last step → `FIRMWARE_FAILED <key> resume: the flash state is unknown (<last>); not resumed` with no host or guest call.

- [ ] **Step 1: Append the failing cases.** First record the PASS count of the existing cases; it must not change.
  - "F2 FWAPPLY_PLAN_ID set, rc 1: state steps recorded,guests_down,flashed,host_rebooting,host_back,guests_up,checks_ok,done; job firmware; FW fields set"
  - "F3 rc 0: steps …,flashed,host_back,guests_up,…; no host_rebooting"
  - "F4 resume from host_back: no prepare, install or host-reboot call; version read; package cleanup; guests started; FIRMWARE_OK test-h240-9.99 9.99"
  - "F5 resume from guests_down, flashed, host_rebooting: `FIRMWARE_FAILED test-h240-9.99 resume:` and no xe call"
  - "F6 resume from recorded: halted guests started, cleanup, `FIRMWARE_FAILED … resumed:`, no install"
  - "F7 without FWAPPLY_PLAN_ID no maintenance folder is created under HOME"
  - In `firmware-apply-test.sh`: "FWAPPLY_RESUME=1 with FWAPPLY_DRYRUN=1 → args; FWAPPLY_RESUME=yes → args; a malformed FWAPPLY_PLAN_ID → args; a holder for another plan id → lock"

- [ ] **Step 2: Run to see them fail.** Expected: the new cases FAIL; the old ones PASS.

- [ ] **Step 3: Implement it in `firmware-apply.sh`.** Document the two variables in the header, next to `FWAPPLY_DRYRUN`.

- [ ] **Step 4: Run** both firmware tests and `host-cycle-test.sh`, plus a dry run of each shipped entry as in Task 1 Step 7. Expected: all PASS, and the old cases' count unchanged.

- [ ] **Step 5: Commit.** `git commit -m "firmware-apply.sh: cycle state file and resume after host_back (never through a flash)"`

---

### Task 5: broker/maintenance.ts pure helpers and their self-test

**Files:**
- Create: `projects/management-agent/broker/maintenance.ts`, `broker/maintenance-selftest.ts`, `broker/fixtures/maintenance/` (hand-written JSON Lines fixtures: one per step and final state for both jobs, plus `bad-uuid.json`, `bad-step.json`, `bad-json.json`, `run-line.json`)
- Modify: `projects/management-agent/broker/broker.ts` (import `maintenanceSelftest` and call it in the self-test list after `plansSelftest`, about l.3299)

**Interfaces:**
- Consumes: the state format of Task 1 (ruling 1). Write the fixtures from that schema; Task 10 cross-checks them against `cycle-state.py`.
- Produces:
```ts
export const MAINT_STEPS: readonly string[];   // recorded guests_down flashed host_off host_rebooting host_back guests_up checks_ok
export const MAINT_FINAL: readonly string[];   // done failed stopped held_unhealthy
export const MAINT_PUSH_TITLE = "Host maintenance", MAINT_PUSH_MAX = 40, MAINT_RESUME_MAX = 3;
export const FW_RESUME_LOOK_TEXT = "Firmware update interrupted while the guests were down: look at the host";
export const MAINT_RESUME_GIVEUP_TEXT = "maintenance interrupted: could not resume; guests may be down";
export const MAINT_POWEROFF_TEXT = "you press the power button when done; the agent then brings everything back";
export type CycleState = { job: "maintenance" | "firmware"; mode: "reboot" | "poweroff" | "firmware"; plan: string; steps: string[];
  last: string | null; final: boolean; reached_down: boolean; guests_held: boolean; guests: { uuid: string; name: string }[];
  run: { pid: number; start: string } | null; host_off_at: string | null; key?: string; version?: string };
export function cycleStatePath(stateDir: string, planId: string): string;          // <stateDir>/maintenance/<id>.json
export function readCycleState(stateDir: string, planId: string):
  { ok: true; st: CycleState } | { ok: false; why: "missing" | "unreadable" | "invalid"; detail?: string };
export function resumeDecision(verb: string, st: CycleState): "resume" | "look" | "none";
export function guestsUpEligible(st: CycleState, cyclePlanStatus: string): string | null;   // null = eligible
export type MaintHw = { a1_open: boolean; a2_open: boolean; host_reachable: boolean | null };
export type MaintGateInput = { lockHeld: string | null; hw: MaintHw | null; vms: { uuid: string; name: string; power_state: string }[]; xoUuid: string };
export function maintenanceRefusal(x: MaintGateInput, inLock: boolean): string | null;
// host_guests_up's gate (ruling 11): lock, A1/A2, host reachable, then guestsUpEligible. No XO list needed.
export function guestsUpRefusal(x: { lockHeld: string | null; hw: MaintHw | null }, st: CycleState, cyclePlanStatus: string, inLock: boolean): string | null;
export function cleanReason(s: unknown): string | null;   // control chars → one space, trimmed; 3..200 chars else null
export function maintenanceSummary(mode: "reboot" | "poweroff", reason: string, guests: string[]): string;
export function guestsUpSummary(cyclePlanId: string, st: CycleState): string;
```
  - `readCycleState` refuses a file that is group- or world-writable, or not owned by this user (`unreadable`). It reads at most 1 MiB. `last` is the last line with `step`. `run` is the last run line. `guests_held` comes from the last final line (false when none).
  - `resumeDecision`:
    - maintenance: non-final last → `resume`; final or null → `none`.
    - firmware: `recorded`, `host_back`, `guests_up`, `checks_ok` → `resume`; `guests_down`, `flashed`, `host_rebooting` → `look`; final → `none`.
    - Verb `host_guests_up` → always `none`.
  - `guestsUpEligible`: refuses (with the reason) when the cycle plan's status is not one of `done failed interrupted`, or when `last === "done"`.
  - `maintenanceRefusal`, in this order:
    1. `!inLock && lockHeld` → `the operation lock is held: <text>`. The patch run arrives through lockHeld's text.
    2. `hw === null` → hardware status not available.
    3. `a1_open`, `a2_open`.
    4. `host_reachable !== true` → `the hardware monitor reports the host unreachable` (`false`) or `the hardware monitor has no fresh reading of the host` (`null`).
    5. Any Paused or Suspended VM, named, at most 8.
    6. `xoUuid` empty → SITE_XO_UUID not set.
    7. `xoUuid` not in `vms` → the XO VM is not in XO's list.
  - `maintenanceSummary` starts `HOST MAINTENANCE (reboot): ` or `HOST MAINTENANCE (power off): `. In plain words it covers: every running guest is shut down (the agent gateway last but one, the XO VM last); the host reboots, or powers off with a push when it is safe to work on it; poweroff includes `MAINT_POWEROFF_TEXT` and "if the host is unhealthy when it comes back, the guests stay down until you approve 'start guests'"; then guests started and checked; "Approval starts it at once."; `Reason: <reason>`; `Guests that go down: <names>`.

- [ ] **Step 1: Write the failing `maintenance-selftest.ts`**, exporting `maintenanceSelftest(check)`:
  - "maintenance: each fixture step reads with the right last, final, reached_down, guests_held, guests order, run"
  - "maintenance: bad uuid, unknown step, a broken JSON line → invalid; no file → missing; a 0644 file → unreadable"
  - "maintenance: resumeDecision table" (every step × both jobs × the three verbs)
  - "maintenance: guestsUpEligible refuses executing/resuming plans and done states, and accepts a cycle that never reached guests_down"
  - "maintenance: guestsUpRefusal refuses lock held (not in lock), A1, A2, host_reachable false and null; ignores VM state and XO"
  - "maintenance: maintenanceRefusal names each refusal in order; inLock skips only the lock; a clean input → null"
  - "maintenance: cleanReason strips line breaks and C1/U+2028 and returns null for 2 or 201 characters"
  - "maintenance: the poweroff summary contains MAINT_POWEROFF_TEXT; neither summary contains a control character"

- [ ] **Step 2: Run to see it fail.** Run `cd projects/management-agent/broker && node broker.ts --selftest`. Expected: FAIL (the module is missing).

- [ ] **Step 3: Implement `maintenance.ts`.** No imports from plans.ts (no import cycle).

- [ ] **Step 4: Run.** Run `node broker.ts --selftest`. Expected: `SELFTEST PASS`.

- [ ] **Step 5: Commit.** `git commit -m "broker: maintenance.ts state reader, resume decision, gate and card texts, with self-test"`

---

### Task 6: Broker verbs host_maintenance and host_guests_up, execute, pushes

**Files:**
- Modify:
  - `projects/management-agent/broker/plans.ts`: types l.32-51, HwGate l.139, resolve switch near l.639, PENDING_WORDS l.826, create ttl l.850, execute dispatch l.1053, forwardPushes l.1313-1351, settle's okLine l.1375-1392.
  - `broker/hardware.ts`: keep the last tick's probes (`lastProbes = { at, dom0, xapi, power }`, set where `probes` is built, about l.987) and return `hostReachable` from `createHardware`. Read-only; no monitoring rule changes.
  - `broker/hardware-selftest.ts`: check "hostReachable: fresh On + dom0 → true; fresh Off → false; no tick or older than 2 min → null".
  - `broker/broker.ts`: planDeps `hardwareStatus`, l.1203-1207, adds `host_reachable: hardware.hostReachable().reachable`.
  - `broker/plans-selftest.ts`: export `world`, `status`, `VerbError`; no other change.
  - `broker/maintenance-selftest.ts`: new section.

**Interfaces:**
- Consumes: Task 5's exports.
- Produces:
  - `HwGate` gains `host_reachable: boolean | null`. The hardware monitor exposes `hostReachable(): { reachable: boolean | null; at: string | null }`.
  - Verb `host_maintenance`, args exactly `{ mode: "reboot" | "poweroff", reason: string }`; any other key → 400. `resolved = { mode, reason (cleanReason), guests: string[] }`, with the running guests sorted and the XO VM included.
  - Verb `host_guests_up`, args exactly `{ plan: <cycle plan id> }`. `resolved = { plan, job, mode, guests }`, from the cycle state.
  - Both: pending for the owner whatever the caller, card ttl 86400 s, executed only with `decision.via === "passkey"` (else denied, 409, as `executeFirmware`).
  - `PENDING_WORDS`: `host_maintenance: "maintain the host (all guests go down)"`, `host_guests_up: "start the guests after maintenance"`.
  - `async function executeHostCycle(p: Plan, bound: string): Promise<Plan>`, shaped like `executeFirmware`:
    - `lockAcquire(holder, summary, { kind: "maintenance", vms: guests })`;
    - the gate again inside the lock: `maintenanceRefusal(…, true)` for host_maintenance, `guestsUpRefusal(…, true)` for host_guests_up;
    - for host_maintenance, a running guest not on the approved list → refused;
    - re-load and binding check;
    - `startJob(p, "host-maintenance.sh", [mode, p.id])` or `["guests-up", cycle, p.id]`.
  - Settle: `host_maintenance` is done only on exit 0 and last line exactly `MAINT_OK ${resolved.mode}`; `host_guests_up` only on `MAINT_OK guests-up`.
  - `function pushSpec(verb: string): { title: string; max: number } | null`: host_firmware → `{FW_PUSH_TITLE, FW_PUSH_MAX}` (unchanged); host_maintenance and host_guests_up → `{MAINT_PUSH_TITLE, MAINT_PUSH_MAX}`; else null. `forwardPushes` and its call in settle use it instead of `p.verb === "host_firmware"`.

- [ ] **Step 1: Add the failing checks** to `maintenance-selftest.ts`. They use `world()` from plans-selftest.ts, with a `hostWorld` that adds `hardwareStatus`, `xoUuid: "u-xo"`, and a stub `host-maintenance.sh` printing `args $#  $*` then `MAINT_OK <mode>` (or `MAINT_OK guests-up`).
  - "host_maintenance: a bad mode, a missing/short/long reason and an extra key → 400"
  - "host_maintenance: refused (409) for: lock held, patch run, no hardware status, A1, A2, host_reachable false, host_reachable null (a powered-off host), a Paused VM, a Suspended VM, xoUuid empty, XO VM not listed"
  - "host_maintenance: NOT refused for an alert finding or a stale backup (no firmware-only rules)"
  - "host_maintenance: resolved {mode, reason, guests}; always pending; ttl 24 h whatever ttl_s; the poweroff card holds the press-the-button sentence"
  - "host_maintenance: policy or no-via approval → denied at execute, nothing started"
  - "host_maintenance: in-lock refusals (A1 opened, host_reachable turned false, a guest started) → denied, lock released, no job"
  - "host_maintenance: runs under a maintenance lock naming the guests; job args `reboot <id>`; done only on exactly `MAINT_OK reboot`" (also: exit 0 with `MAINT_OK poweroff`, extra text or `MAINT_FAILED` → failed)
  - "host_guests_up: args {plan} only; refused for a missing state, a cycle still executing, a done state, host_reachable false; NOT refused when XO is down or a VM is paused (its gate ignores XO's list); guests taken from the state file; job args `guests-up <cycle> <id>`; done only on `MAINT_OK guests-up`"
  - "pushes: host_maintenance PUSH lines go out titled 'Host maintenance', PUSH! at priority 2; at most 40 per plan; host_firmware's title and cap unchanged" (the existing R8 checks must still pass)
  - "pending pushes: 'Touch ID needed: maintain the host (all guests go down)'"

- [ ] **Step 2: Run to see them fail.** Run `node broker.ts --selftest`. Expected: the new checks FAIL; everything else PASS.

- [ ] **Step 3: Implement** in plans.ts and broker.ts as in Interfaces.

- [ ] **Step 4: Run** `node broker.ts --selftest`. Expected: `SELFTEST PASS`, with every host_firmware and R8 check still passing.

- [ ] **Step 5: Commit.** `git commit -m "broker: host_maintenance and host_guests_up verbs (owner only), gate, execute under a maintenance lock, maintenance pushes"`

---

### Task 7: Broker resume after a Mac restart, Stop, auto-proposed guests-up, firmware resume

**Files:**
- Modify: `projects/management-agent/broker/plans.ts` (PlanStatus, startJob l.951-965, executeFirmware's startJob l.1025, settle l.1355-1400, poll, the returned API l.1459), `broker/broker.ts` (POST route table near l.1786: `[new RegExp(\`^/v1/plans/${PLAN}/stop$\`), (b, m) => P().stop(m[1], b?.by)]`), `broker/maintenance-selftest.ts`

**Interfaces:**
- Consumes: Tasks 5 and 6; Task 3's `resume` usage; Task 4's `FWAPPLY_PLAN_ID` / `FWAPPLY_RESUME`.
- Produces:
  - `PlanStatus` gains `"resuming"`. `execute()`'s idempotency list and every settle filter that reads `"executing"` also read `"resuming"`. `list()` shows it.
  - `Plan` gains `resumes?: number; stop?: { at: string; by: string }; guests_up_plan?: string; guests_up_at?: string`.
  - `startJob(p, script, args, extraEnv = {}, run = 0)`: when `run > 0`, the log is `<id>.r<run>.log` and the exit file `<id>.r<run>.exit`, and `p.pushes = { offset: 0, sent: p.pushes?.sent ?? 0 }`.
  - `executeFirmware` passes `{ FWAPPLY_PLAN_ID: p.id }`; the arguments are unchanged.
  - In settle, a job with no exit code and its wrapper gone (today: `interrupted`) goes through `resumeOrInterrupt(p)` when its verb is host_maintenance or host_firmware:
    1. `readCycleState`. Not ok → interrupted (today's text).
    2. If the state's `run.pid` is alive with the same `processStart` → leave the plan as it is (note once per plan: "the job wrapper is gone but its script still runs").
    3. `p.stop` set → interrupted, result "stopped by the owner before it resumed".
    4. `resumeDecision`:
       - `none` → interrupted.
       - `look` → interrupted + `push(2, FW_PUSH_TITLE, FW_RESUME_LOOK_TEXT)`.
       - `resume` with `(p.resumes ?? 0) >= MAINT_RESUME_MAX` → interrupted + `push(2, MAINT_PUSH_TITLE, MAINT_RESUME_GIVEUP_TEXT)`.
       - `resume` otherwise → `p.status = "resuming"`; `lockRelease(holder(p))` (its own old record, by holder name), then `lockAcquire(holder, summary, { kind: "maintenance", vms: st.guests names })`. On failure: save and return (retried at the next poll; `note` once). On success: `p.resumes++`, then `startJob(p, "host-maintenance.sh", ["resume", p.id], {}, p.resumes)`, or for firmware `startJob(p, "firmware-apply.sh", [key, sha256], { FWAPPLY_PLAN_ID: p.id, FWAPPLY_RESUME: "1" }, p.resumes)`. Then `logmd("Plan resuming** …")`.
    - A `resuming` plan whose resumed job ends settles exactly like `executing` (same okLine).
  - `function stop(id: string, by: unknown): Plan`:
    - 409 unless verb `host_maintenance` and status `executing` or `resuming`.
    - It records `p.stop = { at, by: one-line ≤ 60 chars, default "owner" }` and saves.
    - Target, in this order: (a) while the wrapper `p.job.pid` lives, its child whose command contains `host-maintenance.sh` (from `ps -A -o pid=,ppid=,command=` with `LC_ALL=C`); this works from the job's first instant, before any state file exists; (b) otherwise the state's `run.pid` when it is alive with a matching `processStart`. It sends `process.kill(pid, "SIGTERM")` to that pid only, never to `p.job.pid`, the wrapper (TERM to the wrapper would end it without an exit file while the script ran on). No target found → `p.stop` is still recorded and settle honours it.
    - It returns the view.
    - No passkey.
  - `function proposeHeldGuests(): Promise<void>`, called at the end of each poll. For each `host_maintenance` plan that is final, has no `guests_up_plan`, finished within 7 days, and whose state is eligible (`guestsUpEligible` null and `guests_held` true): `create({ verb: "host_guests_up", args: { plan: id }, key: \`console-guests-up-${id}\` })`. A refusal is caught quietly and retried at the next poll. On success it sets `guests_up_plan` and `guests_up_at`. When that plan later reads `expired` and the cycle is still eligible, it proposes again with key suffix `-2` … `-7`, at most once per 24 h (ruling 11).

- [ ] **Step 1: Add the failing checks** to `maintenance-selftest.ts`:
  - "resume: executing host_maintenance, wrapper pid dead, state host_off → resuming, lock re-taken kind maintenance, job `resume <id>` logging to <id>.r1.log, pushes offset 0 sent kept; settles done on `MAINT_OK poweroff`"
  - "resume: final state, missing state, invalid state → interrupted (as before)"
  - "Review Focus 4: a live run pid in the state file blocks the resume (status stays executing, no job started)"
  - "Review Focus 5: lock held at resume (by a DIFFERENT holder): stays resuming, no job; released → next poll starts it"
  - "resume: the plan's own old lock record (dead wrapper pid, or a pid now reused by a live process) is released, then re-taken"
  - "resume: after 3 resumes → interrupted and one priority-2 push MAINT_RESUME_GIVEUP_TEXT"
  - "firmware: executeFirmware passes FWAPPLY_PLAN_ID; the stub's first line is still `args 2 <key> <sha>`"
  - "firmware resume: state host_back → resuming with env FWAPPLY_RESUME=1 and FWAPPLY_PLAN_ID (the stub prints them), done on FIRMWARE_OK; state flashed → interrupted + priority-2 push FW_RESUME_LOOK_TEXT; state recorded → resumed"
  - "stop: host_maintenance executing → SIGTERM reaches the script (the stub traps TERM and writes a marker); the wrapper is not signalled; p.stop recorded; no passkey asked"
  - "Stop before recorded reaches the script: a stub that traps TERM and has written no state file yet still gets the TERM (found as the wrapper's child)"
  - "stop: host_firmware, host_guests_up, a done plan → 409"
  - "stop: a resuming plan waiting for the lock → the next poll ends it interrupted, not resumed"
  - "auto-proposal: a failed host_maintenance with held_unhealthy → one pending host_guests_up with key console-guests-up-<id>; a second poll adds none; while host_reachable is false none is made, and one is made after; when the card expires, a second one (suffix -2) is made"
  - "route: the broker's POST route table matches /v1/plans/p-…/stop" (in broker.ts's self-test, next to the plan route checks)

- [ ] **Step 2: Run to see them fail.** Run `node broker.ts --selftest`. Expected: the new checks FAIL.

- [ ] **Step 3: Implement** in plans.ts and broker.ts.

- [ ] **Step 4: Run** `node broker.ts --selftest`. Expected: `SELFTEST PASS`, the count up by the new checks only.

- [ ] **Step 5: Commit.** `git commit -m "broker: resume host cycles after a Mac restart (resuming), Stop for host_maintenance, auto-proposed start-guests, firmware resume after host_back"`

---

### Task 8: Agent tools, instructions, host windows, `resuming`

**Files:**
- Modify: `projects/management-agent/agent/src/writes.ts` (tools list after `host_firmware`, l.~208; `react` switch l.83), `agent/src/skills.ts` (standing instructions near the firmware paragraph, l.~368), `agent/src/incidents.ts` (`OPEN_PLAN` l.50, `HOST_VERBS` l.52), `agent/src/triage-context.ts` (`ACTIVE` l.43), `agent/tests/tools-test.ts`, `agent/tests/incidents-test.ts`, `agent/tests/triage-context-test.ts`

**Interfaces:**
- Consumes: the broker verbs as specified in Task 6, with no broker running (tests stub the broker).
- Produces:
  - Tool `host_maintenance`, parameters `{ mode: oneOf(["reboot","poweroff"]), reason: str({ minLength: 3, maxLength: 200 }) }`, `additionalProperties: false`, owner gate. Description: "Run a whole host maintenance cycle with ONE owner approval: every running guest is shut down cleanly (the agent gateway last but one, the XO VM last), then the host reboots (mode reboot, about 25 minutes) or powers off (mode poweroff: the owner gets a push when it is safe to work on the host, presses the power button when done, and the agent then brings everything back by itself; if the host is unhealthy when it returns, the guests stay down until the owner approves 'start guests'). Only when the owner asked for it. The broker refuses while another job holds the lock, a hardware episode is open, the host is unreachable, a patch run is going, a VM is paused or suspended, or the XO VM cannot be identified. The owner can stop a running cycle in the console."
  - Tool `host_guests_up`, parameters `{ plan: str({ pattern: "^p-[a-z0-9]{10,40}$" }) }`, owner gate. Description: "Start the guests that a host maintenance or firmware cycle left down (after a health hold, a Stop while the host was off, or a failure), by the cycle's plan id. Starts the XO VM first if needed, then the agent gateway, then the rest; waits for addresses; checks Azure Arc; switches the autopilot back on if it was on. Only when the owner asks."
  - `react`: `case "resuming":` behaves like `case "executing":` (same polls). Its text, when the poll limit is reached, says the plan is still running or resuming at the broker.
  - `HOST_VERBS` adds `host_maintenance`, `host_guests_up`. `OPEN_PLAN` and `ACTIVE` add `resuming`.
  - Instructions: propose host_maintenance or host_guests_up only when the owner asks in this conversation, never because an alert or a finding suggests it. Say which mode, that every guest goes down, and that it waits for the owner's Touch ID. For poweroff, say the owner presses the power button and the agent brings everything back. Stop is the owner's, in the console or `cli.ts stop`; the agent cannot stop a cycle.

- [ ] **Step 1: Write the failing tests:**
  - tools-test: "host_maintenance takes {mode, reason} only (additionalProperties false, mode enum)"; "host_maintenance posts verb host_maintenance with exactly those args"; "host_guests_up takes {plan} only, pattern p-…"; "no agent tool is named *stop* and no tool posts to plans/*/stop"; "the instructions say only when the owner asks, Touch ID, the power button sentence, and that the agent cannot stop a cycle"; "a plan in resuming parks the call like executing"
  - incidents-test: "host_maintenance and host_guests_up plans are host scope"; "a resuming plan opens a window"
  - triage-context-test: "a resuming plan is listed as active"

- [ ] **Step 2: Run to see them fail.** Run `node projects/management-agent/agent/tests/tools-test.ts` (and the incidents and triage-context tests). Expected: the new checks FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run** every agent test in AGENTS.md's agent row (archive, cli, duties, logsweep, sandbox, scrub, tools, inventory, window, ledger, compaction, eval-*, incidents, incidents-wire, triage-context, triage-open). Expected: all PASS. The eval-replay check that read-only conversations are offered no change tool must also cover the two new tools (extend its regex there).

- [ ] **Step 5: Commit.** `git commit -m "agent: host_maintenance and host_guests_up change tools, instructions, host windows and resuming plans"`

---

### Task 9: Console running card with Stop and job lines; `cli.ts stop`; no Stop over MCP

**Files:**
- Modify: `projects/management-agent/agent/src/ui.ts` (`/api/approvals` l.323-330; new routes after the approvals POST l.~389), `agent/web/approvals.js` (`VERB_LABEL`, `renderApprovals`), `agent/cli.ts` (`stop` command, usage line l.286), `agent/web-dev/fixtures.js`, `agent/web-dev/mock-api.js`, `agent/web-dev/ui-test.mjs`, `agent/tests/cli-test.ts`, and a new `agent/tests/hostplans-ui-test.ts` (it builds `createUi` with a stub broker, as the existing tests that import it do)

**Interfaces:**
- Consumes: the broker routes `POST /v1/plans/<id>/stop {by}` (Task 7) and `GET /v1/plans/<id>/job?lines=N` (existing).
- Produces:
  - `GET /api/approvals` answers `{ pending, recent, running }`, where `running` = every plan with status `executing` or `resuming` and verb in `host_maintenance host_guests_up host_firmware`, whatever its age.
  - `POST /api/plans/(p-[a-z0-9]{10,40})/stop` → broker `plans/<id>/stop` with `{ by: "owner (console)" }`; it passes 404 and 409 through.
  - `GET /api/plans/(p-…)/job?lines=N` (N clamped to 1..40) → broker `plans/<id>/job?lines=N`; the output is shown as text only.
  - Card: `article.plan.running[data-plan]` with label `| running`, the summary, a status tag, the last 15 job lines in a `pre`, and, for `host_maintenance` only, `button.btn.stop` "stop" with the hint "stops at the next safe point; once the host has gone down for a reboot it finishes the cycle". No Touch ID. The button asks `confirm()` first.
  - `VERB_LABEL` adds `host_maintenance: "HOST MAINTENANCE (all guests go down)"`, `host_guests_up: "start guests after maintenance"`.
  - `cli.ts stop PLAN_ID` → `POST /api/plans/<id>/stop` and prints `<id>: stop requested (<status>)`. The id is validated with `PLAN_RE`. The usage line gains `| stop PLAN`.
  - MCP: no change; a test pins that.

- [ ] **Step 1: Write the failing tests:**
  - ui-test: "running host_maintenance card shows Stop even with 10 newer decisions" (the fixture has 12 recent plans and one executing host_maintenance plan created earliest); "Stop asks confirm, then POSTs /api/plans/<id>/stop"; "a running host_firmware card has no Stop"; "job lines render as text (an `<img>` in the fixture output stays text)"
  - cli-test: "`stop p-…` posts to /api/plans/<id>/stop and prints one line"; "`stop` with a bad id exits 2 without a request"; "the usage line lists stop"
  - `agent/tests/hostplans-ui-test.ts` (new; Task 8 owns tools-test.ts, so nothing here edits it): "the stop route forwards to the broker with by 'owner (console)'"; "running lists executing and resuming host plans beyond the 10 recent"
  - in `hostplans-ui-test.ts`: "mcp.ts offers no tool whose name contains stop, and its source holds no /stop path"

- [ ] **Step 2: Run to see them fail.** Run `node …/build-mockup.mjs <tmp>/ui.html && node …/ui-test.mjs <tmp>/ui.html`, plus `node …/tests/cli-test.ts`. Expected: FAIL on the new checks.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run** `build-mockup.mjs`, `ui-test.mjs`, `scene3d-test.mjs <out> <shots>`, `scene3d-layout-test.mjs`, and every agent test touched. Expected: all PASS.

- [ ] **Step 5: Commit.** `git commit -m "console: running host plans with Stop and job lines; cli.ts stop; Stop never over MCP"`

---

### Task 10: Integration, AGENTS.md rows, full regression

**Files:**
- Modify: `AGENTS.md` (the "Tests to run before committing" table), `projects/management-agent/broker/maintenance-selftest.ts` (one cross-check)

**Interfaces:**
- Consumes: all earlier tasks, merged in order 1, 5, 8, 9, 2, 4, 6, 3, 7.

- [ ] **Step 1: Add the cross-check** to `maintenance-selftest.ts`: "cycle-state.py and readCycleState agree". It writes a state file with `/usr/bin/python3 -I ../../xcpng-migration/scripts/lib/cycle-state.py init/step/run` into a temporary folder, then reads it with `readCycleState`: same steps, guests, run pid and start text as `processStart` gives. If cycle-state.py is missing, the check FAILS.

- [ ] **Step 2: Add the AGENTS.md rows** (no addresses; also add `incidents`, `triage-context` and `hostplans-ui` to the agent row's test list if missing):
  - `scripts/lib/host-cycle.zsh`, `lib/cycle-state.py` → `zsh projects/xcpng-migration/scripts/host-cycle-test.sh`, then the firmware rows' tests (the library is shared)
  - `scripts/host-maintenance.sh` → `zsh …/host-maintenance-test.sh`, `zsh …/host-maintenance-stubtest.sh`; by hand only `HOSTMAINT_DRYRUN=1 zsh …/host-maintenance.sh <reboot|poweroff> <plan id>` (a live run refuses unless the broker started it for an approved host_maintenance plan)
  - `scripts/host-health.sh` → `zsh …/host-maintenance-test.sh` (the `HOST_HEALTH_OFF_S` case)
  - `broker/maintenance.ts` and the host_maintenance / host_guests_up code in `plans.ts` → the broker self-test
  - In the firmware row: note that firmware-apply.sh now sources `lib/host-cycle.zsh`, so a library change reruns both firmware tests and a dry run.

- [ ] **Step 3: Full regression.** Every command must PASS:
  - the broker self-test;
  - every agent test;
  - the four console tests;
  - `host-cycle-test.sh`, `host-maintenance-test.sh`, `host-maintenance-stubtest.sh`, `firmware-apply-test.sh`, `firmware-apply-stubtest.sh`;
  - `FWAPPLY_DRYRUN=1` for each shipped catalogue entry (same last line as on master);
  - `HOSTMAINT_DRYRUN=1` for both modes;
  - `.githooks/pre-commit --all`;
  - parse every touched file with its real parser.

  Report the before and after counts of `firmware-apply-test.sh` and `firmware-apply-stubtest.sh`: the old cases must be the same number and all PASS.

- [ ] **Step 4: Grep the branch for site values.** Run `git diff master --stat` and `.githooks/pre-commit --all`. Expected: no finding.

- [ ] **Step 5: Commit.** `git commit -m "host_maintenance: AGENTS.md test rows, state writer/reader cross-check"`

---

### Task 11: Live proof (controller with the owner present; NEVER a builder)

Run this only after the owner has reviewed the branch, the deploy has happened (broker self-test, `ops.lock` free, broker kickstart, `zsh up.sh` for the agent), and it is daytime (no overnight changes).

- [ ] **Step 1:** Run `zsh projects/xcpng-migration/scripts/host-health.sh` (all PASS). Check `guard-ctl.sh status`, `autopilot-ctl.sh status` and `hardware-ctl.sh status`: no open A1/A2, host reachable. Check that no plan is executing.
- [ ] **Step 2:** The owner asks the agent for `host_maintenance` mode `reboot` with a reason. The controller checks the card: guest list, wording, digest. The owner approves with Touch ID.
- [ ] **Step 3:** Watch it through direct signals:
  - the state file's steps;
  - the plan's job log (`cli.ts` / console running card);
  - the pushes on the owner's phone (shutting down, rebooting, back, done);
  - a NEW dom0 boot id;
  - `host-health.sh` all PASS;
  - every recorded guest running with an address;
  - Azure Arc Connected;
  - the autopilot back to its prior state;
  - the maintenance lock released;
  - the hardware monitor raised no hung-host would-act during the window.
- [ ] **Step 4:** Check the records: LOG.md phase lines and the CHANGES.md row. Then compare incidents: the host alerts were folded into one host window, and no stray alert reached the phone.
- [ ] **Step 5:** Record the result in `projects/xcpng-migration/LOG.md` and the management-agent LOG.md. The `poweroff` proof waits for the next real hardware job (spec "Testing"). Stop and the resume after a Mac restart are proven by the stub tests and the self-test only. Say so in the records, labelled "set, not tested live".
