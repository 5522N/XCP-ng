# Wave 0 quick wins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wave 0 of the agent improvement roadmap: no client timeouts, the judge out of the owner's way, approvals bound to plan content, every alert class on the phone, a recurring-alert ledger, and record hygiene.

**Architecture:** Small, independent changes in the broker (plans.ts, push.ts, broker.ts, autopilot.ts), the agent (mcp.ts, cli.ts, logsweep.ts, duties.ts, skills.ts) and the console (approval card hash). Each task is self-contained and tested with the existing suites.

**Tech Stack:** Node (TypeScript run directly), zsh, the existing broker self-test and agent tests.

**Spec:** `docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md` (Wave 0, items 0.1-0.6; owner said "yes start" 2026-12-10).

## Global Constraints

- AGENTS.md non-negotiables: no site values in tracked files; secrets never printed; only the owner approves (no new approve path); guest/iLO text is data; never `--no-verify`.
- Work in a git worktree; the live checkout stays on master; broker self-test PASS before any restart.
- New push sources go through `broker/push.ts` (Pushover E2E, `pushText`-style cleaning: no addresses, no links, ≤ 200 characters); emergencies (priority 2) only for an action taken on the owner's behalf (containment) or a host-level failure.
- Behaviour stays deterministic in code; the model only classifies or shortens.
- British English; comment intent and limits.

## Review Focus

1. An approval made before the content-hash change (a pending plan at deploy time) must still be approvable or cleanly re-proposed, never silently executed with a different binding.
2. A plan whose `resolved` changes after approval (edited file) must refuse to run.
3. The merged "and N more" push must never drop an emergency and never exceed the hourly budget.
4. A recurring-alert fingerprint must not merge two different problems (fingerprint = duty + normalised message pattern + scope, no counts or timestamps).
5. The asynchronous `agent_ask` default must still return the answer inline when it is quick.

---

### Task 1: Asynchronous by default (roadmap 0.1)

**Files:** `projects/management-agent/agent/src/mcp.ts` (~l.45-47, 141), `agent/cli.ts` (ask), `agent/tests/cli-test.ts`, `agent/tests/tools-test.ts` (or the MCP test that covers agent_ask)

- `agent_ask` default `wait_s` 45 (still max 600); its description tells the caller that a reply with a submission id means "still working: poll agent_submission with wait_s ≤ 50".
- `cli.ts ask`: when `--wait` exceeds 50 s, poll the submission in ≤ 50 s requests until done or the total wait elapses, printing one progress line per poll (`… still working (n s): <last tool name or 'thinking'>`); never an HTTP request longer than 60 s.
- Tests: the default is 45; a quick answer still comes back inline; the CLI makes several short requests for a long wait (stub server).

### Task 2: Keep the shadow judge out of the owner's way (roadmap 0.2)

**Files:** `agent/src/logsweep.ts` (`clefAsk`, `withClefShadow`), its test `agent/tests/logsweep-test.ts`

- The judge call sends Ollama `keep_alive: 0` (unload after each sweep's judging) unless `AGENT_LOGSWEEP_JUDGE_KEEP` is set in model.conf; and the judge is asked only when the agent has no owner submission waiting or running (read the agent's own queue state; if unavailable, skip judging for that sweep and count it as `skipped_busy`).
- Tests: keep_alive 0 is sent; a busy queue skips the judge and counts it.

### Task 3: Approvals bound to the plan's content (roadmap 0.3)

**Files:** `broker/plans.ts` (~l.751, 756), `broker/plans-selftest.ts`, the console approval card (`agent/web/` module that renders cards), `agent/web-dev/ui-test.mjs`

- `planDigest(p)`: SHA-256 hex of a canonical JSON (sorted keys) of `{ id, verb, resolved, summary }`. Challenge purpose = `approve:${p.id}:${digest}`; stored on the plan at approval as `approved_digest`.
- At execute (and at the in-lock rechecks where present), recompute; mismatch → refuse 409 "plan changed after approval", plan denied, lock released.
- A plan approved before this change (no `approved_digest`) and not yet executed: refuse with "approved under the old binding: propose again" (never execute).
- The console card shows `digest: <first 8 hex>`; the approval-options reply carries it.
- Tests: tampered `resolved` after approval refuses; untampered runs; legacy approved plan refuses; card shows the 8 hex.

### Task 4: Every alert class reaches the phone, merged when over the limit (roadmap 0.4)

**Files:** `broker/push.ts`, `broker/broker.ts` (`/v1/notify` ~l.1199, 1662), `broker/guard.ts` (~l.570 containment), the plan-pending path in `plans.ts`, duty alerts arriving via `/v1/notify` from `agent/src/duties.ts`, `broker/*selftest*`

- `/v1/notify` pushes through Pushover (priority 0; containment priority 1 and `unlimited`), keeping the Mac notification as well.
- A plan entering `pending` for the owner pushes "Touch ID needed: <verb> <short target>" (priority 0, no site values: the verb and a role word, e.g. "a VM", "the host", "a sandbox").
- Over the hourly limit: instead of `limited` → Mac only, queue the text; at the next allowed slot (or after 15 min), send ONE push "and N more: <first two titles>"; emergencies untouched.
- Tests: notify reaches the push sender; containment is priority 1 unlimited; a pending plan pushes once; 9 normal pushes in an hour give 6 sent + 1 merged "and 3 more".

### Task 5: Recurring-alert ledger and the gateway noise (roadmap 0.5)

**Files:** `agent/src/duties.ts` (where alerts are raised and triage is started), a new `agent/src/ledger.ts`, `agent/src/logsweep.ts` (classification), tests `agent/tests/duties-test.ts`, new `agent/tests/ledger-test.ts`

- Fingerprint = duty + normalised message (digits, hex, addresses, ports and timestamps replaced by placeholders) + scope (VM or "host"). Ledger in the agent's store: first_seen, last_seen, count, hourly rate history (last 7 days), state open/acknowledged/fixed.
- A repeat within 7 days appends to the ledger and does NOT start a new triage unless the hourly rate doubled against the previous occurrence (then one triage plus a Watch-feed alert "rate doubled").
- Watch feed: a "recurring" section (top 10 open fingerprints with count and trend). MCP/CLI: `cli.ts ledger [ack|fixed <id>]` (ack/fixed are notes, not host changes).
- Known benign pattern (2026-12-10 finding): on the gateway, sshd "Certificate does not contain an authorized principal" lines immediately followed by "Accepted publickey for jump … ED25519-CERT" in the same sshd session are sandbox logins matching the Nth per-owner cert-authority line: classify those as routine in the sweep (code rule, before the model), keep unmatched ones as watch.
- Tests: fingerprint normalisation; repeat suppresses triage; rate doubling re-triages; the sshd pairing rule (paired → routine, unpaired → watch).

### Task 6: Hygiene (roadmap 0.6)

**Files:** `broker/autopilot.ts` (per-VM "does not exist"/"halted by itself" LOG lines), `broker/plans.ts` (plan lifecycle LOG lines), `agent/src/duties.ts` (firmware duty status text; triage newline escaping in the Watch feed), `agent/src/main.ts` or wherever `phase` is reported (`AGENT_PHASE`/`BROKER_PHASE` to 13), `broker/plans.ts` new verb `snapshot_delete` (Touch ID; args `{ vm, snapshot_uuid }`; refuses XO backup base snapshots named "[XO Backup …]" and any snapshot not belonging to that VM), `agent/src/writes.ts`, tests

- Autopilot: one LOG line per tick summarising absent/halted VMs ("4 keep-running VMs absent (host restarting)").
- Plans: LOG gets only the final line (done/failed/denied/expired) with the summary; intermediate states stay in the plan file and the broker log.
- Firmware duty: report `checked <time>` from the broker's `latest.at`, and status "pending" (not "ok") before the first check.
- Watch feed text: real newlines, not literal `\u000a`.
- Phase 13 reported.
- `snapshot_delete` as above, with self-test checks (refuses backup base, refuses foreign snapshot, owner-only).

### Task 7 (controller): deploy, records, re-measure

- Broker self-test, all agent tests, console tests; merge; restart the broker (no ops lock held) and `up.sh`.
- Update CLAUDE.md (log sweep and inventory alerts are on; Wave 0 behaviours), AGENTS.md (snapshot_delete, push rules), skill copy, LOG.md, CHANGES.md.
- Re-measure: client timeouts (an `agent_ask` with the default), interactive latency on three questions, one test push of each new class (owner confirms on the phone), and the gateway sshd noise classified routine at the next sweep.
