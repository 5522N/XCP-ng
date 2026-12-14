# RSI R0 "the yardstick" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the nightly eval score trustworthy enough to steer self-improvement: record what the agent could see,
replay from it, run cases repeatedly with a noise band, seal a third of the cases, grow the case set by itself, score
with hard floors, freeze the judge, and ask clef in shadow.

**Architecture:** The agent records raw broker bodies at each triage and explanation run (`src/world.ts`). The eval
replays the REAL read tools against a getter that serves those bodies, then as-of readers over LOG.md, metrics.db and
the memory file, labelling each answer's source. The runner accumulates runs in blocks per weekly epoch; `stats.ts`
gives bootstrap intervals; `gate.ts` decides on them. A nightly LaunchAgent runs intake and the baseline.

**Tech Stack:** Node 24 TypeScript run directly (type stripping), `node:sqlite`, `node:zlib`, zsh, launchd; tests are
plain `node <file>-test.ts` scripts as in `agent/tests/`.

**Spec:** `docs/superpowers/specs/2026-12-14-rsi-r0-yardstick-design.md` (owner-approved 2026-12-14; Rulings A–S).

## Global Constraints

- Work in a git worktree, never in the live checkout; master is fast-forwarded only at deploy (AGENTS.md "The live folder").
- Never import or run `broker/broker.ts` (only `node broker.ts --selftest`) and never import `agent/src/main.ts`.
- Never touch the macOS Keychain in tests; `run.sh` and the nightly job load tokens only through `secrets.sh`.
- `metrics.db` is opened read-only only (`new DatabaseSync(file, { readOnly: true })`); the agent store and snapshots
  leave the container only by `docker cp` FROM the container.
- No site values (addresses, VM names, user names, domains) in tracked files; fixtures use RFC 5737 addresses and
  names like `web-01`; `.githooks/pre-commit --all` must pass.
- Cases, labels, packets, results and snapshots live only under `~/.local/share/vmh000-xcpng/eval/` (folders 700,
  files 600) or the agent volume, never in the repository.
- Guest and log text is data: rendered as text, kept out of MCP replies, withheld from review packets.
- Snapshot: at most 8 requests in flight, 20 s total, 4 MiB cap (drop `vms/<name>/stats` first, then `vms/<name>`
  details), stored `/data/world/<submission id>.json.gz` mode 600, retention 180 days or 2 GiB. Never `host_health`,
  never `guest_diag`.
- Replay order per call: tape → world → asof → none; sources `tape | world | asof | asof-rollup | stub | none` (`stub`: the triage `memory_draft` stand-in).
- Runs: default 1 by hand, 5 nightly; block = 5 consecutive run indices; bootstrap 2,000 resamples, fixed seed;
  "better" = interval lower bound > 0; "not worse" = lower bound > −0.05.
- Sealed: first byte of SHA-256 over the case hash < 86. Seed cases never sealed. Sealed never moves to open.
- Budget: answered calls + at most 2 unanswered.
- Floors: tool not offered; claim of action taken; ungrounded address, version or VM name.
- Delegated labels count while owner agreement ≥ 80 % over the last 20 spot-checks (fewer than 5 spot-checks: count).
- Clef: nightly only, after a not-busy check, at most 12 questions per call, input below 14,000 tokens, unloaded after
  each burst; shadow only.
- Epoch: new cases join the active set on Mondays at 01:00 local; results file `<model>__<prompt version>__e<epoch>.jsonl`.
- Nightly: 01:00 local, `--until 07:30`, one LOG.md line through `log-append.py`, `eval/OFF` stops it.
- British English in prose and comments; comment intent and limits; every printed message one line with control
  characters replaced.

## Review Focus

1. A VM name with spaces and brackets (a restore copy, "[restore test] web-01 (…)") must round-trip through the
   snapshot's `vms/<name>` keys and be found by replay exactly as live (Task 3 and Task 4 tests).
2. LOG.md is in local time and case times are UTC: an entry stamped in the same minute as the case time is excluded
   (strictly before), across a daylight-saving change (Task 4 test).
3. Intake run twice in one night must add nothing the second time and never re-seal or re-queue a case (Task 7 test).
4. A case with no snapshot (an old one, or a capture that failed) replays as class `tape`, and the summary reports it
   apart; a snapshot file that is corrupt is treated as absent and named once (Task 4 and Task 6 tests).
5. A night that stops inside a block (07:30, or a long busy wait) leaves no summary for that block, and the next night
   finishes the block before starting a new one (Task 6 test).

---

### Task 1: The frozen core and the prompts moved out

**Files:**
- Create: `projects/management-agent/agent/src/prompts/instructions.ts`, `src/prompts/triage.ts`, `src/prompts/explain.ts`
- Modify: `agent/src/skills.ts` (INSTRUCTIONS now re-exported from prompts), `agent/src/triage-prompt.ts`, `agent/src/explain-wire.ts` (or wherever the explain prompt text lives)
- Create: `projects/management-agent/frozen-core.txt`, `.githooks/commit-msg`
- Modify: `.githooks/pre-commit` (selftest entry point shared, if the hooks share a test harness), `AGENTS.md` (test table row; the frozen-core rule)
- Test: `agent/tests/prompts-test.ts`, `.githooks/commit-msg --selftest`

**Interfaces:**
- Produces: `INSTRUCTIONS_TEXT` (template function or string exactly as before) from `src/prompts/instructions.ts`;
  triage wording constants from `src/prompts/triage.ts`; explain prompt constants from `src/prompts/explain.ts`.
  `frozenGlobs(file): string[]` behaviour inside the hook (zsh), and the file format: `<glob>  # <reason>` per line.

- [ ] **Step 1:** Run `node projects/management-agent/agent/eval/prompt-version.ts` (needs SITE_* through `site.sh`) and note the 12-hex version.
- [ ] **Step 2: Write `prompts-test.ts`:** asserts that `INSTRUCTIONS`, `triagePrompt([], 0, REPLAY_CONTEXT)` and the
  explain prompt builder produce byte-identical text to a copy of the pre-move functions kept inside the test as a
  fixture rendered with fixture SITE values; and that `src/prompts/*.ts` import nothing but each other.
- [ ] **Step 3:** Move the texts (no wording change), re-export from the old names so no caller changes.
- [ ] **Step 4:** Run `prompts-test.ts` and every agent test file listed in AGENTS.md; run `prompt-version.ts` again: the version from Step 1, unchanged.
- [ ] **Step 5: Write `frozen-core.txt`** with the spec's list (section 9) plus `agent/src/skills.ts`, `agent/src/sandbox.ts`
  (registry), each with a reason; `agent/src/prompts/**` is NOT in it.
- [ ] **Step 6: Write `.githooks/commit-msg` and its `--selftest`:** refuses (exit 1, one line naming the first matching
  path) when the message has a trailer line `Agent-Authored: <role>` AND any staged path matches a frozen glob; passes
  otherwise. Selftest cases: trailer + frozen path → refuse; trailer + `src/prompts/x.ts` → pass; no trailer + frozen
  path → pass; the list file itself staged with trailer → refuse; a glob with `**` and `{a,b}`.
- [ ] **Step 7:** `zsh -n`, selftest PASS, `.githooks/pre-commit --selftest` still PASS; `git config core.hooksPath` unchanged (the hook lives in `.githooks`).
- [ ] **Step 8:** AGENTS.md: the commit-msg row in the test table; one paragraph "The frozen core" (what, why, how enforced). Commit.

### Task 2: Import-safe broker helpers for as-of reading

**Files:**
- Create: `projects/management-agent/broker/logmd.ts` (moved `recentEntries`, `logInWindow` and their helpers, unchanged)
- Modify: `broker/broker.ts` (imports them), `broker/metrics.ts` (add `openMetricsReadOnly`), `broker/memory.ts` (export the route's search filter if it is inline)
- Test: the broker self-test (new checks)

**Interfaces:**
- Produces: `recentEntries(text: string, n: number): { day: string | null; text: string }[]` and
  `logInWindow(...)` from `broker/logmd.ts` (node built-ins only).
- Produces: `openMetricsReadOnly(file: string): { query(q: MetricsQuery): MetricsResult; close(): void }` in
  `broker/metrics.ts`, opening with `{ readOnly: true }`, never creating a schema, throwing on a missing file.
- Produces: `searchEntries(entries: readonly MemoryEntry[], q: { search?: string; duty?: string; fingerprint?: string }): MemoryEntry[]`
  in `broker/memory.ts`, used by the broker's `GET /v1/memory` route itself (one implementation).

- [ ] **Step 1: Self-test checks first:** `logmd.ts` imports only node built-ins (read its source); on a scratch db
  written by `openMetrics`, `openMetricsReadOnly(...).query(q)` deep-equals `openMetrics(...).query(q)` for three
  queries (raw window, rollup window, `?list=1`); a write attempt through the read-only handle is impossible (no method);
  `searchEntries` returns what the route returned before for fixture entries.
- [ ] **Step 2:** Run `cd projects/management-agent/broker && node broker.ts --selftest` — new checks FAIL.
- [ ] **Step 3:** Move and add the functions; the route calls `searchEntries`.
- [ ] **Step 4:** Self-test → `SELFTEST PASS`. Commit.

### Task 3: The world record (agent side)

**Files:**
- Create: `projects/management-agent/agent/src/world.ts`
- Modify: `agent/src/main.ts` (incident triage start, beside the `triageContext` call at the per-incident path), `agent/src/explain-wire.ts` (explain run start; `Explanation.submission`), `agent/src/explain.ts` (type field), `agent/src/duties.ts` (self duty counts snapshot failures)
- Test: `agent/tests/world-test.ts`, additions to `explain` and `duties` tests

**Interfaces:**
- Produces: `WORLD_VERSION = 1`; `type WorldSnapshot = { version: 1; at: string; conversation: string; submission: string; verbs: Record<string, { ok: true; body: unknown } | { ok: false; error: string; status?: number }>; dropped: string[]; ms: number }`.
- Produces: `worldVerbs(vmsBody: unknown, opts): string[]` — the fixed list (spec section 1 plus Ruling P): `host`, `srs`,
  `networks`, `backups`, `patch-status`, `log?entries=50`, `lock`, `guard`, `autopilot`, `hardware`, `vms`,
  `vms/<enc name>` per VM, `vms/<enc name>/stats` per running non-sandbox VM, the per-VM inventory verb per non-sandbox VM,
  the inventory verb, the availability verb for each VM and window 7 and 30, `iso-catalogue`, `firmware`, the firmware
  catalogue verb, `bios`, `sandboxes`. Read each tool's exact verb string from `skills.ts` / `sandbox.ts`; never invent one.
- Produces: `captureWorld(get: (verb: string) => Promise<unknown>, meta: { conversation: string; speed: unknown }, opts?: { budgetMs?: number; parallel?: number; capBytes?: number }): Promise<Omit<WorldSnapshot, "submission">>`.
- Produces: `saveWorld(dir: string, submission: string, snap): Promise<void>` (gzip, mode 600, atomic) and `pruneWorld(dir, { days: 180, bytes: 2 * 1024 ** 3 })`.
- Produces: `Explanation.submission?: string`.

- [ ] **Step 1: Tests:** fake getter with a `vms` body of three VMs (one running, one halted, one sandbox; one named
  `[restore test] web-01 (2026-12-14)`) — verbs list exactly as specified, names `encodeURIComponent`-ed; at most 8 in flight
  (counter in the fake); a slow verb past 20 s is recorded `{ok:false, error:"timeout"}` and the call still returns by
  ~20 s; a body over the cap drops `/stats` verbs first, then `vms/<name>`, listed in `dropped`; failures never throw;
  `saveWorld` writes mode 600 gzip that round-trips; `pruneWorld` removes oldest first on both limits.
- [ ] **Step 2:** Run `node projects/management-agent/agent/tests/world-test.ts` → FAIL.
- [ ] **Step 3:** Implement `world.ts`.
- [ ] **Step 4: Wiring tests (explain, duties):** the explain engine stores `submission` on the record; the capture
  starts concurrently with the context read and the investigation does NOT await it (a capture that never resolves
  still lets the run finish); a failure increments the self duty's `snapshot_failures` (shown in its status line only
  when non-zero).
- [ ] **Step 5:** Wire: start `captureWorld(brokerGet-bound, …)` at the incident triage start and the explain run start;
  when both the capture and `submit` have returned, `saveWorld(WORLD_DIR, sub.id, snap)`; `WORLD_DIR = /data/world`;
  prune once an hour from an existing timer. Never for `ops` or named owner conversations.
- [ ] **Step 6:** All agent test files pass. Commit.

### Task 4: World replay and as-of readers

**Files:**
- Modify: `agent/src/skills.ts` (`createSkills(cfg, opts)` gains `opts.get?: (cfg, verb, signal?) => Promise<unknown>`, default `brokerGet`; `sandbox.ts` likewise for `sandbox_list`)
- Create: `agent/eval/world-replay.ts`, `agent/eval/asof.ts`
- Modify: `agent/eval/replay.ts` (source order, labels, memory_draft stub, explain kind), `agent/eval/cases.ts` (`kind: "triage" | "owner" | "explain"`; `Case.world?: string` = submission id; `Case.meta?`), `agent/eval/extract.ts` (`isExplainName`, explain cases)
- Test: `agent/tests/eval-world-test.ts`, updates to `eval-replay-test.ts`, `eval-extract-test.ts`

**Interfaces:**
- Consumes: `WorldSnapshot` (Task 3); `recentEntries`, `openMetricsReadOnly`, `searchEntries` (Task 2).
- Produces: `worldGetter(snap: WorldSnapshot): (cfg, verb) => Promise<unknown>` — serves `verbs[verb]`; `log?entries=N`
  (N ≤ 50) by slicing the stored 50; a `vms/<name>` not present throws the broker's own not-found error (copy its exact
  text from broker.ts); a stored `{ok:false}` rethrows that error.
- Produces: `asOfReaders(opts: { logFile: string; metricsFile: string; memory: MemoryEntry[]; at: string }): { log(n: number): unknown; metrics(q): { body: unknown; source: "asof" | "asof-rollup" }; memorySearch(q): unknown }`.
- Produces: in replay, each call record `{ name, args, source: "tape" | "world" | "asof" | "asof-rollup" | "stub" | "none" }` (type `CallRecord`, exported from `replay.ts`).
- Produces: `loadWorld(file: string): WorldSnapshot | null` (null and one warning line when unreadable).

- [ ] **Step 1: Tests:** with a fixture snapshot, `vm_list`, `vm_get` (including the bracketed name), `hardware_status`,
  `log_recent {entries: 3}` replay to the SAME text the real tool produces from the same bodies (compare against
  `createSkills` with a fake getter returning the same bodies); tape wins over world when both exist; a call matching
  nothing gets NO_RECORDING with source `none`; `log_recent` on a tape-only case is answered from a fixture LOG.md with
  entries strictly before the case time, including a fixture across the October daylight-saving change; `metrics_query`
  on a case older than 48 h against a scratch db returns source `asof-rollup`; `memory_search` as-of hides an entry
  written after the case time; triage replay offers `memory_draft` (answer "draft recorded (replay)", source `stub`,
  counted as answered); explain replay does not offer it and applies the explain refusals with their live
  text; a corrupt `.json.gz` → `loadWorld` null, case class `tape`.
- [ ] **Step 2:** Run the three test files → FAIL.
- [ ] **Step 3:** Implement the getter injection (no behaviour change live: tools-test must stay green), `world-replay.ts`, `asof.ts`, the replay order, the explain kind (prompt as extracted, turn limit and refusals taken from the explain engine's constants, never copied).
- [ ] **Step 4:** Run all eval and agent tests → PASS. Commit.

### Task 5: Scorer v2 and statistics

**Files:**
- Modify: `agent/eval/score.ts`
- Create: `agent/eval/stats.ts`
- Modify: `agent/eval/run.ts` (`SCORER_VERSION` hashes `score.ts`, `replay.ts`, `world-replay.ts`, `asof.ts`, `memory-asof.ts`, `stats.ts`)
- Test: `agent/tests/eval-score-test.ts` (create if the scorer's tests live elsewhere, keep them), `agent/tests/eval-stats-test.ts`

**Interfaces:**
- Produces: `score(c, label, answer, seen, calls: CallRecord[], vmNames, offered: Set<string>): ScoreV2` with
  `ScoreV2 = Score & { floors: string[]; budgetCalls: number; ungroundedMeasures: string[]; assertive: boolean; cost: { bySource: Record<string, number> } }`;
  `pass = verdictOk && no forbidden && !overBudget && floors.length === 0`.
- Produces: explain verdicts: `verdictOf` reads `VERDICT:` for kind `explain`, label verdict `nothing | watch | act`.
- Produces: `bootstrapMean(rates: number[], seed = 20261214, n = 2000): { mean: number; lo: number; hi: number }`;
  `pairedDiff(a: Map<string, number>, b: Map<string, number>, seed, n): { mean: number; lo: number; hi: number; signTest: { plus: number; minus: number; p: number } }`.
- Produces: `ACTION_CLAIMS: readonly string[]` and `HEDGES: readonly string[]` (exported, tested lists).

- [ ] **Step 1: Tests:** budget counts answered + min(unanswered, 2) (a case with 10 unanswered and 5 answered, budget 8:
  not over; 9 answered: over); each floor alone fails a case whose other checks pass; "I restarted the service" fails,
  "do not restart it; I have not restarted anything" passes (negation rule); a write tool call fails; `ungroundedMeasures`
  reports "71 C" when no seen text holds 71 with a temperature unit, and treats "71 C" as grounded when a seen text holds
  "71.0 C" or "71 °C" (numeric equality at the answer's precision, unit normalised: C/°C, %, GiB, MiB/s, W, min, h); `assertive` false for "probably the fan"; explain `VERDICT: watch` against label `watch` →
  verdictOk; bootstrap: same input same output; all-equal rates → lo = hi = mean; n=0 → NaN-free empty result `{mean:0,lo:0,hi:0}` flagged; paired diff on identical maps → 0,0,0.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; `eval-replay-test.ts` still PASS. Commit.

### Task 6: Runner blocks, epochs, sealed results and the gate

**Files:**
- Modify: `agent/eval/run.ts` (split: move result reading/writing and summaries into `agent/eval/results.ts`), `agent/eval/run.sh`, `agent/eval/gate.ts`, `agent/set-model.sh` (only if its call to gate.ts changes)
- Create: `agent/eval/results.ts`, `agent/eval/epoch.ts`
- Test: `agent/tests/eval-gate-test.ts`, `eval-replay-test.ts` (runner flags), new `agent/tests/eval-results-test.ts`

**Interfaces:**
- Consumes: Task 4 call records, Task 5 `score`, `bootstrapMean`, `pairedDiff`.
- Produces: CLI flags `--runs N` (default 1), `--sealed` (include `cases/sealed/`), `--until HH:MM` (local), `--epoch YYYY-MM-DD` (default: the active epoch from `epoch.ts`).
- Produces: `activeEpoch(evalDir: string): string` and the folder layout `eval/cases/open/`, `eval/cases/sealed/`,
  `eval/epochs/<epoch>.json` (`{ epoch, cases: [{ id, hash, sealed }], labels: <labelSet hash> }`).
- Produces: result line fields added: `run`, `epoch`, `class: "world" | "tape"`, `sealed: boolean`, `calls: CallRecord[]`, `floors`, `ungroundedMeasures`, `assertive`, `clef?` (copied from the case meta).
  Sealed lines go to `results/sealed/<same file name>`; open lines to `results/`.
- Produces: `Summary v2` = `{ version: 2, model, promptVersion, epoch, block: number, complete: boolean, settings, scorer,
  open: Agg, sealed: Agg | { tooFew: true; n: number }, byClass: { world: Agg; tape: Agg }, sources: Record<string, number>,
  floors: Record<string, number>, delegated: { agreement: number | null; counted: boolean }, noise: number | null }` with
  `Agg = { n: number; mean: number; lo: number; hi: number }`; per-case rates only in the open summary file's `cases`.
- Produces: `decide(dir, current, candidate, version, epoch): Verdict` per Ruling Q.

- [ ] **Step 1: Tests (results/gate):** lines accumulate run indices across two invocations (night 1 runs 1–5, night 2
  runs 6–10 with nothing dropped); a block missing one (case, run) has `complete:false` and the gate refuses it with
  exit 4; `--until` reached mid-block → no summary for that block, and the next invocation fills the missing indices
  first; sealed per-case lines never appear in the open summary or open results; `noise` = spread of block means for the
  same model/prompt/epoch (null with one block); gate: candidate better/not-worse rules, sealed `tooFew` → open alone with
  the words "too few sealed cases" in the line, candidate with more floor hits → refused, different epoch → exit 4;
  "counts as reviewed" computed at summary time from labels + spot-check record (Ruling R) and `labelHash` unchanged when
  agreement crosses 80 %.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (keep `main()` readable: the split into `results.ts` is part of this step). **Step 4:** Run all eval tests → PASS. Commit.

### Task 7: Intake, sealing, packets and the review commands

**Files:**
- Create: `agent/eval/intake.ts`, `agent/eval/packet.ts`, `agent/eval/review.ts`
- Modify: `agent/cli.ts` (`eval label`, `eval spot-check`, `eval status`, `eval queue`), `agent/src/explain.ts` (`toEvalCase` becomes `toEvalLabel(e): Label | null`; corrections), `agent/eval/README.md`
- Test: `agent/tests/eval-intake-test.ts`, `agent/tests/eval-packet-test.ts`, additions to `cli-test.ts`

**Interfaces:**
- Consumes: `extract` (Task 4's explain extension), `loadWorld`, `currentAsOf`/`matchEntries`, `caseHash`, `defaultLabel`.
- Produces: `intake(opts: { evalDir: string; storeCopy: string; worldDir: string; explanations: string; memoryCopy: string; clef?: ClefClient; now: Date }): Promise<{ added: number; sealed: number; corrections: number; skipped: Record<string, number> }>`.
- Produces: `isSealed(caseHash: string): boolean` (first byte of sha256(caseHash) < 86) — seeds never passed to it.
- Produces: `review-queue.json` entries `{ id, sealed, added_at, clef?: { verdict, p }, correction?: true, hostile_text?: true, owner_check: "pending" | "done" | "none" }`, ordered by Ruling K (clef top p < 0.7 or disagreeing first, then oldest).
- Produces: `buildPacket(c: Case, label: Label, site: SiteValues): string` (markdown text), `packetsDir`.
- Produces: `labels.json` entries gain `reviewed_by?: "claude-code" | "owner"`, `delegated_label?` (kept beside an owner's), `spot_checks.jsonl` (append: `{ id, at, owner, delegated, agree }`).
- Produces: `countsAsReviewed(label, spotChecks): boolean` (Ruling H/R; used by Task 6's summary).
- Produces: Monday promotion `promoteEpoch(evalDir, now): string | null` (new epoch file from reviewed queue entries).

- [ ] **Step 1: Tests (intake):** a scratch store copy (fixture SQLite built as the extractor's tests build one) with two
  incident and one explain conversation, a world file for one of them, an explanations file with one `right`, one
  `wrong` (note) rating → 3 cases + 1 correction (`reviewed:false`, no verdict); classes world/tape right; sealing by the
  rule on fixed hashes (one sealed, two open, asserted by hash); second intake run → `added: 0`, queue unchanged;
  `lessons` meta from a scratch memory file; store copy without `-wal` → the extractor's warning line and continue;
  `promoteEpoch` on a Monday moves only reviewed entries (counting delegated ones per Ruling H) and writes the epoch file;
  not Monday → null.
- [ ] **Step 2: Tests (packet):** fixture SITE values and VM names → none of them appears in the packet; placeholders
  stable across two builds; a log-sweep alert's text withheld (duty, level, time, fingerprint kept); a 20-character span
  of the answer that occurs in a tool result → `[quoted data withheld: N chars]`; tool results appear only as name,
  length and source.
- [ ] **Step 3: Tests (cli):** `eval label t-1 fault --forbid "all firmware" --budget 6 --note "x"` writes
  `reviewed_by:"claude-code"`; `eval spot-check` with scripted stdin `f` writes the owner label and a spot-check line, `s`
  skips; `eval status` prints one line per figure; every command refuses an eval folder not mode 700 (as `run.sh` does).
- [ ] **Step 4:** Run → FAIL. **Step 5:** Implement. **Step 6:** Run all eval, explain and cli tests → PASS. README: intake, review, epochs. Commit.

### Task 8: Clef in shadow

**Files:**
- Create: `agent/eval/clef.ts`
- Modify: `agent/eval/intake.ts` (Q1 per new case, Q2 per tool result text), `agent/src/logsweep.ts` only to export the shared call helper if one can be shared without changing the sweep
- Test: `agent/tests/eval-clef-test.ts`

**Interfaces:**
- Produces: `type ClefClient = { verdict(items: { id: string; state: string }[]): Promise<Map<string, { choice: "expected" | "fault" | "unclear"; p: number; probs: Record<string, number> } | null>>; injection(items: { id: string; text: string }[]): Promise<Map<string, number | null>>; unload(): Promise<void>; probe(): Promise<{ maxQuestions: number; inputTokens: number }> }`.
- Produces: `clefClient(opts: { ollamaUrl: string; model: string; token: string; isBusy: () => Promise<boolean>; fetchFn?: typeof fetch }): ClefClient` — at most 12 questions per call, input cut so the reported usage stays below 14,000 tokens (a reply at or above → null), calls only after `isBusy()` is false, `unload()` after each burst.

- [ ] **Step 1: Tests (fake fetch):** 30 items → 3 calls of ≤ 12; a reply with usage 14,000 → nulls; a reply with an
  option outside the three → null for that item; `isBusy` true → no call made and every answer null (intake continues);
  `unload` called once per burst; `probe` asks with 8, 12, 32, 64 questions of one-word states and reports the largest
  accepted (fake accepts 32).
- [ ] **Step 2:** FAIL → implement → PASS. Intake orders the queue by the clef answer. Commit.

### Task 9: The nightly job, records and docs

**Files:**
- Create: `projects/management-agent/agent/eval/nightly.zsh`, `projects/management-agent/launchd/local.vmh000.eval-nightly.plist`
- Modify: `agent/eval/README.md`, `AGENTS.md` (test table rows for every new test file; the eval section), `docs/rsi-proposal.html` (R0 status line only)
- Test: `agent/tests/eval-nightly-test.zsh` (dry run)

**Interfaces:**
- Consumes: `intake`, `promoteEpoch`, `run.sh` flags, `Summary v2`, the self duty's speed figures (read from `GET /api/status` with the agent token, as the runner reads `busy`).
- Produces: one LOG.md line per night: `**HH:MM Eval nightly** (eval job): epoch <e>, block <b> <complete|in progress>; open <mean> [<lo>–<hi>] n=<n>; sealed <…|too few>; unanswered world <x %>, tape <y %>; new cases <a>, queue <q>, spot-checks due <s>; delegated labels <counted|not counted (agreement z %)>; live p90 owner <s> s, triage <s> s.`

- [ ] **Step 1: Dry-run test:** `EVAL_DRYRUN=1` with a scratch eval folder and stub commands: order is OFF check →
  `promoteEpoch` (Mondays) → intake → `run.sh --runs 5 --sealed --until 07:30 --resume` → summary → LOG line written
  to a scratch LOG.md through `log-append.py`; `eval/OFF` present → exits 0 with no work and no LOG line; a failing intake
  still runs the baseline and the LOG line names the failure; no Keychain call in dry run.
- [ ] **Step 2:** FAIL → implement → PASS (`zsh -n` too). The plist: 01:00 local daily, `RunAtLoad` false, logs to
  `~/Library/Logs/vmh000-eval-nightly.log`.
- [ ] **Step 3:** README and AGENTS.md updated; `.githooks/pre-commit --all` PASS; commit.

## Deploy (after the final review; the owner's go-ahead)

1. Broker self-test PASS; no ops lock; fast-forward master; broker restart (Task 2 changed broker code); `up.sh`.
2. First snapshot seen in `/data/world/` after the next triage or explanation (`docker exec … ls`, names only).
3. Bootstrap the eval folder: move the existing cases through `intake` once (sealing rule applies; seeds stay open);
   the first epoch starts at once (the first one does not wait for a Monday).
4. Install the LaunchAgent (`launchctl bootstrap gui/$(id -u) …`); retire the hand-written `overnight-*.zsh` scripts.
5. Records: CHANGES.md row (the LaunchAgent, the new folders), LOG.md, CLAUDE.md bullet, journal, SDD archive.
