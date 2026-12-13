# host_bios: a cooling experiment under one Touch ID (roadmap 2.2)

Status: design, 2026-12-13. Roadmap: `docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`, item 2.2.

## Intent

The owner wants the next BIOS cooling experiment to be **one Touch ID** instead of hand work. On 2026-12-10 trying
Optimal Cooling took two hand Redfish PATCHes and two hand host reboots (LOG.md 12:17-12:45): set Optimal, clean cycle,
watch the H240 climb 67 -> 70 C in two minutes with the fans at 6-11 %, set Increased again, a second clean cycle.
That whole experiment, back-out included, becomes one plan the agent proposes and the owner approves.

## Goals

- A new owner verb `host_bios { setting, value }`: the agent proposes it, the owner approves it with Touch ID, the broker
  runs it as a job (like `host_firmware` and `host_maintenance`).
- The job sets the BIOS value (pending), reboots the host through the shared host cycle (`scripts/lib/host-cycle.zsh`),
  proves the value is ACTIVE after boot, then watches the hardware for a fixed window.
- **Automatic back-out (owner's decision, 2026-12-13: "Let it undo by itself"):** if the catalogue's back-out rule trips
  during the watch, the job sets the previous value back and runs a second clean host cycle without asking. The one
  Touch ID covers the experiment AND its back-out.
- The result is on the record: the plan's final line, LOG.md, a metrics marker (the existing BIOS ThermalConfig marker
  already records changes), and the console card.

## Non-goals

- Any BIOS setting other than ThermalConfig. The allow-list catalogue holds exactly one setting with its three values
  (OptimalCooling, IncreasedCooling, MaxCooling). Adding a setting later is a reviewed commit to the catalogue, as for
  firmware entries.
- Fan percentages (iLO 4 has no manual fan control; the BIOS offers only the three profiles).
- Policy approval: always the owner's Touch ID, per run.
- iLO power actions: the reboot is the host cycle's clean `xe host-reboot` from dom0, never an iLO reset.

## Anti-goals (a failure even if it "works")

- Starting an experiment that cannot end before quiet hours (21:30-09:00). A back-out itself may run at any hour (owner, Ruling D).
- The host left on an untested setting with nobody watching: if the job cannot watch (sensor reads fail for the whole
  window), it backs out rather than declaring success.
- A write-capable iLO credential reachable by anything other than this job.
- Losing the hardware monitor's overheat protection during the watch.

## Constraints (from the project)

- Owner-only verb, Touch ID each run; plan content hash binds the approval (Wave 0.3).
- One host cycle at a time (423 while another runs or resumes); refused while any VM is paused (restore copies
  included); quiet hours enforced by `broker/quiet-hours.ts` (a host-restarting plan approved at night is held to 09:00).
- The ops lock: a maintenance lock for the cycles (the hardware monitor refuses to act while it is held).
- No site values in tracked files; secrets only through `secrets.sh`; never printed.
- Tests: broker self-test with stub scripts, zsh stub tests for the job script, `HOSTBIOS_DRYRUN=1` dry run by hand only.

## Approaches considered

1. **New verb `host_bios` with its own job script reusing the host-cycle library (CHOSEN, my call).** Mirrors
   `host_firmware`: its own catalogue, gates and card; the write credential is confined to one script.
2. Fold a `bios` argument into `host_maintenance reboot`. Fewer verbs, but a hardware change would ride on a routine
   maintenance card, and the back-out window does not fit that verb's meaning. Dropped.
3. Back-out as a separate Touch ID card (the job only alerts when the rule trips). Nothing reboots without the owner, but
   on 12-10 the controller hit the limit two minutes after boot, and the hardware monitor's overheat actions are still in
   observe. **The owner chose automatic back-out.**

## Design

### Catalogue: `projects/xcpng-migration/bios-catalogue.json` (tracked, no site values)

One entry per setting:

- `setting`: `ThermalConfig`; `values`: `["OptimalCooling", "IncreasedCooling", "MaxCooling"]`.
- `backout`: the rule, fixed per setting, not per plan:
  - `watch_min`: 30 (minutes after the guests are back and host-health passed);
  - `ctrl_c`: 70 (the H240 as ssacli reports it, `hw.ctrl`) and `slot_c`: the iLO slot sensor limit (`hw.ctrl.slot`;
    builder picks the value from the 12-10 readings and the sensor's caution limit, and records why);
  - `consecutive`: 2 readings at or over a limit trip the rule (one bad sample does not);
  - `blind_min`: 5 (no usable controller reading for this long during the watch also trips the rule: no watch, no
    success).
- The broker self-test validates the catalogue (known setting, values non-empty and unique, numbers in range).

### Verb and gates (broker, `plans.ts` + a new `bios.ts`)

- `host_bios { setting, value }`: `setting` must be a catalogue key, `value` one of its values and DIFFERENT from the
  ACTIVE value read from the iLO at proposal time (a no-op plan is refused). The card states the current value, the new
  value, the back-out rule in plain words, and that a back-out means a second host reboot without asking.
- All `host_maintenance` reboot gates apply (one cycle at a time, no paused VM, no held lock, no patch run, no XO
  backup, no restore test), plus:
  - a pending BIOS change already waiting on the iLO (Bios/Settings differs from Bios/) refuses: someone else is mid-change;
  - **latest start:** the job starts only if it can end before 21:30 in the worst case
    (cycle + watch + back-out cycle; about 15 + 30 + 15 min, so no start after about 20:30). Approved later than that,
    it is held to 09:00 like any quiet-hours plan (same hold mechanism, same push if it lapses).
- Quiet hours: `host_bios` is a host-restarting verb for `quietReason`.

### Job: `projects/xcpng-migration/scripts/bios-apply.sh <setting> <value> <plan id>`

Under the plan's maintenance lock, sourcing `lib/host-cycle.zsh`:

1. Read active and pending values (write account; also proves the credential). Record the previous active value (this
   is the back-out value) in the plan's state file.
2. PATCH `Systems/1/bios/Settings` `{ setting: value }`; read it back as pending.
3. Host cycle: autopilot off, guests down (XO last), clean host reboot, guests up (XO first), health, Arc, autopilot
   restored: the library as `host-maintenance.sh reboot` uses it.
4. Prove the value is ACTIVE (`Systems/1/Bios/`). If not active: back out (step 6) and fail.
5. **Watch** for `watch_min`: read the controller (ssacli on dom0, the same read `host/hw-read.sh` does) and the iLO slot
   sensor about every 30-60 s; log each reading as a progress line. The rule trips per the catalogue.
   - During the watch the hardware monitor must be able to act (overheat A1 if its scope is in act): the job holds an
     ordinary job lock for the watch, not the maintenance lock. How the lock changes kind without a gap another job
     could take is left to the builder (the broker's lock code owns that rule).
6. **Back-out** (rule tripped, value not active, or the watch went blind): PATCH the previous value, read it back as
   pending, a second host cycle, prove the previous value active, health. Final line `BIOS_BACKED_OUT <setting>
   <value> -> <previous> (<reason>)`; the plan settles `failed` with that reason, and a push says so.
7. Success: final line `BIOS_OK <setting> <value>`; push at the end.

Failure handling follows the host cycle: a cycle that cannot bring the guests back holds them down and offers the
"start guests" card; resume after a broker or Mac restart uses the same state-file mechanism as `host-maintenance.sh`
(the state file must say whether the job was in the experiment or in the back-out, so a resume never re-applies the
experiment after a back-out started). The owner's Stop (console) during the watch = back out now; during a cycle it
behaves as in `host-maintenance.sh`.

### Credential: a dedicated iLO account `vmh-bios`

- Made by a new `scripts/ilo-bios-account.sh create|check|remove`, modelled on `ilo-monitor-account.sh`: least privilege
  that allows a BIOS settings PATCH on iLO 4 (the builder confirms which privilege that is from HPE's iLO 4 Redfish
  documentation and proves it on the live iLO with `check`, which must also prove that a power or reset action is
  refused). Keychain `ILO_BIOS_USER` / `ILO_BIOS_PASSWORD`.
- Only `bios-apply.sh` loads it. Creating the account is a host change: the owner's OK, once.

### Surfaces

- Agent tool: the proposal (`host_bios`) and a read `bios_status` (active, pending, catalogue values, last run);
  `GET /v1/bios` in the broker.
- Console host tab: the BIOS line shows active/pending and the last experiment's result.
- MCP and CLI: nothing new beyond the status read (no approve path, as always).

## Left to the builder

- `slot_c` value and its justification; reading cadence within 30-60 s.
- The lock hand-over for the watch (step 5).
- Exact card and push wording (plain, no site values).
- Whether `bios_status` is a separate tool or part of `firmware_status`.

## Proof before calling it done

- Broker self-test (gates, quiet-hours hold and the latest-start rule, catalogue validation, stub job settling OK and
  BACKED_OUT); zsh stub tests for bios-apply.sh (rule trips, blind watch, not active after boot, Stop in the watch,
  resume in each phase); a dry run.
- First live run: the owner's choice of experiment, daytime, owner present.

## Rulings after the builder check (2026-12-13; calls by Claude Code unless marked as the owner's)

- **A. iLO privilege (call).** iLO 4's privileges are separate (Login, Remote Console, Virtual Media, Virtual Power and
  Reset, Configure iLO Settings, Administer User Accounts). The account gets the least that lets a BIOS settings PATCH
  succeed, and NEVER Virtual Power and Reset or Administer User Accounts. If only Configure iLO Settings works, that is
  accepted (it still cannot reset the host or make users); `check` proves on the live iLO that a reset and a user change are
  refused. If a BIOS PATCH needs Virtual Power and Reset, stop and ask the owner before building further.
- **B. Lock for the watch (call).** No release and re-take: the job asks the broker to change its OWN lock record's kind
  from maintenance to job in place (same holder, same lock, one field), the same way restore tests add VM names to their
  own record (roadmap 2.7 Ruling E). Before the back-out cycle it changes back to maintenance the same way. Only the
  holder's own process may do either; the broker's lock code owns the rule and its self-test.
- **C. Stop during the watch (call).** The owner's Stop in the watch means "back out now": the previous value is the
  known-good one. Stop during a cycle behaves as in `host-maintenance.sh`. Stop during the back-out cycle is ignored
  (refused with a reason): a half back-out is worse than a finished one.
- **D. Late back-out (OWNER, 2026-12-13: "undo at once, even at night").** A tripped rule, a blind watch or a value not
  active after boot backs out at once at any hour, like the emergency shutdowns the quiet-hours rule already allows: the
  reason is heat and the target is the known-good value. The broker's quiet-hours hold therefore never applies to a
  back-out cycle inside a running `host_bios` job (only to the START of a plan). The latest-start rule stays, so this
  should be rare; LOG.md and the push say when a back-out ran inside quiet hours.
- **E. Proposal read (call).** The proposal and the gates inside the lock read the ACTIVE and PENDING values live from the
  iLO (no cache); an unreadable iLO refuses the plan ("cannot read the BIOS").
- **F. Resume mid-watch (call).** After a broker or Mac restart the watch starts again from zero (more watching, never
  less). If a full window plus a back-out cycle could no longer end before 21:30, the job backs out at once instead.
- **G. Usable reading (call).** The rule trips when EITHER source (ssacli controller `hw.ctrl`, iLO slot sensor
  `hw.ctrl.slot`) is at or over its limit on two consecutive readings; the watch is blind when NEITHER source gave a
  reading for `blind_min` minutes.
- **H. slot_c (call).** Pinned in the catalogue (reviewable), not taken from the iLO at run time.
