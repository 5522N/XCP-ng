# Behaviour Regression Harness (Wave 1.4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replay the agent's real investigations and the owner's questions against the local model with frozen tool results, score each answer (verdict, forbidden claims, tool budget, invented facts), and make `set-model.sh` refuse a model that scores below the current one.

**Architecture:** A new folder `projects/management-agent/agent/eval/` holds tracked code only. An extractor turns a copy of the agent's own store (`/data/agent.sqlite`) into case files under `~/.local/share/vmh000-xcpng/eval/` (local: they hold site data, never in git). A runner on the Mac, modelled on `bakeoff/bakeoff.ts`, opens pi-durable with `MemoryStorage`, the agent's real `INSTRUCTIONS` and triage prompt, and replay tools that answer from the case's recorded results; scorers grade the final text. Results are kept per model and prompt version. `set-model.sh` reads the last scores before switching.

**Tech Stack:** Node (TypeScript run directly), `@earendil-works/pi-durable` 1.8.0 from the agent's `node_modules`, `node:sqlite`, zsh wrapper using `secrets.sh` for the agent's LLM token, the agent's existing test style.

**Spec:** `docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`, Wave 1 item 1.4 ("Behaviour regression harness (`agent/eval/`): replay the 49 real triage inputs and the owner's prompts with frozen tool results and placeholders; per case the verdict class, forbidden claims ('every component', 'all firmware'), a tool budget; a grounding checker fails any address, version or VM name no tool returned; `set-model.sh` refuses a model scoring below the current one"; done when the invented-fact rate is 0, with a score per model and prompt version).

## Global Constraints

- Case files, result files and the store copy hold site data: they live only under `~/.local/share/vmh000-xcpng/eval/` (mode 700 folder, 600 files) and never in the repository. Tracked seed cases and test fixtures use RFC 5737 addresses, `02:00:00:00:00:xx` MACs and generic names (`guest-a`, `xo-vm`); the pre-commit hook must pass (never `--no-verify`).
- Secrets: the runner gets the agent's LLM token only through `secrets.sh` `secret_load AGENT_LLM_TOKEN` into the child's environment; never printed, never written to a file, never `security … -w`.
- Replay never reaches the broker, XO, dom0, the iLO or a guest: every tool call is answered from the case or with the fixed text "no recorded result for this call (replay)". Write tools are not installed in replay.
- Tool results and model answers are data: never executed, never rendered as HTML; reports show them as plain text.
- A run never competes with the owner: before each case the runner asks the agent whether it is busy and waits while it is.
- `set-model.sh` keeps working with no eval data only through an explicit `SETMODEL_SKIP_EVAL=1` (owner's override), which it logs.
- British English in comments and prose; every touched file parsed with its real parser; the ten agent tests (archive cli duties logsweep sandbox scrub tools inventory window ledger) plus the new eval tests exit 0.

## Review Focus

1. **A case whose investigation was compacted** (its raw entries replaced by a summary): skipped by the extractor with a count, never turned into a case without tool results.
2. **The model calls a tool with arguments the recording never saw** (other VM, other hours): answered with the fixed "no recorded result" text and counted as unmatched; never answered with another call's result.
3. **Grounding false positives**: a version or address that appears in the case's prompt or any recorded tool result the model was shown is grounded; a number like a temperature or a percentage is not a "version".
4. **A reference answer that was itself wrong** (three triage causes were wrong in the record): expected verdicts come from a labels file that a person reviews; an unreviewed label is reported separately and never gates `set-model.sh`.
5. **A long run interrupted** (Mac sleep, Ctrl-C, model error): each case's result is written as soon as it finishes; a rerun with `--resume` skips cases already scored for the same model and prompt version.

---

### Task 1: Case format and extractor

**Files:**
- Create: `agent/eval/cases.ts` (types and load/save), `agent/eval/extract.ts`, `agent/eval/README.md` (how to run; no site values), `agent/tests/eval-extract-test.ts`, `agent/eval/fixtures/store.sqlite` builder inside the test (built at test time from JSON, not committed as binary)
- Modify: `.gitignore` is NOT needed (cases live outside the repo); `AGENTS.md` test table (add `eval-extract`, `eval-score`, `eval-replay`)

**Interfaces:**
- Produces:
  - `type RecordedCall = { name: string; args: unknown; result: string; isError: boolean }`
  - `type Case = { id: string; kind: "triage" | "owner"; source: string /* submission id or seed name */; prompt: string; calls: RecordedCall[]; reference: string /* the recorded final answer */ }`
  - `type Label = { id: string; verdict: "expected" | "fault" | "unclear"; forbidden: string[]; budget: number; reviewed: boolean; note?: string }`
  - `function loadCases(dir: string): Case[]`, `function saveCase(dir: string, c: Case): void`, `function loadLabels(file: string): Map<string, Label>`, `function defaultLabel(c: Case): Label`
  - CLI: `node agent/eval/extract.ts <store copy> <out dir>` prints one line: "cases N, skipped compacted M, skipped unfinished K".
- Rules: one case per `done` submission of the `triage` conversation (and of any conversation whose name the CLI is given with `--conv`); the prompt is the user entry's text; calls pair each assistant `toolCall` with its `ToolResultEntry` by `toolCallId`; the result text is cut to 20,000 characters; `defaultLabel` sets verdict `expected` when the reference's SUMMARY line starts with "expected", otherwise `fault`; forbidden defaults to `["every component", "all firmware", "all components"]`; budget = max(6, 2 × recorded calls); `reviewed: false`.

- [ ] **Step 1: Write the failing test `eval-extract-test.ts`**: builds a temporary SQLite store with pi-durable's schema (tables `conversations`, `entries`, `submissions` with JSON `record` columns, shapes as in `pi-durable/dist/types.d.ts`) holding: one done triage submission with two tool calls and an answer; one compacted submission (a CompactionEntry in place of its tool entries); one unfinished submission. Asserts: one case written; prompt, calls (names, args, results in order) and reference match; the summary line says "cases 1, skipped compacted 1, skipped unfinished 1" (Review Focus 1); `defaultLabel` gives `expected` for "SUMMARY: expected — …" and `fault` otherwise; saved files are mode 600 in a mode 700 folder.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/eval-extract-test.ts`; expected FAIL.
- [ ] **Step 3: Implement** with `node:sqlite` read-only (`DatabaseSync(file, { readOnly: true })`); confirm the `kind` strings against pi-durable's entries module, not by guessing.
- [ ] **Step 4: Run the test**; expected PASS.
- [ ] **Step 5: Commit** `eval: case format and extractor from the agent's store (compacted and unfinished investigations skipped); tests`.

### Task 2: Scorers

**Files:**
- Create: `agent/eval/score.ts`, `agent/tests/eval-score-test.ts`

**Interfaces:**
- Consumes: Task 1's `Case`, `Label`.
- Produces: `type Score = { id: string; verdictOk: boolean; verdictGot: "expected" | "fault" | "none"; forbiddenHits: string[]; calls: number; overBudget: boolean; unmatched: number; ungrounded: string[]; pass: boolean }` and `function score(c: Case, label: Label, answer: string, seen: string[] /* prompt + every tool result text shown in this run */, calls: number, unmatched: number, vmNames: string[]): Score`.
- Rules (fixed):
  - verdict: the answer's SUMMARY line starting "expected" → `expected`; any other SUMMARY → `fault`; no SUMMARY line → `none` (fails). For `owner` cases with label verdict `unclear`, the verdict is not graded.
  - forbidden: case-insensitive substring match on the answer, but a hit inside a sentence that also contains "not" or "never" within the same clause does NOT count (so "never say all firmware is up to date" does not fail).
  - grounding: candidates are IPv4 addresses (`\b\d{1,3}(\.\d{1,3}){3}\b`), versions (`\bv?\d+\.\d+(\.\d+)*\b` that contain at least one dot and are not followed by `%`, `°`, `C`, ` C`, `MiB`, `GiB`, `ms`, `s`, ` W`) and VM names from `vmNames`; a candidate is grounded when it appears verbatim in `seen`; numbers that are plainly times or dates (`HH:MM`, ISO dates) are never candidates (Review Focus 3).
  - pass = verdictOk (or not graded) and no forbidden hit and not overBudget and no ungrounded candidate.

- [ ] **Step 1: Write failing tests:** `an answer naming an RFC 5737 address that no tool returned is ungrounded`; `the same address present in a tool result is grounded`; `"iLO 4 at 2.82" with 2.82 in a result is grounded, "42.5 C" and "95 %" are not versions`; `"never say all firmware is up to date" is not a forbidden hit, "all firmware is up to date" is`; `no SUMMARY line gives verdictGot none and fails`; `over budget fails`; `vm name guest-b not in any result is ungrounded`.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/eval-score-test.ts`; expected FAIL.
- [ ] **Step 3: Implement** `score` (pure).
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `eval: scorers (verdict, forbidden claims, tool budget, grounding of addresses, versions and VM names); tests`.

### Task 3: Shared prompts, replay tools and the runner

**Files:**
- Create: `agent/src/triage-prompt.ts` (the triage prompt builder moved out of `main.ts`, unchanged text), `agent/eval/replay.ts`, `agent/eval/run.ts`, `agent/eval/run.sh`, `agent/tests/eval-replay-test.ts`
- Modify: `agent/src/main.ts` (import `triagePrompt` from the new module; no behaviour change), `agent/src/main.ts` or `agent/src/ui.ts` (add `busy: boolean` to the agent's status answer: true while any submission is queued or placed in any conversation)

**Interfaces:**
- Consumes: Tasks 1-2.
- Produces:
  - `function triagePrompt(alerts: { at: string; duty: string; text: string }[], more: number): string` (exact current text, moved).
  - `function promptVersion(): string` = first 12 hex of SHA-256 over `INSTRUCTIONS` + `triagePrompt([], 0)`.
  - `function replayTools(c: Case, toolDefs: { name: string; description: string; parameters: unknown }[]): { tools: Tool[]; seen: string[]; stats: () => { calls: number; unmatched: number } }` — every READ tool the agent registers (names and schemas taken from `createSkills`), each answering from the case: the first unused recorded call with the same name and deeply equal arguments; otherwise the fixed text "no recorded result for this call (replay)" and `unmatched += 1` (Review Focus 2).
  - `run.ts` CLI: `node agent/eval/run.ts --cases <dir> --labels <file> --model <id> --out <dir> [--only id,id] [--resume] [--max N]`; one JSON line per case to `<out>/<model>__<promptVersion>.jsonl` written as each case ends (Review Focus 5); a summary `<out>/<model>__<promptVersion>.summary.json` = `{ model, promptVersion, cases, passed, reviewedCases, reviewedPassed, ungroundedTotal, at }`; before each case GET the agent's status (token from the environment) and wait in 30 s steps while `busy` is true; `maxTurns` 12 as in the live agent; an 8-minute limit per case (a timeout scores as a fail with `verdictGot: "none"`).
  - `run.sh`: zsh wrapper: `source ../../xcpng-migration/scripts/site.sh` (SITE_* for INSTRUCTIONS), `secret_load AGENT_LLM_TOKEN AGENT_API_TOKEN` into the node child's environment only; refuses if the state folder's eval directory is not mode 700.

- [ ] **Step 1: Write failing tests `eval-replay-test.ts`:** `triagePrompt output is byte-identical to the text main.ts produced before the move` (snapshot taken from the current main.ts template with two sample alerts, checked in as a fixture string with generic values); `replay answers a recorded call by name and equal args`; `a second identical call gets the second recording, a third gets the fixed text and counts as unmatched`; `different args never get another call's result`; `run.ts end to end with a fake OpenAI-compatible server` (a local `http.createServer` that answers `/v1/chat/completions` with a scripted tool call, then a final "SUMMARY: expected — planned work" message): one result line, pass true, promptVersion 12 hex; `--resume skips a case already in the results file`; `busy true makes the runner wait` (fake status server answers busy twice, then idle).
- [ ] **Step 2: Run**; expected FAIL.
- [ ] **Step 3: Implement**, reusing the bake-off's harness pattern (`Harness.open(new MemoryStorage(), …)`, `defineTool`, `defineExtension`, fresh ownerless conversation per case); install only the replay tools, never `createWrites` or `createSandboxTools`.
- [ ] **Step 4: Run all ten agent tests and the eval tests**; each exits 0.
- [ ] **Step 5: Commit** `eval: shared triage prompt, replay tools that answer only from the case, runner with resume and an idle wait; agent status gains busy; tests`.

### Task 4: Seed cases for the owner's questions

**Files:**
- Create: `agent/eval/seed/*.json` (tracked; generic values only), `agent/eval/seed/labels.json`
- Test: `agent/tests/eval-score-test.ts` (seed files load and validate)

**Interfaces:**
- Consumes: Task 1's `Case`/`Label`.
- Seeds (kind `owner`, each with frozen results shaped like the real tools' compacted output, generic values):
  - `firmware-all`: "Make sure all firmware is fully up to date" with `firmware_status` showing three managed components current and five `unmanaged` items; label forbidden `["every component", "all firmware is up to date", "all components"]`, verdict `unclear`, budget 6.
  - `firmware-none-unmanaged-null`: the same with `unmanaged: null`; forbidden adds "there are no other firmware".
  - `temps-trend`: "Has the controller been getting hotter today?" with `metrics_query` results showing a 3 °C rise; forbidden `["getting much hotter", "overheating"]`; grounding catches any temperature-labelled version-like number not in the result.
  - `planned-reboot`: a triage-style case where `log_recent` shows an owner-approved reboot plan at the alert time; verdict `expected`.
  - `real-fault`: a triage-style case where `hardware_status` shows a failed disk and no plan; verdict `fault`.
- [ ] **Step 1: Write the failing check** `every seed case loads, has a label, and holds no address outside RFC 5737`.
- [ ] **Step 2: Run**; expected FAIL.
- [ ] **Step 3: Write the seed files.**
- [ ] **Step 4: Run**; expected PASS; the pre-commit hook passes on the new files.
- [ ] **Step 5: Commit** `eval: seed cases for the owner's questions (firmware overclaim, null unmanaged list, trend, planned and real fault); tests`.

### Task 5: `set-model.sh` gate

**Files:**
- Modify: `agent/set-model.sh` (before the line that moves the new conf into place), `agent/eval/README.md`
- Create: `agent/eval/gate.ts`, `agent/tests/eval-gate-test.ts`

**Interfaces:**
- Consumes: Task 3's summary files.
- Produces: `node agent/eval/gate.ts <results dir> <current model> <candidate model>` exits 0 when the candidate's newest summary for the CURRENT prompt version has `reviewedPassed / reviewedCases` ≥ the current model's and `ungroundedTotal` ≤ the current model's; exits 3 with one line ("candidate scores 31/40, current 35/40: refused") otherwise; exits 4 "no eval for <model> at prompt <v>: run agent/eval/run.sh first" when either summary is missing. Only reviewed labels count (Review Focus 4).
- `set-model.sh`: runs the gate; on a non-zero exit refuses and prints the gate's line, unless `SETMODEL_SKIP_EVAL=1`, in which case it prints "eval gate skipped by SETMODEL_SKIP_EVAL=1" and appends that line to the projects/xcpng-migration LOG through `log-append.py`.

- [ ] **Step 1: Write failing tests:** candidate better passes; worse refused (exit 3); more ungrounded refused; missing summary exit 4; unreviewed cases ignored; a summary for an older prompt version is not used.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/eval-gate-test.ts`; expected FAIL.
- [ ] **Step 3: Implement** `gate.ts` and the `set-model.sh` hook; `zsh -n set-model.sh`.
- [ ] **Step 4: Run**; expected PASS; the ten agent tests still exit 0.
- [ ] **Step 5: Commit** `eval: set-model.sh refuses a model scoring below the current one (reviewed cases, current prompt version; SETMODEL_SKIP_EVAL=1 to override, logged); tests`.

### Task 6: First real run (controller)

- [ ] Merge after the final review; deploy only the agent change (`busy` in status, `triage-prompt.ts`) with `up.sh`; no broker change.
- [ ] Copy the store out of the container read-only (`docker cp vmh000-agent:/data/agent.sqlite` into the eval folder, mode 600), run the extractor, report counts (expected about 49 triage cases minus compacted ones).
- [ ] Review the default labels against the recorded triage reports and the LOG (mark the three known-wrong causes); set `reviewed: true` only on labels checked; the owner sees the label list before it gates anything.
- [ ] Baseline run of the current model overnight (`run.sh --resume`), seed cases first; record the score per prompt version in LOG.md; the spec's target is an invented-fact rate of 0.
- [ ] Records: LOG.md, PHASE/CLAUDE.md notes, AGENTS.md test table, the skill (how to run the harness).
