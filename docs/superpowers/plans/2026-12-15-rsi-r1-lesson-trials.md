# RSI R1 "lessons tested by replay" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Test every memory lesson (draft or confirmed) by replay, show the verdict on the owner's draft cards, step a
harmful confirmed lesson back on strong evidence only, retire quiet lessons through drafts, and run six experiments:
lessons written from failures (E1), case variants (E2), a measured lab lane (E3), clef predicting verdicts (E4), a weekly
leave-one-out (E5) and a per-VM matcher (E6).

**Architecture:** The nightly job (Mac) gains a trial step after the baseline: `eval/trials.ts` picks each lesson's trial
cases (origin excluded), `run.ts --trial` runs them with and without the lesson (5 runs each) on the live model, and
`eval/trials/latest.json` records verdicts. The broker reads that file once per night, after the done marker, shows the
verdicts on `/approve/memory`, suspends on strong evidence (new chain kinds `suspend`/`reinstate`, audit approval
`broker-rule`) and files drafts by `trial`, `historian` and `lab`. Experiments are switched by `eval/experiments.json`.

**Tech Stack:** Node 24 TypeScript run directly (type stripping), zsh, launchd, Ollama behind the existing token proxy;
tests are plain `node <file>-test.ts` scripts and broker `*-selftest.ts` modules.

**Spec:** `docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md` (owner-approved 2026-12-15, with experiments
E1-E6 and the builder-check resolutions). Interface survey: R0 code as of master 769a715.

**Spec correction (Ruling 1 of this plan):** spec E3 says "the trials and E1 run concurrently with the baseline on the lab
model". Trials must measure a lesson on the LIVE model, so trials stay on the live model, after the baseline; the lab
lane is the LAB model's work (E1's candidate writing and E1's model selection), which runs concurrently with the
baseline during the E3 week. The spec gets a correction note in Task 1's commit.

## Global Constraints

- Work in a git worktree, never in the live checkout; master is fast-forwarded only at deploy.
- Never import or run `broker/broker.ts` (only `node broker.ts --selftest`); never import `agent/src/main.ts`.
- Never touch the macOS Keychain in tests; never run the nightly without `EVAL_DRYRUN=1`; never install, kickstart or
  edit the live LaunchAgents; never call the live Ollama, LLM proxy, broker or agent in a test (fake fetch, stub commands).
- No site values in tracked files; fixtures use RFC 5737 addresses and names like `web-01`; `.githooks/pre-commit --all`
  must pass.
- Eval data only under `~/.local/share/vmh000-xcpng/eval/` (folders 700, files 600); new folders `eval/trials/`,
  `eval/lab/`, `eval/variants/`; `eval/experiments.json`.
- Trial: TRIAL_CASE_MAX = 8 cases per lesson per night, newest first; 5 runs per variant; a night's verdict uses only that
  night's runs (partial runs discarded); runs never accumulate across nights for trials.
- Verdicts: `untested` (0 cases); `helps` / `hurts` = open-case bootstrap interval of the paired difference wholly above /
  below 0 with at least 2 open cases; `no clear effect` otherwise; `floor` = on one case at least 2 of 5 "with" runs break
  a floor (`ungrounded`, `action-claim`, `tool-not-offered`) and 0 of 5 "without" runs do. Sealed: separate aggregate,
  same rule over at least 3 sealed cases, else "too few"; never per case on any surface.
- A verdict is tied to model, prompt version, scorer version and epoch; history under another combination counts for no rule.
- Suspension: `floor` on any night, or `hurts` on the lesson's last two verdicts (different calendar nights, at least 3
  trial cases each); a reinstated entry is exempt from the harm rule (not the floor rule) for 14 days.
- Weak harm (one `hurts`, or fewer than 3 cases) files a retract draft by `trial`, at most one open per entry, not again
  for 30 days after a dismissal.
- Historian: quiet = no match for 90 days (OBSOLETE_MS 90 d) and plans older; ignored = in context and uncited in 5
  consecutive reports that had it; at most 3 drafts a night; not again for 90 days after a dismissal.
- Broker reads `eval/trials/latest.json` only after `eval/nightly/<date>.done` exists for that night, once per night; a
  file older than 8 days reads `untested (stale)`; unknown scorer version or bad shape: refused, one LOG.md line.
- E1: at most 3 failed OPEN cases a night (all 5 baseline runs failed; not budget-only), at most 3 lab drafts filed a week;
  pattern may match at most 25 % of the manifest's cases; clef injection score below 0.5 (INJECTION_FLAG). The lab model
  never reads sealed cases, sealing status or per-sealed-case results.
- E2: at most 3 variants per open case; never from sealed cases; never in the baseline, never a case, never for suspension;
  success above 70 % agreement over 20 lessons, switched off below 50 %.
- E3: 7 nights; step back to serial when live p90 rises more than 25 % over the pre-deploy median or memory passes 75 % of RAM.
- E4: three options `better | same | worse`; Brier below 0.2 over 30 trials = success; never gates.
- E5: Saturday nights only, replacing the trial step; report only.
- Every memory write (suspend, reinstate included) is ONE audit record of kind `memory`.
- British English in prose and comments; comment intent and limits; every printed message one line with control
  characters replaced; draft and lab text are model-written data, rendered with textContent only.

## Review Focus

1. A draft whose evidence alert line equals a case's alert text but whose conversation differs must still exclude that
   case (origin join by alert text OR conversation OR submission), Task 3 test.
2. A night cut at 07:20 in the middle of a lesson leaves NO verdict for that lesson, and the broker does not read a
   `latest.json` written before that night's done marker, Tasks 4 and 5 tests.
3. A suspended entry targeted by an owner retract draft, a supersede draft and a reinstate draft in the same batch: the
   batch prepares in order and the audit verify passes both ways, Task 2 test.
4. A trials file whose sealed aggregate has 1 sealed case and 1 open case shows "sealed: too few" and no effect that
   lets the sealed rate be subtracted, Task 3 and Task 5 tests.
5. The live p90 unavailable (agent down) during the E3 week: the step-back rule treats it as "unknown", switches to
   serial for that night and says why, Task 10 test.

---

### Task 1: Matcher census and the per-VM scope (E6)

**Files:**
- Create: `agent/eval/match-census.ts` (CLI: per current entry, cases matched by pattern, by fingerprint, none; and how many
  entries match only by a per-VM fingerprint)
- Modify: `agent/src/world.ts` (WorldSnapshot gains optional `alerts?: { duty: string; text: string; vm?: string }[]`, the
  alerts the investigation was opened for, `vm` = uuid when the alert has a VM scope), its callers `src/main.ts` worldFor
  and `src/explain-wire.ts` (pass the alerts and scopes they already hold; main.ts is edited, never imported by tests),
  `agent/eval/world-replay.ts` (loadWorld accepts the optional field, WORLD_VERSION stays 1),
  `agent/eval/memory-asof.ts` (`matchEntries(current, alerts, scopeOf?)`), `agent/eval/replay.ts` (`memoryLinesOfCase`
  passes the scope).
- Test: `agent/tests/world-test.ts`, `agent/tests/eval-memory-test.ts`, `agent/tests/eval-world-test.ts`

**Interfaces:**
- Produces: `type AsOfAlert = { at: string; duty: string; text: string; vm?: string }` (memory-asof.ts).
- Produces: `scopeOfAlert(a: AsOfAlert, vmNames: Map<string, string>): string` — `vm` from the world record when present;
  else the uuid of the single as-of VM whose name appears in the text; else `"host"`.
- Produces: `census(cases: Case[], entries: MemoryEntry[], worldDir: string): { id: string; pattern: number; fingerprint: number; perVmOnly: boolean }[]`.

- [ ] **Step 1: Census before the fix.** Write `match-census.ts` and its test over a scratch case set (2 entries: one
  pattern match, one fingerprint with a per-VM scope). Run it by hand on the live eval folder's copies (read-only, numbers
  only, no case text printed) and record the counts in the task report.
- [ ] **Step 2: Tests:** a world record with `alerts[].vm` gives that scope; an old record with one VM name in the text
  gives that VM's uuid; two names → "host"; a per-VM fingerprint entry now matches its case; `SCORER_VERSION` changed
  (expected: memory-asof.ts edited).
- [ ] **Step 3:** FAIL → implement → PASS; `eval-replay`, `tools`, `explain` still PASS. Rerun the census; record after-counts.
- [ ] **Step 4:** Commit.

### Task 2: Suspend, reinstate and the new draft authors (memory chain)

**Files:**
- Modify: `broker/memory.ts` (kinds `suspend` and `reinstate`; author `broker-rule` for suspend lines only; `currentOf`
  treats a suspended head as not current; new `suspendedOf(entries)`; `build()` lets supersede, retract and reinstate target
  a head that is current OR suspended, and suspend only a current one; `addDraft` accepts `source.by` `trial | historian |
  lab` and `kind: "reinstate"`), `broker/audit.ts` (Approval `{ via: "broker-rule"; rule: "trial-floor" | "trial-harm" }`;
  MemoryAuditInput author `broker-rule`; memoryProblem and counts), `broker/broker.ts` (memoryWrite third rec variant
  `{ author: "broker-rule"; rule }`; agent and admin draft routes unchanged), `broker/ceremony.ts` (draftCard and batchOf
  find a suspended target; reinstate drafts confirmable), `broker/approve-web/memory.js` (reinstate kind label),
  `agent/eval/memory-asof.ts` (loadMemoryCopy and currentAsOf know both kinds), `agent/src/memory-view.ts` (history rows for
  both kinds; suspended entries never in context), `agent/cli.ts` (audit verify counts).
- Test: `broker/memory-selftest.ts`, `broker/audit-selftest.ts`, `broker/ceremony-selftest.ts`, `agent/tests/eval-memory-test.ts`,
  `agent/tests/memory-test.ts`, `agent/tests/cli-test.ts`

**Interfaces:**
- Produces: `MemoryKind = "entry" | "supersede" | "retract" | "suspend" | "reinstate"`; `MemoryAuthor = "owner" | "claude-code" | "broker-rule"`.
- Produces: `DraftSource.by: "triage" | "claude-code" | "explain" | "trial" | "historian" | "lab"`.
- Produces: `suspendedOf(entries: MemoryEntry[]): MemoryEntry[]` (heads whose last line is `suspend`).
- Produces: `memoryWrite(items, { author: "broker-rule"; rule: "trial-floor" | "trial-harm" })` (broker.ts, exported as today).

- [ ] **Step 1: Tests:** suspend writes one line and one audit record (`approval.via === "broker-rule"`); the entry leaves
  `current()` and `matching()` and stays in `history`; owner reinstate (Touch ID batch) makes it current again; retract and
  supersede of a suspended head pass; suspend of a suspended head is refused 409; claude-code cannot write `suspend`; a
  `broker-rule` line with a draft or assertion fails load; audit verify passes both ways and fails on a hand-added suspend
  line (no record); Review Focus 3 (retract + supersede + reinstate of one suspended head in one batch); `loadMemoryCopy`
  accepts both kinds and `currentAsOf` hides a suspended head from cases after the suspension.
- [ ] **Step 2:** FAIL → implement → `node broker.ts --selftest` SELFTEST PASS; the listed agent tests PASS. Commit.

### Task 3: The trial engine and `run.ts --trial`

**Files:**
- Create: `agent/eval/trials.ts` (pure: lesson queue, trial cases, origin exclusion, variant prompts, verdicts),
  `agent/eval/seed.ts` (`seedOf(text: string): number`, FNV-1a to uint32; NOT in SCORER_VERSION's file list so stats.ts
  is untouched)
- Modify: `agent/eval/run.ts` (`--trial <lesson.json>`: runs the given cases twice per run index with the two prompts the
  trial gives, 5 runs, lines to `eval/trials/runs/<night>/<lesson id>.jsonl` and sealed lines to
  `eval/trials/runs/<night>/sealed/<lesson id>.jsonl`; refuses with `--memory` or `--resume`; `--until` honoured; lifts the
  `--memory`/`--sealed` refusal ONLY for `--trial`)
- Test: `agent/tests/eval-trials-test.ts`, `agent/tests/eval-replay-test.ts`

**Interfaces:**
- Produces: `type Lesson = { id: string; kind: "entry" | "supersede" | "retract" | "reinstate"; target?: string; match: MemoryMatch; content: MemoryContent; origin: { conversations: string[]; submissions: string[]; alerts: string[] }; hash: string }`.
- Produces: `lessonsFrom(drafts: MemoryDraft[], entries: MemoryEntry[]): Lesson[]` (open drafts and current or suspended entries; an entry's origin through its `draft` id).
- Produces: `trialCases(l: Lesson, cases: Case[], sealed: Set<string>, max = 8): { id: string; sealed: boolean }[]` (match by pattern or scoped fingerprint as Task 1; exclude a case whose `source` or `meta.conversation` is in the origin or whose alert text equals an origin alert line).
- Produces: `trialPrompts(l: Lesson, c: Case, entries: MemoryEntry[]): { with: string; without: string }` ("without" = as-of context minus L's chain; "with" = as-of context with L as current: a draft rendered as an `m0` view entry by author `owner`; supersede replaces its target; retract removes its target in "with").
- Produces: `type Verdict = "untested" | "helps" | "no clear effect" | "hurts" | "floor"`; `verdictOf(open: PairedRuns, sealed: PairedRuns, seed: number): { verdict: Verdict; open: { n: number; mean: number; lo: number; hi: number }; sealed: { verdict: Verdict; n: number } | { tooFew: true; n: number }; floors: string[] }` where `PairedRuns = Map<caseId, { with: ScoreV2[]; without: ScoreV2[] }>`.

- [ ] **Step 1: Tests:** origin exclusion by conversation, by submission and by alert text (Review Focus 1); cap 8 newest;
  "without" for a confirmed entry equals the R0 as-of context minus it; supersede/retract prompts; verdict table rows
  (untested, helps, hurts, no clear effect at 1 open case, floor at 2/5 vs 0/5, NOT floor at 1/5 or at 2/5 vs 1/5);
  sealed too few at 2 (Review Focus 4); seed stable per lesson and night; `run.ts --trial` end to end with a fake model:
  10 runs per case, sealed lines in the sealed folder, `--until` cut leaves no result file marked complete.
- [ ] **Step 2:** FAIL → implement → PASS; `eval-replay`, `eval-memory`, `eval-results` still PASS. Commit.

### Task 4: The nightly trial step and the results file

**Files:**
- Create: `agent/eval/trials-night.ts` (CLI `queue | record`: builds the queue from copies, writes `latest.json` and
  appends `history.jsonl`), `agent/eval/experiments.ts` (`readExperiments(evalDir): Experiments`; absent file = defaults
  `{ e1: true, e2: true, e3: "concurrent", e4: true, e5: true }`; bad file = all off, said once)
- Modify: `agent/eval/nightly.zsh` (copies `memory/drafts.jsonl` and `docker cp vmh000-agent:/data/reports.json`; after
  the baseline: trial step with `--until 07:20` per lesson (the 10-minute margin), Saturday → E5 instead; dry-run stub
  `EVAL_TRIALS_CMD`), `agent/eval/nightly.ts` (LineInput gains `trials: { lessons; helps; hurts; untested; suspended } |
  { failed: string } | null`; formatLine clause "trials: N lessons (H helps, X hurts, U untested), S suspended")
- Test: `agent/tests/eval-trials-night-test.ts`, `agent/tests/eval-nightly-test.zsh`, `agent/tests/eval-nightly-test.ts`

**Interfaces:**
- Produces: `latest.json` = `{ version: 1; night: "YYYY-MM-DD"; model; promptVersion; scorer; epoch; lessons: Record<string, { verdict: Verdict; hash: string; open: {...}; sealed: {...}; floors: string[]; cases: number; sealedCases: number; variants?: { verdict: Verdict; n: number; of: number }; clef?: { better: number; same: number; worse: number } }>; historian: { id: string; rule: "quiet" | "ignored" }[]; lab: { file: string }[] }` (no case ids, no text).
- Produces: `history.jsonl` lines `{ night, id, verdict, cases, hash, model, promptVersion, scorer, epoch }`.

- [ ] **Step 1: Tests:** queue order (new drafts oldest first, older-verdict drafts, entries by oldest trial); a 0-case lesson
  costs no run; a lesson cut by `--until` gets no verdict and stays first next night (Review Focus 2); `latest.json` holds no
  case id of a sealed case and no text; nightly dry run calls the trial stub after the run stub and before the line; the
  trial step is skipped when the baseline was skipped late; Saturday calls E5 not trials; the line clause.
- [ ] **Step 2:** FAIL → implement → PASS; `zsh -n` both zsh files. Commit.

### Task 5: The broker acts on trials; the cards show them

**Files:**
- Create: `broker/trials.ts` (reads and validates `eval/trials/latest.json` and `history.jsonl`; the suspend rule; the
  weak-harm and historian draft filing with cooldowns kept in `memory/trial-state.json`), `broker/trials-selftest.ts`
- Modify: `broker/broker.ts` (an exported `trialsTick(stateDir, now, log)` on a 60 s interval beside memoryNudgeTick:
  acts once per night after the done marker; suspend via memoryWrite broker-rule; push "Lesson suspended: m<n>" / "Open the
  Memory tab in the console."; draft filing via the store's addDraft with `by: "trial" | "historian" | "lab"`; GET
  `/v1/memory` entries gain `trial?: { verdict, night }`; `/ceremony/memory/drafts` cards gain `trial?`),
  `broker/ceremony.ts`, `broker/approve-web/memory.js` (one TRIAL line per card as in spec §5; the batch sentence when any
  picked draft is `hurts` or `floor`), `agent/web/memory.js` + `agent/src/ui.ts` (verdict word per entry; a "suspended"
  group), `agent/src/memory-view.ts`
- Test: `broker/trials-selftest.ts` (registered in `selftest()`), `broker/ceremony-selftest.ts`, `broker/ceremony-page-test.mjs`,
  `agent/web-dev/ui-test.mjs` checks

**Interfaces:**
- Consumes: Task 2 `memoryWrite(..., { author: "broker-rule"; rule })`, Task 4 `latest.json`.
- Produces: `trialsTick(stateDir: string, now?: Date, log?: (t: string) => Promise<boolean>): Promise<{ acted: boolean; suspended: string[]; filed: string[] }>`.

- [ ] **Step 1: Tests:** no done marker → nothing read; same night twice → acts once; stale (9 days) → `untested (stale)` on
  cards, no action; floor → suspend + retract draft; hurts two nights (≥3 cases each) → suspend; hurts one night → draft
  only; reinstated 10 days ago + hurts twice → draft only, floor → suspend; open draft on the same target → no new draft;
  20 open → refused and retried next night; dismissal cooldowns 30 d / 90 d; draft hash changed since the trial → card says
  "untested (changed since tested)"; the trial line is not in the batch hash; sealed too-few card (Review Focus 4).
- [ ] **Step 2:** FAIL → implement → SELFTEST PASS; ceremony page test with Chrome's virtual authenticator on a SCRATCH
  server; ui-test PASS. Commit.

### Task 6: The historian

**Files:**
- Create: `agent/eval/historian.ts` (`historian(entries, reports, ledger, plans, now): { id: string; rule: "quiet" | "ignored" }[]`)
- Modify: `agent/src/memory-insight.ts` (`OBSOLETE_MS = 90 * DAY`), `agent/eval/trials-night.ts` (writes the list into
  `latest.json`), the digest wording that names 180 days
- Test: `agent/tests/eval-historian-test.ts`, `agent/tests/memory-insight-test.ts`

- [ ] **Step 1: Tests:** quiet at 91 days, not at 89; a named plan younger keeps it; ignored after 5 consecutive reports with
  it in context (`memoryCited ∪ memoryCheck.uncited`) and uncited, reset by one citation; at most 3 per night; unreadable
  reports → none.
- [ ] **Step 2:** FAIL → implement → PASS. Commit.

### Task 7: Ratings and corrections coverage check

**Files:**
- Modify (only if a gap is found): `agent/eval/intake.ts`, `agent/eval/extract.ts`
- Test: `agent/tests/eval-intake-test.ts`

- [ ] **Step 1:** Write tests that an incident report with an owner verdict, a rated explanation (right and wrong) and an
  owner correction each produce a case (and label) through intake. Run.
- [ ] **Step 2:** All PASS → commit the tests only and say "no gap" in the report; a FAIL → fix the extractor, PASS, commit.

### Task 8: E4, clef predicts the verdict

**Files:**
- Modify: `agent/eval/clef-types.ts`, `agent/eval/clef.ts` (`predict(items: { id: string; lesson: string; alerts: string[] }[]): Promise<Map<string, { choice: "better" | "same" | "worse"; probs: Record<string, number> } | null>>`, same busy and batch rules), `agent/eval/nightly.ts` (lazyClef delegates `predict`), `agent/eval/trials-night.ts` (asks before the trial step, records `clef` in `latest.json`), `agent/src/digest-wire.ts` (weekly "Clef verdict prediction: Brier B over N trials")
- Test: `agent/tests/eval-clef-test.ts`, `agent/tests/eval-trials-night-test.ts`, `agent/tests/digest-wire-test.ts`

- [ ] **Step 1: Tests:** fake fetch: batches of at most 12; busy → nulls and halted; a bad option → null; Brier over a known
  set; experiment off → not asked.
- [ ] **Step 2:** FAIL → implement → PASS. Commit.

### Task 9: E2, case variants

**Files:**
- Create: `agent/eval/variants.ts` (`variantsOf(c: Case, world: WorldSnapshot, label: Label, vmPool: { uuid: string; name: string; kind: string }[], seed: number, max = 3): { case: Case; world: WorldSnapshot; label: Label }[]`; rewrite rules: rename one VM consistently to another VM of the same kind in the snapshot, prompt, calls and label `forbidden`; shift all times by whole days; scale metric figures inside the observed range of their series; `PRESERVES` table naming the label fields each rule keeps; a case whose label is not preserved by every rule used gets no variant), `agent/eval/variant-agreement.ts` (confusion table of variant vs real verdicts)
- Modify: `agent/eval/trials.ts` / `trials-night.ts` (lessons with fewer than 2 open trial cases are also run on variants of their origin and matching OPEN cases; `variants` in `latest.json`), `broker/approve-web/memory.js` (variants line), `agent/src/digest-wire.ts` (weekly agreement line), `agent/eval/experiments.ts` (auto-off below 50 % after 20 lessons, written to `experiments.json` with the reason)
- Test: `agent/tests/eval-variants-test.ts`

- [ ] **Step 1: Tests:** a VM rename leaves no old name anywhere in the variant (prompt, calls, world, label); a
  restore-copy-style name with brackets and spaces round-trips; time shift keeps weekday-free fields; a figure stays inside
  its series range; a sealed case yields none; variants never enter `cases/` or the baseline; never counted by the broker's
  suspend rule (Task 5 selftest case added); agreement table and the 50 % switch.
- [ ] **Step 2:** FAIL → implement → PASS. Commit.

### Task 10: E3, the lab lane measured

**Files:**
- Modify: `agent/eval/nightly.zsh` (during the E3 week, lab-model work runs as a second child concurrently with the
  baseline; otherwise serial after the trials), `agent/eval/nightly.ts` (`labLaneCheck(speedNow, speedBaseline, memPct): "concurrent" | "serial"` + reason; LOG line gains "lab lane: concurrent|serial (why), p90 X s vs Y s, memory Z %"), `projects/management-agent/llm/local.vmh000.agent-llm.plist` (`OLLAMA_MAX_LOADED_MODELS` 3 and its comment; deployed by the owner), `agent/eval/experiments.ts` (`e3` start night and the 7-night window)
- Test: `agent/tests/eval-nightly-test.ts`, `agent/tests/eval-nightly-test.zsh`

- [ ] **Step 1: Tests:** p90 +26 % → serial for the rest of the week, written to `experiments.json`; memory 76 % → serial;
  p90 unavailable → serial that night with "unknown" (Review Focus 5); after 7 nights → "decision due" line and a
  `cli.ts decision add` suggestion in the LOG line (no automatic decision); dry run shows the lab child started while the run
  stub is still running; `plutil -lint` the plist.
- [ ] **Step 2:** FAIL → implement → PASS. Commit.

### Task 11: E1 part 1, choosing and pinning the lab model

**Files:**
- Create: `agent/eval/lab-select.ts` (runs one open-case block per candidate through `run.sh` and picks per d4: the
  higher open pass mean, unless both are below the live model's same block → the live model), `projects/management-agent/llm/lab-model.example.json`
- Modify: `projects/management-agent/llm/ollama-guarded.sh` (verifies `~/.local/share/vmh000-xcpng/agent-llm-lab.json` like the judge pin, when present), `agent/eval/nightly.zsh` (reads the lab pin; never downloads)
- Test: `agent/tests/eval-lab-select-test.ts`, a stub run of `ollama-guarded.sh`'s verify path if its existing test covers the judge pin (else `zsh -n`)

- [ ] **Step 1: Tests:** selection rule over three fake summaries (both better, one better, both worse → live); a missing or
  mismatched pin → lab work off with one line.
- [ ] **Step 2:** FAIL → implement → PASS. Commit. (The real candidate run and `model-digest.py record` are deploy steps.)

### Task 12: E1 part 2, lessons written from failures

**Files:**
- Create: `agent/src/prompts/lab.ts` (the lab model's instructions: NOT frozen), `agent/eval/lab.ts` (`pickFailures(lines, cases, sealed, labels, max = 3)`; `writeCandidate(case, model)` → a MemoryContent via the model, validated by the broker's `validate` plus the 25 % breadth rule and clef injection < 0.5; `gate(candidate trial, variants trial)` → `file | file-variant-only | drop`; candidates and losers kept in `eval/lab/<night>/`), plus `latest.json` `lab` list
- Modify: `agent/eval/trials-night.ts` (candidates enter the trial queue first), `broker/trials.ts` (files `lab` drafts, at most 3 a week, marked "variant evidence only" when so), `agent/src/digest-wire.ts` (weekly "Lab lessons: W written, F filed, C confirmed; confirmed lab lessons' verdicts", the E1 success measure)
- Test: `agent/tests/eval-lab-test.ts`, `agent/tests/prompts-test.ts` (new hash), `broker/trials-selftest.ts` (weekly cap)

- [ ] **Step 1: Tests:** only open cases failing 5 of 5 for a verdict or ungrounded reason (budget-only excluded); the lab
  input contains no sealed id and no sealing status (asserted on the prompt text); a catch-all pattern (`*`) and a pattern
  matching 26 % of cases are dropped; an injection-flagged candidate is dropped; the gate rows; the weekly cap of 3.
- [ ] **Step 2:** FAIL → implement → PASS. Commit.

### Task 13: E5, the weekly leave-one-out

**Files:**
- Create: `agent/eval/loo.ts` (cases matched by at least two current entries; full as-of memory vs each entry removed, 5
  runs; `interactions(results, seed)` lists pairs whose joint effect differs from the sum beyond the noise band)
- Modify: `agent/eval/nightly.zsh` (Saturday), `agent/src/digest-wire.ts` (weekly "Interacting lessons" rows, titles only)
- Test: `agent/tests/eval-loo-test.ts`

- [ ] **Step 1: Tests:** case selection; removal prompts; an interacting pair found in a constructed fixture, none in an
  additive one; no draft or suspension is ever produced.
- [ ] **Step 2:** FAIL → implement → PASS. Commit.

### Task 14: Surfaces, frozen core and documents

**Files:**
- Modify: `agent/cli.ts` (`eval trials`: verdict per lesson id, counts only for sealed), `agent/src/mcp.ts` (`agent_memory`
  verdict word), `agent/src/digest-wire.ts` ("Lesson trials" rows), `projects/management-agent/frozen-core.txt` (add
  `agent/eval/{trials,trials-night,seed,experiments,historian,variants,variant-agreement,lab,lab-select,loo,match-census}.ts`
  and `agent/eval/clef{,-types}.ts`; `agent/src/prompts/lab.ts` stays open), `AGENTS.md` (R1 rows in the test table, the
  trust note of spec §4, the Eval yardstick section), `agent/eval/README.md`
- Test: `.githooks/commit-msg --selftest`, `agent/tests/cli-test.ts`, `agent/tests/tools-test.ts`, `.githooks/pre-commit --all`

- [ ] **Step 1:** Tests for `eval trials` and the MCP word (lengths only for text) → FAIL → implement → PASS.
- [ ] **Step 2:** Frozen list and documents; `commit-msg --selftest` PASS; pre-commit `--all` rc 0. Commit.

---

## Deploy (after the final review; the owner's go-ahead)

1. Broker self-test PASS in the worktree; ops lock free; fast-forward master; restart the broker; agent `zsh up.sh`.
2. CHANGES.md and LOG.md rows; the census before/after (Task 1) in the management-agent LOG.md.
3. Owner: `OLLAMA_MAX_LOADED_MODELS` 3 (copy the plist, `bootout` + `bootstrap` the agent-LLM LaunchAgent), then
   `zsh projects/management-agent/llm/verify-llm-isolation.sh` all PASS.
4. Lab model: `lab-select.ts` on the two candidates (daytime, agent idle), then `model-digest.py record` into
   `agent-llm-lab.json`; restart the agent LLM so ollama-guarded verifies the new pin.
5. Record the pre-deploy 7-night p90 median for E3 from the nightly LOG lines; set `e3` start night in `experiments.json`.
6. First night: read the "Eval nightly" line (trials clause, lab lane clause), `cli.ts eval trials`, and the draft cards.
