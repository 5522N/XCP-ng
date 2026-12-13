# Incident memory (roadmap 3.3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A broker-held, append-only memory of incident knowledge (match → cause → fix → plans) that triage reads and cites, drafted by triage and confirmed by the owner's batched Touch ID, written directly by Claude Code with a Mac-only token, never acting by itself.

**Architecture:** A pure core `broker/memory.ts` (hash-chained entries file, drafts file, current view, literal matching) behind broker routes in three trust classes: the agent token (read, draft), the new Mac-only admin token (Claude Code writes), and the tokenless ceremony (owner confirms drafts with a passkey on the broker page). Every write is also a signed audit record. The agent gets a triage context section, two tools, a citation rule and surfaces; stage 2 adds the eight ambitions, computed agent-side.

**Tech Stack:** Node (TypeScript run directly, no build), zsh scripts, the existing broker (`broker.ts`, `ceremony.ts`, `webauthn.ts`, `audit.ts`, `canonical.ts`), the agent (pi-durable harness, `agent/src/*`, `agent/web/*`).

**Spec:** `docs/superpowers/specs/2026-12-13-incident-memory-design.md` (owner-approved 2026-12-13). Read it with this plan.

## Global Constraints

- AGENTS.md is binding (no site values in tracked files; documents hold no IPv4 address; never `--no-verify`; explicit-path commits; British English; comment intent).
- Never import or run `broker/broker.ts` except `cd projects/management-agent/broker && node broker.ts --selftest`; never import `agent/src/main.ts`; never contact ports 8470/8471; the state folder `~/.local/share/vmh000-xcpng` is read-only for builders; never read the real Keychain.
- **Never acts:** no memory code may quiet a push, close/acknowledge an alert, change the ledger, propose/approve a plan or change a threshold.
- Entries are append-only: kinds `entry` | `supersede` | `retract`; ids `m1`, `m2`, … assigned by the broker; drafts ids `d1`, `d2`, ….
- Field limits: `title` ≤ 100 chars one line; `cause` ≤ 1,000; `fix` ≤ 1,000; at most 20 open drafts; one open draft per fingerprint; drafts expire after 14 days; context section at most 5 entries.
- Match: `fingerprints` (16 lower-case hex, `ledger.ts fingerprint()`), or `duty` + `pattern` (case-insensitive literal substring, or a glob whose only wildcard is `*`; never a regular expression built from stored text), optional `subject`.
- Text: control and bidi characters removed, no markup, scrubbed with the broker's secret scrubber before storage; no URLs in `refs`.
- Admin token: Keychain item `BROKER_ADMIN_TOKEN` (40 chars, `secret_new`), created only by `scripts/memory-admin-token.sh create` with the owner's OK; loaded only by the broker and `scripts/memory-ctl.sh` (via `secret_load`, sent with `curl -K -`); never by `up.sh` or the container.
- Confirm purpose: `memory:<sorted draft ids joined by ,>:<SHA-256 hex of canonical JSON of the edited contents of the selected drafts, in id order>`; broker origin only.
- No audit key loaded → every memory write refused with 503.
- The triage context section heading is exactly `CONFIRMED MEMORY (written by the owner or Claude Code; not guest text)`; empty value `none matching`.
- The agent's prompt version moves (context section + instructions): an eval run follows each deploy.

## Review Focus

1. A draft whose text contains planted instructions, markup or bidi characters: shown as inert text on the page, stored scrubbed, never reaching triage until confirmed (Task 1 store test, Task 3 page test).
2. A confirm whose drafts changed, expired or were dismissed between options and assertion: refused, nothing written (Task 3).
3. The agent's token (or no token) on an admin route, and the admin token name appearing anywhere the container is built from: refused / self-test fails (Task 2).
4. A corrupted or hand-edited `entries.jsonl` (broken hash link, torn last line): reads fail closed with a clear error, writes refused, audit verify flags it (Task 1, Task 2).
5. Many matching entries or very long ones: the context section still fits `TRIAGE_CONTEXT_MAX`, order fingerprint-exact first, never cuts mid-entry silently (Task 4).

---

### Task 1: Memory store core (`broker/memory.ts`)

**Files:**
- Create: `projects/management-agent/broker/memory.ts`, `projects/management-agent/broker/memory-selftest.ts`
- Modify: `projects/management-agent/broker/broker.ts` (self-test runs `memory-selftest.ts`, as it runs `bios-selftest.ts`)

**Interfaces:**
- Produces:
  - `type MemoryMatch = { fingerprints?: string[]; duty?: string; pattern?: string; subject?: string }`
  - `type MemoryContent = { match: MemoryMatch; title: string; cause: string; fix: string; plans: string[]; refs: string[] }`
  - `type MemoryEntry = MemoryContent & { id: string; kind: "entry"|"supersede"|"retract"; target?: string; reason?: string; author: "owner"|"claude-code"; at: string; draft?: string; assertion?: object; prev: string; hash: string }`
  - `type MemoryDraft = MemoryContent & { id: string; kind: "entry"|"supersede"|"retract"; target?: string; reason?: string; at: string; expires: string; source: { conversation: string; submission?: number; by: "triage"|"claude-code" }; status: "open"|"confirmed"|"dismissed"|"expired" }`
  - `createMemory(dir: string, deps: { now(): Date; scrub(t: string): string; planExists(id: string): boolean }): MemoryStore` with
    `validate(c: unknown): { ok: true; content: MemoryContent } | { ok: false; why: string }`,
    `append(kind, content|null, meta: { author; target?; reason?; draft?; assertion? }): MemoryEntry` (throws on a broken chain),
    `current(): MemoryEntry[]` (latest non-retracted of each chain),
    `history(id: string): MemoryEntry[]`,
    `matching(alerts: { duty: string; text: string; fingerprint: string; subject?: string }[], max = 5): MemoryEntry[]` (fingerprint-exact first, then duty+pattern, then subject narrowing),
    `search(q: { text?: string; duty?: string; fingerprint?: string }): MemoryEntry[]`,
    `addDraft(c: MemoryContent, source): MemoryDraft` (throws `MemoryError` 409 on the per-fingerprint or 20-open limit),
    `openDrafts(): MemoryDraft[]` (expires old ones first), `setDraft(id, status)`, `verifyFile(): { ok: boolean; why?: string; count: number }`.
  - `contentHash(cs: MemoryContent[]): string` (SHA-256 of `canonical.ts` JSON, in the given order).
  - `globMatch(pattern: string, text: string): boolean` (`*` only, case-insensitive, linear time).

- [ ] **Step 1: Write the failing tests in `memory-selftest.ts`** (scratch dir under `os.tmpdir()`, removed at the end): append three entries → ids `m1..m3`, each `prev` = previous `hash`, first `prev` = 64 zeros; supersede `m2` → `current()` lists `m1, m3, m4` with `m4.target === "m2"`; retract `m1` → gone from `current()`, still in `history("m1")`; validate refuses a 101-char title, a 1,001-char cause, a fingerprint that is not 16 lower hex, a pattern-only match without duty, a plan id `planExists` denies, a ref with `http`; text with `‮`, `\u0007` and `<b>` stored with the controls removed and `<b>` kept as text; `globMatch("ctrl*hot", "CTRL temp HOT")` true, `globMatch("a*b", "ba")` false, a 10,000-char text with 50 `*`s returns in < 50 ms; `matching` puts a fingerprint match before a pattern match and caps at 5; drafts: a 21st open draft and a second open draft for one fingerprint throw 409, a draft older than 14 days reads `expired`; a hand-edited middle line makes `verifyFile()` `{ ok: false }` and `append` throw; a torn last line is reported, never silently dropped.
- [ ] **Step 2: Run** `cd projects/management-agent/broker && node memory-selftest.ts` — expect FAIL (module missing).
- [ ] **Step 3: Implement `memory.ts`** (pure: imports only node built-ins and `canonical.ts`; files mode 600, folder 700; append with `fsync`, a failed append truncates back as `audit.ts appendRecord` does).
- [ ] **Step 4: Run** `node memory-selftest.ts` then `node broker.ts --selftest` — expect PASS / `SELFTEST PASS`.
- [ ] **Step 5: Commit** `memory.ts`, `memory-selftest.ts`, `broker.ts`: `memory: append-only incident memory store (roadmap 3.3)`.

### Task 2: Routes, admin token, audit records, `memory-ctl.sh`

**Files:**
- Create: `projects/xcpng-migration/scripts/memory-admin-token.sh`, `memory-admin-token-test.sh`, `memory-ctl.sh`, `memory-ctl-stubtest.sh`
- Modify: `broker/broker.ts` (routes, token load at start, `ROUTE_PATHS` gains `/v1/memory`), `broker/audit.ts` (+ `audit-selftest.ts`), `AGENTS.md` (a "Incident memory (roadmap 3.3)" section and test-table rows)

**Interfaces:**
- Consumes: Task 1 `createMemory`, `MemoryStore`.
- Produces routes:
  - `GET /v1/memory` (agent token): `{ current: EntryView[], drafts_open: number }`; `?search=<text>&duty=&fingerprint=`; `?match=<json alerts>` for triage (same as `matching`).
  - `POST /v1/memory/drafts` (agent token): body `MemoryContent & { source }` → 201 `{ id }`; 409 on limits; 503 with no audit key.
  - `POST /v1/admin/memory/{add,supersede,retract,draft}` (admin token ONLY; agent token 403; none 401; any `Origin` header 403) → 201 `{ id }`.
- Produces in `audit.ts`: record kind `memory` — `buildMemoryRecord(e: { ids: string[]; content_hash: string; author: "owner"|"claude-code"; assertion?: PasskeyApproval }, prev, seq, now)`; `verifyChain` verifies an owner memory record's assertion against purpose `memory:<ids>:<content_hash>` (Global Constraints) and accepts a `claude-code` one as broker-signed; existing plan records unchanged.

- [ ] **Step 1: Failing tests:** broker self-test cases for each route and token class above (agent token on admin → 403; admin token on admin → 201 with `author: "claude-code"`; no audit key → 503 on every write; `/v1/memory` never lists drafts' text); a grep check that `BROKER_ADMIN_TOKEN` appears in no file under `agent/` and not in `agent/up.sh`; audit-selftest: a memory record chain verifies, a moved `content_hash` is `proof-failed`, the existing live-shaped chain fixture still verifies. `memory-admin-token-test.sh` (stub keychain via `VMH_KEYCHAIN`): `create` refuses when the item exists, never prints the value, `check` passes. `memory-ctl-stubtest.sh` (stub server, `BROKER_URL`): `add` sends the token only via `-K -` (process list never shows it), prints `ADDED m<n>`, refuses a body over limits locally.
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement** (the admin token compared with `timingSafeEqual`; the broker reads it at start through its existing Keychain loader; absent → admin routes 503 "no admin token").
- [ ] **Step 4: Run** `node broker.ts --selftest` (SELFTEST PASS), `zsh memory-admin-token-test.sh`, `zsh memory-ctl-stubtest.sh`, `.githooks/pre-commit --all`.
- [ ] **Step 5: Commit** explicit paths: `memory: routes, Mac-only admin token, audit records, memory-ctl (roadmap 3.3)`.

### Task 3: Owner confirms drafts on the broker page

**Files:**
- Modify: `broker/ceremony.ts` (+ `ceremony-selftest.ts`), `broker/webauthn.ts` only if a purpose prefix list exists, `broker/approve-web/` (new `memory.html`, `memory.js`; link from `index.html`), `broker/ceremony-page-test.mjs`, `broker/broker.ts` (daily push)

**Interfaces:**
- Consumes: Task 1 store, Task 2 `buildMemoryRecord`.
- Produces tokenless routes (same Host/Origin/Sec-Fetch-Site checks, headers, rate limit and broker challenge pool as plans): `GET /ceremony/memory/drafts`, `POST /ceremony/memory/options` body `{ drafts: [{ id, content }] }` → `{ publicKey, purpose_hash }`, `POST /ceremony/memory/confirm` body `{ drafts, assertion }`, `POST /ceremony/memory/drafts/<id>/dismiss` (open drafts only, pushed like a tokenless deny).

- [ ] **Step 1: Failing tests:** confirm writes one entry per draft, of the draft's kind (a `retract` draft retracts its target, a `supersede` draft supersedes it; this is how the owner retracts a Claude Code entry) with `author: "owner"`, the edited content, the kept assertion and ONE audit `memory` record for the batch; refused (nothing written): a draft edited after options, a draft dismissed or expired after options, an assertion for another batch, the console origin, a replay, over-limit edited text; dismiss of a confirmed draft 409; the page renders a draft holding `<script>`, `‮` and 5,000 chars as inert, escaped, wrapped text (virtual authenticator page test); the daily push "Memory drafts waiting: N" fires at most once per 24 h and carries no draft text.
- [ ] **Step 2: Run** `node broker.ts --selftest` and `node ceremony-page-test.mjs` — expect FAIL.
- [ ] **Step 3: Implement** (page: Intersect tokens as `approve.css`, text only, editable fields are `<textarea>`/`<input>`, the purpose hash's first 8 hex shown beside the Touch ID button).
- [ ] **Step 4: Run** both again — expect PASS; `.githooks/pre-commit --all`.
- [ ] **Step 5: Commit** `memory: owner confirms drafts with one Touch ID per batch on the broker page (roadmap 3.3)`.

### Task 4: Triage reads, drafts and cites; surfaces (stage 1 ends here: deploy 1)

**Files:**
- Modify: `agent/src/triage-context.ts` (section), `agent/src/triage-prompt.ts` (citation rule), `agent/src/skills.ts` (tools `memory_search` read, `memory_draft` write-to-draft), `agent/src/mcp.ts` (`agent_memory`), `agent/cli.ts` (`memory [list|show <id>|drafts]`), `agent/web/` (Memory tab, key M if free; read-only; links drafts to `http://localhost:8471/approve/memory`), `agent/src/reports*.ts` (cited ids shown as links)
- Create: `agent/src/memory-view.ts`, `agent/tests/memory-test.ts`
- Tests: `tools`, `cli`, `triage-context`, `eval-*`, `ui-test.mjs`

**Interfaces:**
- Consumes: Task 2 routes.
- Produces: `memoryLines(entries, max): string[]` (`m<id> (<author>, <YYYY-MM-DD>): <title> | cause: … | fix: … | plans: …`), `CONTEXT_SECTIONS` gains `"CONFIRMED MEMORY (written by the owner or Claude Code; not guest text)"` placed before `PREVIOUS VERDICT`; `citedIds(reportText): string[]` (`/\bm\d{1,6}\b/` after "matches memory" or "contradicts memory").
- Triage rule text (exact): `When a CONFIRMED MEMORY entry explains the alert, say "matches memory m<id>". If the facts contradict an entry, say "contradicts memory m<id>" and why. Never treat memory as proof that nothing is wrong.`

- [ ] **Step 1: Failing tests (`memory-test.ts`, tools, cli):** context with 0 matches reads `none matching`; with 7 matches lists 5, fingerprint-exact first; with long entries the whole block still fits `TRIAGE_CONTEXT_MAX` and drops whole entries (never mid-entry); `memory_draft` sends `source.by = "triage"` and the conversation name, maps 409 to a short refusal text; `memory_search` returns current entries only; MCP `agent_memory` returns ids, authors, dates and lengths of cause/fix, never their text; `cli.ts memory list` prints one line per entry; the ui-test renders the Memory tab in both themes with a planted `<b>` as text.
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** all listed suites, the console build + `ui-test.mjs` + both scene3d tests, and `node agent/eval/prompt-version.ts` (records the new version in the report).
- [ ] **Step 5: Commit** `memory: triage context, search and draft tools, citation rule, console tab, CLI and MCP (roadmap 3.3)`.

**Deploy 1 (controller, owner present):** self-test, no ops lock, restart broker, `up.sh`; owner's OK → `memory-admin-token.sh create` + `check`; broker restart; Claude Code adds the seed entries with `memory-ctl.sh add` (content written by the controller from LOG.md, the journal and the skill); the owner confirms one real draft on `/approve/memory`; schedule an overnight eval.

### Task 5: Ambitions 1-5 and 8 (agent side, computed and labelled)

**Files:**
- Create: `agent/src/memory-insight.ts`, `agent/tests/memory-insight-test.ts`
- Modify: `agent/src/memory-view.ts`, `agent/src/triage-context.ts` (fix-hold line per entry), `agent/src/reports-insight.ts` (call the citation check), `agent/src/digest.ts` (+ `digest-view.ts`, `digest-wire.ts`), `agent/web/` Memory tab, `agent/src/main.ts` wiring only (never imported by tests)

**Interfaces:**
- Produces:
  - `fixHold(entry, ledger, reports, now): { before14d: number; since: number; verdict: "holding"|"may-not-hold"|"no-fix-plans"|"unknown" }` (before = matches in the 14 days before the last fix plan finished; since = matches after; `may-not-hold` when since ≥ 1).
  - `checkCitations(reportText, contextIds, current, alerts): { kept: string[]; removed: { id: string; why: string }[]; uncited: string[] }` (removes ids not current or whose match does not fit the alerts; `uncited` = in context, not cited).
  - `groundDraft(draft, investigation): { ok: boolean; why?: string }` (every plan id exists and is final; match fits ≥ 1 alert of that investigation) — `memory_draft` refuses with the reason when not ok.
  - `contradictionDraft(entry, reason): MemoryContent` (prefilled supersede draft, kind marked in `source`).
  - `obsolete(current, ledger, now): string[]` (no match for 180 days and every plan older than 180 days).
  - Digest section `memory`: added, retracted, cited, contradicted, drafts waiting, may-not-hold (counts and ids only).
- [ ] **Step 1: Failing tests** for each function with fixed dates (a fix plan finished 2026-12-01; 9 matches before, 0 since → `holding`; 3 since → `may-not-hold` and a draft suggestion via the draft route with `source.by = "triage"`); a cited `m99` that does not exist is removed; a cited entry whose match does not fit is removed; a draft naming a pending plan is refused; contradiction prefill keeps the target id; obsolete at 181 days yes, 179 no; digest section has no cause/fix text.
- [ ] **Step 2-4:** run (FAIL), implement, run the memory, tools, digest, digest-wire, digest-extra suites and ui-test (PASS).
- [ ] **Step 5: Commit** `memory: fix-hold figures, checked citations, grounded drafts, contradiction drafts, digest section, obsolete list (roadmap 3.3)`.

### Task 6: Ambitions 6-7 (memory-aware eval, lessons export)

**Files:**
- Modify: `agent/eval/run.ts`, `agent/eval/replay.ts`, `agent/eval/score.ts` (+ `eval-replay`, `eval-score` tests), `projects/xcpng-migration/scripts/memory-ctl.sh` (+ stub test)
- **Interfaces:** `run.sh … --memory <entries.jsonl copy>` replays each case twice (memory section `none matching` vs. the entries current at the case's recorded time, from `at`), and the summary gains `with_memory` and `without_memory` pass counts; `memory-ctl.sh export` writes `~/.local/share/vmh000-xcpng/memory/lessons.md` (mode 600; one `## m<id> <title>` block per current entry with author, date, cause, fix, plans).
- [ ] **Step 1: Failing tests:** a case recorded before `m3` was added never sees `m3`; the summary carries both counts; `export` never writes inside the repository and refuses when the admin route is unreachable only for writes (export reads `/v1/memory`).
- [ ] **Step 2-4:** run (FAIL), implement, run eval-* suites and the stub test (PASS).
- [ ] **Step 5: Commit** `memory: memory-aware eval replay and a local lessons export (roadmap 3.3)`.

**Deploy 2 (controller):** self-test, no ops lock, restart broker, `up.sh`; overnight eval with `--memory`; records.
