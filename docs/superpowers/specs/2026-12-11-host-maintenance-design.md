# host_maintenance: the whole host maintenance cycle under one Touch ID (roadmap 2.1)

Status: draft for the owner's approval, 2026-12-11. Roadmap: `2026-12-10-agent-improvement-roadmap.md`, item 2.1.
Builds on phase 13 (`2026-12-10-firmware-updates-design.md`), whose `dom0-rpm` job already runs this cycle around a flash.

## Intent

A host maintenance cycle (fit a fan, change a BIOS setting, reboot after dom0 work) is today about 20 hand commands
run by a Claude Code session: maintenance lock, autopilot off, guests shut in order, the XO VM from dom0, host disable
and reboot or power-off, then the reverse, health checks and Azure Arc checks. On 2026-12-10 that was done three times
by hand (one power-off for Fan 2, two reboots for BIOS cooling). The owner wants it to be "approve with Touch ID and
watch": one plan, one approval, no hand commands, and no stray alerts.

## Goals

- One plan verb, `host_maintenance`, args `{ mode: "reboot" | "poweroff", reason: string }`, proposed by the agent
  (or asked for by the owner or Claude Code through the agent) and approved only with the owner's Touch ID.
- `reboot`: guests down in order, host disable + reboot, wait for the host, guests up, checks; no hands needed.
- `poweroff`: guests down, host disable + shutdown; the owner does the physical work and presses the power button;
  **when the host comes back the job brings everything up by itself** (owner's decision 2026-12-11), with no second
  confirmation.
- A second, small owner verb `host_guests_up` (Touch ID) that only starts the recorded guests of an unfinished cycle
  (after a health hold or a Stop while the host was off).
- A phone push at each point the owner acts on, above all "safe to power off / work on the host now".
- Survives a broker restart part-way through (above all during a power-off wait): the job resumes from its last
  recorded step instead of leaving the guests down.
- No stray alerts: the cycle runs under a maintenance lock, so the hardware monitor does not count the host's silence
  and the incidents feature (Wave 1.2) sees a host window.

## Non-goals

- Powering the host ON after a power-off. iLO power actions belong to the hardware monitor in act mode, or to the
  owner by hand. The job never presses the power button.
- BIOS changes (roadmap 2.2 chains into this cycle later), firmware (phase 13 keeps its own verb), dom0 or XO updates
  (roadmap 3.1).
- Anything on the management network, the XO VM's network or the SD card.
- A delegated or automatic trigger: every cycle is one owner approval.

## Anti-goals (a failure even if it "works")

- A guest left down, or started twice, after any failure or restart.
- A host reboot or power-off while any guest is still running (other than the control domain).
- The XO VM shut through XO (it must go last, from dom0).
- A second implementation of the shutdown order that drifts from the firmware job's.

## Approaches considered

- **A. Share the firmware job's cycle (chosen by the owner).** Move the guest-down / host reboot-or-off / guest-up
  steps out of `firmware-apply.sh` into a shared zsh library; both `firmware-apply.sh` and a new
  `host-maintenance.sh` call it. One tested path for the most dangerous thing the system does; the firmware job must
  pass its tests and dry run again.
- B. A separate copy for maintenance: leaves the firmware path untouched but the two copies would drift.
- C. A broker-side (TypeScript) state machine: restart-proof but the largest rewrite and a duplicate of working logic.
- Taken from C, cheaply: the job records its step in a state file and resumes after a broker restart.

## The design

### Shared library (`projects/xcpng-migration/scripts/lib/host-cycle.zsh`)

Functions lifted from `firmware-apply.sh` with their behaviour unchanged (the builder moves code, it does not rewrite
it), each documented with its inputs, outputs and failure codes:

- `cycle_record_guests`: running guests from XO, refusing if any VM is Paused or Suspended (phase 13 R6); dom0's boot id.
- `cycle_autopilot_off` / `cycle_autopilot_restore`: off with its prior state recorded; restored on every exit.
- `cycle_guests_down`: clean shutdown through XO, the agent gateway last but one, the XO VM last from dom0
  (`xe vm-shutdown`); any guest that does not halt cleanly → back out: start the halted ones again (XO first, then the
  gateway), restore the autopilot, fail. Then dom0 must show no running VM but the control domain.
- `cycle_host_reboot`: `xe host-disable` + `host-reboot`; wait for a NEW dom0 boot id (20 min), the XO API (15 min),
  `host-health.sh` all PASS (15 min).
- `cycle_host_poweroff` (new, small): `xe host-disable` + `host-shutdown`; confirm off through the iLO (PowerState Off,
  read-only monitor account).
- `cycle_guests_up`: start the recorded guests (XO first if not up, then the gateway, then the rest in recorded order),
  wait for their addresses (10 min), Azure Arc "Connected" on the site's Arc guests that were running (10 min).

`firmware-apply.sh` keeps its own steps (package, flash, version read-back) and calls the library for the rest. Its
existing tests (`firmware-apply-test.sh`, `firmware-apply-stubtest.sh`, the sandbox test) and a dry run must pass
unchanged.

### The job (`projects/xcpng-migration/scripts/host-maintenance.sh <mode> <plan id>`)

Run by the broker for an approved `host_maintenance` plan, exactly as `firmware-apply.sh` is: the broker holds the
operation lock with kind `maintenance` (so the hardware monitor refuses to act and does not count silence), releases it
when the job ends, and reads the last line (`MAINT_OK <mode>` or `MAINT_FAILED <mode> <code>: <detail>`).
`HOSTMAINT_DRYRUN=1` prints every step and touches nothing (only way to run it by hand).

Steps and state: each step appends a line to a state file
`~/.local/share/vmh000-xcpng/maintenance/<plan id>.json` (mode 600): `recorded` (guest list, boot id, autopilot prior
state) → `guests_down` → `host_off` or `host_rebooting` → `host_back` → `guests_up` → `checks_ok` → `done`.

- `reboot`: record → autopilot off → guests down → host reboot → wait (as above) → guests up → checks → autopilot
  restored → `MAINT_OK reboot`.
- `poweroff`: record → autopilot off → guests down → host power-off → push "Host is off: safe to work on it" →
  **wait for the host to come back** → then exactly as `reboot` from "wait for a new boot id". The wait:
  - watches the iLO (PowerState On) and then dom0's boot id; no timeout ends the job: the guests stay down until the
    host returns, and leaving the job to bring them back is the point;
  - pushes a reminder after 2 h and every 6 h after that ("host still off: guests are down"), no guest names;
  - the maintenance lock stays held for the whole wait (the monitor stays quiet; incidents fold host alerts).

Pushes (fixed text, no VM names or guest text, through the broker's existing push path as `host_firmware` does with
its PUSH lines): "maintenance: guests shutting down", "host is off: safe to work on it" (poweroff) / "host
rebooting" (reboot), "host back: starting guests", "maintenance done: all guests up" or "maintenance FAILED: <code>".

### Resume after a broker restart

At start the broker reads every unfinished state file. A job whose process is gone is restarted with
`host-maintenance.sh resume <plan id>`, which continues from the last recorded step: waiting for the host, starting the
recorded guests, or the checks. The steps after `guests_down` are idempotent (a guest already running is not started
again; the autopilot's prior state comes from the file). A job interrupted before `guests_down` completed backs out
(starts any recorded guest that is halted) and fails, never continues into a reboot. The maintenance lock is re-taken
for the resumed job.

Precise resume rules (builder-check answers; marked as the owner's decisions or Claude Code's calls):

- **Power-action marker (Claude Code's call).** `host_rebooting` / `host_off` is written only AFTER the reboot or
  shutdown call returns AND its effect is seen (dom0 unreachable / iLO PowerState Off). A job resumed between
  `guests_down` and that marker backs out: it starts the recorded guests again, restores the autopilot, pushes
  "maintenance stopped before the host went down: guests restarted", and fails. A resume never sends a power action
  hours later.
- **What actually dies (Claude Code's call).** Jobs already outlive a broker restart (spawned detached,
  `AbandonProcessGroup`); the job process dies only when the Mac restarts or something kills it. Resume is therefore
  "re-attach after the Mac restarts". `settle()` in `plans.ts` today marks such a plan `interrupted` (final) and
  releases the lock: it must instead, for a plan with a resumable state file, mark it `resuming`, re-take the
  maintenance lock and start `host-maintenance.sh resume <plan id>`.
- **Firmware job and resume (Claude Code's call).** Both jobs use the library and its state file, so a Mac restart
  during a firmware cycle no longer leaves the guests down: once the host is back (`host_back`), a resumed firmware job
  starts the guests and runs the checks. An interruption between `guests_down` and the flash's read-back is NEVER
  resumed automatically (the flash state is unknown): the plan ends `interrupted`, the lock is released, and a push
  asks the owner to look. This changes phase 13 behaviour, so its tests gain resume cases; their existing cases must
  still pass unchanged.

### Health failure after a power-off (owner's decision 2026-12-11)

After a `poweroff` cycle, if `host-health.sh` does not reach all PASS within its 15 minutes, the guests are NOT
started: the job records `held_unhealthy`, pushes "host back but unhealthy: guests held down", and ends
`MAINT_FAILED poweroff health`. The owner starts them after looking, through a one-tap owner plan (`host_guests_up`,
Touch ID) that runs only `cycle_guests_up` + checks + autopilot restore from the state file. A `reboot` cycle keeps the
firmware job's behaviour (guests start, the health failure is reported).

### Stopping a cycle (owner's decision 2026-12-11)

A **Stop** button on the running plan in the console (no Touch ID: it only makes things safer; also `cli.ts stop
<plan id>`, never an MCP tool). The broker sends the job TERM, which the job handles at its next safe point (as
`firmware-apply.sh` already does), records `stopped` in the state file (so it is never resumed), and ends:

- before any guest is shut: nothing changed; end;
- during guests down, or guests down and the host still up: start the recorded guests again, restore the autopilot, end;
- during a reboot or the wait for the host to return after a reboot: finish bringing the host and guests back (a
  half-rebooted host is not a safe place to stop), then end;
- host off (power-off wait): end at once, release the lock, restore nothing; push "maintenance stopped: host is off,
  guests are down; power on and approve 'start guests' when ready" (the same `host_guests_up` plan);
- during guests up or checks: finish them, then end.

### Refusals (before anything changes)

Refuse the plan, or the job before step one, when: another plan or job holds the operation lock; an A1 (overheat) or A2
(hung host) record is open (phase 13 rule); a patch run holds `patch.lock`; any VM is Paused or Suspended; the XO VM
cannot be identified (`SITE_XO_UUID`); the hardware monitor reports the host unreachable (nothing to cycle cleanly).

### Agent side

- Verb `host_maintenance` in the agent's plan tools with `mode` and a short `reason` (cut, control characters stripped).
  The plan card says what will happen in plain words, including for `poweroff`: "you press the power button when
  done; the agent then brings everything back".
- Triage: incidents in observe already record the host window; nothing new.
- Console: the plan card and the existing job log view; no new tab.

## Constraints

- Only the owner approves (Touch ID, content-bound passkey of Wave 0). The broker alone holds credentials.
- No site values in tracked files; the Arc guest list, XO uuid and gateway come from `site.conf` as in phase 13.
- Records: LOG.md (start, each phase, end) and a CHANGES.md row per cycle, written by the job as `firmware-apply.sh`
  does.
- British English; zsh conventions of AGENTS.md (EXIT traps at top level, `&&` chains, quoting across ssh).

## Testing

- Unit / stub tests for the library and the job: stubbed `xe`, XO and iLO (as `firmware-apply-stubtest.sh` does),
  covering both modes, a guest that will not halt (back-out), resume from every recorded step, and the refusals.
- Broker self-test: the verb, its gate, the refusals, the lock kind, resume at start (`resuming` instead of
  `interrupted` for a resumable state file), Stop at every step, `host_guests_up`.
- Firmware regression: all phase 13 tests and a dry run of a catalogue entry, unchanged results.
- Live proof, owner present: one `reboot` cycle first; a `poweroff` cycle at the next real hardware job.

## Left to the builder

The exact function boundaries inside `firmware-apply.sh`, the state-file schema details, how the broker launches and
re-attaches jobs (following `host_firmware`), and the console wording.
