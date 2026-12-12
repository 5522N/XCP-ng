# Restore proof Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove on a weekly rotation that each long-lived VM restores from its newest XO backup and boots with no
network, keep a proof ledger with RTO/RPO and evidence, and alert when a proof is older than 35 days.

**Architecture:** A zsh job `scripts/restore-test.sh` (restore through the existing `xo-vm/xo-backup.mjs restore`, then
dom0 `xe` for isolation, boot checks, shutdown and a guarded uninstall) launched by a new broker plan verb
`restore_test`; a broker module `restores.ts` (rotation, ledger, gates); every watcher skips the tag `restore-test`;
the agent gains a `restores` duty, digest lines and a console panel.

**Tech Stack:** zsh scripts, Node TypeScript broker and agent, XO JSON-RPC via the existing helper, XAPI `xe` on dom0.

**Spec:** `docs/superpowers/specs/2026-12-13-restore-proof-design.md` (rulings R1-R8 and Ambitions 1-5 bind).

## Global Constraints

- AGENTS.md binds every task. NEVER import `broker/broker.ts` or `agent/src/main.ts`; never run `node broker.ts` except `--selftest`.
- Nothing live: no restore, no `xe` against the real dom0, no XO call, no Keychain read in tests; stubs only. The script's live path refuses unless the broker started it for an approved plan (same guard as `firmware-apply.sh`); `RESTORE_DRYRUN=1` (exactly `1`) reads and prints only.
- Do not change files on the XO VM (`xo-vm/*.mjs` is deployed there; redeploying is an owner-approved host change): tag fixes happen with `xe` on dom0 after import.
- `restore_test` is an owner verb; policy approval only when the broker env has `RESTORE_POLICY=auto` (R1).
- Destroy guard R2 exactly: recorded uuid + tag `restore-test` + name prefix `[restore test] ` + every VDI with one VBD and not one of the source VM's VDIs.
- Isolation R3 exactly: zero VIFs read back before first start; tags added `restore-test`, `no-auto-patch`, `maintenance`; tags removed `vmh-agent`, `agent-built`, `os:*`, `sbx-*`, `hostkey-*`; `other-config:restore-test-of=<source uuid>`.
- Boot evidence R5 from `xe` only; screenshot never parsed.
- Slot R6: Wednesday 11:00 local, retry daily to Sunday; refuse during 00:30-02:30 local, `patch.lock`, a held lock or host cycle; storage R7 (free ≥ 3x newest backup size; abort above 80 % used).
- Long-lived VMs: `remediation.json` keep_running minus the XO VM (by `SITE_XO_UUID`) and VMs tagged `infra`, plus VMs tagged `restore-rotation`.
- No site values in tracked files; British English; 24-hour times.

## Review Focus

1. The copy is never started with a VIF, even if the VIF strip half-fails or XO re-adds one — Task 2.
2. A failed run (import error, boot timeout, shutdown timeout, broker restart mid-run) leaves the copy halted, alerts, and never destroys — Tasks 2, 3.
3. The copy never appears as a guest anywhere: availability outage on destroy, inventory, patch list, guard unknown VM, autopilot — Task 1.
4. The backup or patch window and low storage refuse cleanly with a reason the digest can show — Task 3.
5. A Windows source (no os-version) still passes on PV drivers and clean shutdown — Task 2.

---

### Task 1: Every watcher skips `restore-test`

**Files:** Modify `broker/availability.ts`, `broker/inventory.ts`, `broker/guard.ts`, `broker/autopilot.ts`, `broker/metrics-wire.ts`, `projects/xcpng-migration/scripts/patch-monthly.sh`; tests in the matching `*-selftest.ts` and a `patch-monthly` stub case if one exists (else a focused zsh test).
- Produces: `isRestoreCopy(tags: string[]): boolean` in a small shared module `broker/vmtags.ts` (also `isSandbox` moved there if trivial).
- [ ] Failing tests: availability records no `av_seen`/outage for a `restore-test` VM appearing and vanishing; inventory never reads it; guard treats it as known (no "VM not in the inventory" alert) and attributes storage growth to it when the lock names it; autopilot ignores it; metrics collector skips it; patch-monthly never selects it.
- [ ] Implement; broker self-test PASS; `zsh -n`; commit `watchers skip restore-test copies (roadmap 2.7)`.

### Task 2: `restore-test.sh` job and its tests

**Files:** Create `projects/xcpng-migration/scripts/restore-test.sh`, `host/restore-dom0.sh` (dom0 steps sent by `ssh … 'bash -s'`), `scripts/restore-test-test.sh` (pure parts), `scripts/restore-test-stubtest.sh` (fake `xe`, fake xo-backup, fake vnc capture).
- Interface: `restore-test.sh <source-vm> <source-uuid> <plan-id>`; prints one-line progress `STEP <name> <detail>`, `PROOF {json}` before the last line, last line `RESTORE_OK <vm> <copy-uuid>` or `RESTORE_FAILED <step> <reason>`; exit 0 only with RESTORE_OK. PROOF json: `{ source, source_uuid, copy_uuid, restore_point, restore_point_age_s, import_s, boot_s, shutdown_s, checks: {vifs_zero, start_time_new, guest_metrics, cpu_advancing, clean_shutdown}, screenshot, chain: {points, newest_age_s, gaps_7d}, throughput_gib_min }`.
- Steps in order: gates (dry-run/live guard, lock is the plan's, storage R7, backup list + chain health A3) → import via `xo-backup.sh restore` → read `restoredVm` → R3 isolation with read-back (abort before start on any mismatch) → start → R5 checks (10 min metrics timeout, 60 s CPU advance) → screenshot (best effort, not a gate) → clean shutdown (5 min) → R2 destroy guard → `xe vm-uninstall` + leftover VDI check → PROOF → RESTORE_OK. Any failure after import: shut down if running (clean, then report; never hard), keep the copy, RESTORE_FAILED. SIGTERM/HUP: exit 143 with no final line (the broker resumes or reports).
- [ ] Failing stub tests for every branch (incl. Review Focus 1, 2, 5), then implement; `zsh -n`; `RESTORE_DRYRUN=1` against stubs prints the planned `xe` steps; commit.

### Task 3: Broker verb, rotation, ledger

**Files:** Create `broker/restores.ts` + `restores-selftest.ts`; modify `broker/plans.ts` (verbs `restore_test`, `restore_cleanup`; lock with `vms: [source, copy name]`; success regex `RESTORE_OK`; activity record on the source), `broker/broker.ts` (`GET /v1/restores`, rotation tick, `PUSH_DUTIES` gains `restores`), `AGENTS.md` rows.
- Produces: `/v1/restores` → `{ policy: "owner"|"auto", next: { vm, due_at, reason }, vms: [{ vm, uuid, last_ok_at|null, last_run: {at, outcome, step?, plan}, rpo_s, rto_s, age_days }], leftovers: [{ uuid, name, since }] }`; ledger `~/.local/share/vmh000-xcpng/restores/<uuid>.jsonl` (one PROOF per run plus outcome); screenshot beside it.
- Rotation: at the Wednesday 11:00 slot (retry daily to Sunday) the broker proposes the `restore_test` plan for the oldest-proof VM (owner card, push "Touch ID needed: restore_test <role>"); with `RESTORE_POLICY=auto` it is policy-approved. Gates refuse with reasons (window, locks, storage, no backup, xo, sandbox, contained).
- `restore_cleanup <uuid>`: owner verb, same R2 guard, for leftovers.
- [ ] Failing self-test cases for gates, rotation choice, slot/retry, ledger append, policy switch, R2 guard via stub; implement; SELFTEST PASS; commit.

### Task 4: Agent: duty, digest, console, MCP/CLI

**Files:** Modify `agent/src/duties.ts` (duty `restores`, dailyAt 09:15: alert when a long-lived VM's newest proof > 35 days or none, the last run failed, or a leftover copy exists; recovery when cleared), `agent/src/digest-wire.ts` + `digest.ts`/`digest-extra.ts` (coming up: next test; waiting: restore card; handled: policy proofs; runway: whole-host restore estimate from throughput (A2); unusual-style note when RTO > 2x its median), `agent/web/` (Restores panel in the Backups tab: per VM proof card with RPO/RTO split, sparkline, screenshot via a signed-in route, failed step), `agent/src/mcp.ts` (`agent_restores`, facts only), `agent/cli.ts` (`restores`).
- [ ] Failing tests (duties, digest-wire, digest-extra, tools, cli, ui-test); implement; all suites + web tests + pre-commit --all; screenshots light/dark; commit.
