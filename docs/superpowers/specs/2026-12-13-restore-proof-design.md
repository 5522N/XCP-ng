# Restore proof (roadmap 2.7): design

Status: designed 2026-12-12 overnight by Claude Code on the owner's authority ("unless it is a potentially breaking change,
assume I will approve your suggestions within the realms of this next design and build stage and proceed on your own
authority"; owner chose 2.7 and "keep on a branch" for the morning review). Roadmap row 2.7 in
`docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`.

## Intent

Backups are only as good as the last restore that worked. There has been one restore test ever (2026-11-29, the RHEL
guest, by hand, about 10 minutes), the Windows guest has never been restored, and the backups sit on the same RAID whose
controller locked up. The owner wants to be out of the loop: the system should prove, on a rotation, that each long-lived
VM can be brought back from last night's backup and boots, record how long it took and how old the restore point was,
and say so in the digest. Success (roadmap): every long-lived VM has a restore proof under 35 days old.

## Goals

- A plan verb `restore_test <vm>`: restore the VM's newest XO backup as a copy, strip every VIF before it starts, boot it
  with no network, check it came up, record the evidence, clean-shut it, destroy only that copy and its disks.
- A rotation: one long-lived VM per week (so each is proven well inside 35 days), on a weekday daytime slot.
- A proof ledger per VM: when, which restore point, its age (RPO), restore time and boot time (RTO), what was checked,
  outcome, plan id; a console panel and the digest's "coming up" / "waiting" lines read it.
- A duty `restores` (daily) that alerts when a long-lived VM's newest proof is older than 35 days, or the last run failed.

## Non-goals

- The off-host copy (waits for the NAS, roadmap 1.5 note).
- Restoring the XO VM itself (not in the VM backup job; its config/metadata job is separate and needs XO to restore).
- Starting a copy on any network, ever.
- Application-level checks inside the guest (it has no network; the copy's identity must never meet the live one's).

## Anti-goals (failure even if it works)

- A restored copy that touches the LAN, Azure Arc or Sentinel (a duplicate identity in Sentinel), or any live guest.
- Destroying anything that is not the copy this plan created.
- A restore that fills the storage, runs during the nightly backup or a patch run, or trips the guard, autopilot,
  availability history, inventory or patching into treating the copy as a guest.
- Noise: a weekly test that pushes when it passes.

## Constraints

- Every rule in AGENTS.md. Owner's standing rule: destroying VMs, disks or snapshots needs the owner's explicit OK each
  time. Ruling R1 below resolves this with the roadmap's "destroy only tagged copies".
- VMs only: quiet hours do not apply (physical host only), but the slot is daytime anyway so a failure meets an owner.
- Never during the 01:00 backup, the 03:30 patch day run (`patch.lock`), a host cycle or a held maintenance lock.
- No guest text parsed for facts (AGENTS.md rule 4): boot evidence comes from XAPI on dom0, never from the guest.

## Approaches

- **A. A dom0-side script driven by the broker as a plan job (chosen).** `scripts/restore-test.sh` runs under the plan's
  ops lock like `iso-vm.sh`: restore through `xo-backup.mjs`, then `xe` on dom0 for VIFs, start, metrics, shutdown,
  uninstall. Same patterns as every other verb; testable with stubs; a dry-run mode.
- **B. XO's built-in backup health check.** Rejected: it boots the copy with its network (the skill forbids it for these
  guests: address and Arc identity clash).
- **C. Restore to a sandbox network instead of no network.** Rejected for now: the copy would still carry the live
  guest's Arc identity and could reach agent-gw's allow-list (Microsoft endpoints are not on it today, but one
  misconfiguration away). No network is the safe floor.

## Rulings (Claude Code, on the owner's authority; each overturnable in the morning)

- **R1. Approval.** `restore_test` ships as an OWNER verb (Touch ID per run), so the owner's standing destroy rule holds
  as it stands. The rotation proposes the plan card on its slot; the owner approves it from the phone. A switch
  `RESTORE_POLICY=auto` (broker environment, off by default) makes the rotation's own plan policy-approved (like
  `sandbox_create`), and only the owner sets it, once they have watched a few runs. Cost if wrong: one Touch ID a week.
- **R2. What may be destroyed.** Only a VM whose uuid this plan recorded from `xo-backup.mjs`'s `restoredVm` line, that
  still carries the tag `restore-test` and the name prefix `[restore test] `, and whose disks all belong to it alone
  (VBD count 1, not the source's VDIs). Anything else: refuse, alert, leave it. A copy left behind by a failed run is
  never swept automatically: the duty alerts and the owner's card offers `restore_cleanup <uuid>` (owner verb).
- **R3. Identity isolation.** Before the copy's first start: destroy every VIF, then verify zero VIFs; add tags
  `restore-test`, `no-auto-patch`, `maintenance`; remove inherited tags `vmh-agent`, `agent-built`, `os:*`, `sbx-*`,
  `hostkey-*`; set `other-config:restore-test-of=<source uuid>`. Start only after that read-back.
- **R4. Who ignores the copy.** The guard, autopilot, availability history, inventory, patching and the metrics VM
  collector skip any VM tagged `restore-test` (as they skip `sandbox`), and the ops lock names the copy so G3 storage
  attribution knows it.
- **R5. Boot evidence (no guest text).** From dom0 `xe`: power-state running, a new `start-time`, domain id; guest metrics
  appear (Linux: `os-version` present; Windows: `PV-drivers-detected true`) within 10 minutes; the domain's CPU time keeps
  rising for 60 s after (not hung); then `clean_shutdown` succeeds within 5 minutes (the OS answered an ACPI request:
  strong evidence it booted fully). Plus a console screenshot through the existing `vnc-bridge.py` taken just before
  shutdown, stored with the proof as evidence for the owner (never parsed).
- **R6. Rotation and slot.** Long-lived VMs = `remediation.json` `keep_running` minus `xo` and `agent-gw` (infra), plus
  any VM tagged `restore-rotation`. One per week, oldest proof first, Wednesday 11:00 local (after the patch Wednesday's
  03:30 run has finished; not the backup hour). A skipped slot (lock held, backup running, storage under 2x the backup
  size free) retries daily at 11:00 until done that week.
- **R7. Storage guard.** Refuse to start unless the SR's free space is at least 3x the VM's newest backup size, and
  abort if the copy's import pushes the SR over 80 % used.
- **R8. Measured.** RTO = restore import time + time to guest metrics; RPO = restore point's age at start. Both kept per
  run; the digest shows the latest per VM and the 12-run trend.

## Ambitions (owner: "be ambitious and innovative")

1. **Proof card with evidence.** The console shows per VM: last proof, restore point age, RTO split (import / boot /
   shutdown), the boot screenshot, and a 12-run sparkline of RTO; a failed proof shows the step it died at.
2. **Restore drill timer for the replacement host.** The proof ledger keeps import throughput (GiB/min) so 3.7's
   migration plan can estimate a whole-host restore: "all long-lived VMs back in about N minutes from local backups".
   Shown in the digest's runway section.
3. **Backup chain health.** Before restoring, read `listVmBackups` for the VM: count of restore points, newest age, gaps
   in the nightly chain over 7 days; a gap or stale newest point is a finding even if the restore passes.
4. **Digest integration.** "Coming up": next restore test and which VM; "waiting": a restore card; "handled without you":
   proofs passed by policy (once R1's switch is on); unusual: RTO far above its own history.
5. **Dry run that proves the plumbing.** `RESTORE_DRYRUN=1` does every read (backups list, SR space, locks, tags) and
   prints the exact `xe` steps it would take, touching nothing: the morning review can run it safely.

## Left to the builder

Exact JSON of the proof ledger (`~/.local/share/vmh000-xcpng/restores/<vm-uuid>.jsonl`), the console panel's layout
(Intersect, the History tab pattern), how the screenshot is stored (PNG beside the ledger, served signed-in only).

## Tests

Broker self-test: verb gates (owner verb; policy only with the switch; refusals for xo, sandboxes, missing backup, locks,
backup window, patch.lock, low storage), rotation choice, ledger, R2 destroy guard, R4 skips in guard/availability/
inventory/autopilot/metrics. Script tests: `restore-test-test.sh` (pure parts) and a stub test driving every branch with a
fake `xe` and fake `xo-backup` (incl. VIF strip read-back failure → no start; shutdown timeout → copy kept + alert; a uuid
mismatch → refuse destroy). Agent: duty `restores`, digest lines, console panel (ui-test). No live restore until the owner
approves one.
