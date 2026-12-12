# Automatic incident reports (roadmap 2.3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The management agent turns each episode of alerts into one self-written incident report (facts, a checked "probably" cause, memory of past episodes, a timeline figure), with one push per report and one LOG line at open and close.

**Architecture:** A pure report engine in the agent (`reports.ts`, same pattern as `incidents.ts`: pure logic + state file, every function takes `now`), a facts builder that reads existing broker routes (`reports-facts.ts`), an insight module for the ambitions (`reports-insight.ts`: episode memory, next-step track record, cause fact-check, spoken line), wiring in `main.ts` behind `AGENT_REPORTS=off|observe|on`, three small broker additions (a LOG route, an "alive" call that gates ordinary hardware pushes, four push titles), and the surfaces (console Reports view with a swimlane timeline, MCP, CLI).

**Tech Stack:** Node 24 TypeScript run directly (type stripping), pi-durable harness in the agent container, broker Node TS, vanilla ES-module console (Intersect house style), headless-Chrome UI tests.

**Spec:** `docs/superpowers/specs/2026-12-12-incident-reports-design.md` (approved 2026-12-12, with its Ambitions section).

## Global Constraints

- Episode gap 15 min; close after 10 clear minutes; standard report pushes only if still open 5 min after it opened; "still open, needs you" once at 24 h; reports kept 90 days, at most 500 (oldest closed first; open ones never dropped).
- Kinds: `serious` (opens at once, its own report), `standard`, `maintenance` (never pushed). A lesser alert joins an open serious report; a serious event never joins a standard one (it opens its own and the two are linked).
- Push titles allowed by the broker (exact): `incident open: host`, `incident open: VM`, `incident closed`, `incident still open`. Body always `Open the Watch feed in the console.` Never VM names or guest text in a push.
- LOG.md lines only through the broker route, exactly two shapes: `incident <id> opened: <kind>, <scope>, first alert <duty>` and `incident <id> closed after <N> min: <alerts> alerts, guests down: <name minutes, …|none>, cause (probably): <first checked cause line|none>`; in observe mode both end with ` (observe)`. Names are checked against the VM list; the cause line is cut to 160 printable characters.
- Hardware push gating: while the agent's last `POST /v1/reports/alive` is under 3 minutes old AND carries mode `on`, the hardware monitor does not push ORDINARY alert-level findings; it always pushes `critical` findings and A1/A1b/A2 actions; with no fresh alive call it pushes exactly as today. The guard's pushes are unchanged.
- Triage: in `on`, once per report at open (and once more at close only if a new duty or fingerprint joined after the first run); in `observe`/`off`, exactly as today.
- `AGENT_REPORTS` default `observe`; `observe` writes, shows and logs reports (lines marked `(observe)`) and changes nothing else.
- Facts are built in code from broker-composed text only; the model's cause is at most three lines, labelled "probably", shown apart from the facts and fact-checked (ambition 2); the model never adds facts. Guest text: `scrubCut`, rendered as text, never in MCP replies beyond lengths.
- Project rules (AGENTS.md): no site values in tracked files (fixtures: `lab-a`…, RFC 5737 addresses, `02:00:00:00:00:xx`); secrets never appear; British English comments; never import `broker/broker.ts` outside `--selftest`; console files are served without sign-in.

## Review Focus

1. A storm of 50+ alerts in one minute (a host power-on): one report, bounded memory (per-report item cap 200, extras counted not kept), one push.
2. The agent restarts mid-episode: the state file restores open reports; no duplicate open LOG line or push (idempotent by report id and a `logged`/`pushed` record).
3. The broker is unreachable while a report closes: the report still closes with what facts it has, marked "facts incomplete", and the LOG line is retried until written (bounded retries, then noted).
4. The model times out or answers rubbish: the report is complete without a cause ("cause: none (model did not answer)"); fact-check drops every unverifiable line.
5. Clock and ordering: items arriving out of order or with timestamps in the future are placed by arrival, never open a report "in the past" more than the gap.

---

### Task 1: Report engine (`reports.ts`)

**Files:**
- Create: `projects/management-agent/agent/src/reports.ts`
- Test: `projects/management-agent/agent/tests/reports-test.ts`

**Interfaces:**
- Consumes: `FeedItem` (duties.ts); `Window`, `stillWrong` (incidents.ts).
- Produces:
  - `type ReportKind = "serious" | "standard" | "maintenance"`; `type ReportStatus = "open" | "closed" | "needs-you"`
  - `type ReportItem = { at: string; duty: string; level: "alert" | "recovered" | "info"; text: string; scope?: string; fp?: string }`
  - `type Report = { id: string; kind: ReportKind; status: ReportStatus; scope: "host" | string[]; opened: number; lastItem: number; closed: number | null; items: ReportItem[]; dropped: number; links: string[]; serious?: SeriousEvent; windowId?: string; pushed: { open?: number; close?: number; stillOpen?: number }; logged: { open?: number; close?: number }; triage: { runs: number; fpsAtLast: string[] }; facts?: unknown; insight?: unknown; cause?: string[] }`
  - `type SeriousEvent = { kind: "a1" | "a2" | "containment" | "plan-failed" | "host-silent" | "hw-critical" | "breaker"; key: string; at: number; scope: "host" | string[]; pushedByBroker: boolean }`
  - `type ReportsState = { version: 1; reports: Report[] }`; `emptyReports(): ReportsState`
  - `isSerious(item: FeedItem): SeriousEvent | null` (feed-item serious events: hardware critical, guard containment, autopilot breaker; the others come from `seriousFromBroker`)
  - `seriousFromBroker(plans: PlanView[] | undefined, hardware: unknown, since: number): SeriousEvent[]` (failed plans with `job.finished` after `since`; open A1/A2 records; hung-host finding)
  - `reportStep(state: ReportsState, input: { items: readonly FeedItem[]; serious: readonly SeriousEvent[]; windows: readonly Window[]; ledger: Parameters<typeof stillWrong>[1]; status: Record<string, { ok: boolean }> }, now: number): { state: ReportsState; actions: ReportAction[] }`
  - `type ReportAction = { kind: "opened" | "joined" | "closed" | "needs-you" | "push-open" | "push-close" | "push-still-open" | "log-open" | "log-close" | "triage"; id: string }`
  - `loadReports(file: string, log: (m: string) => void): ReportsState`; `saveReports(file: string, s: ReportsState): void` (same atomic write and 0600 as `incidents.ts`)
  - constants `EPISODE_GAP_MS = 15*60e3`, `CLEAR_MS = 10*60e3`, `STANDARD_PUSH_DELAY_MS = 5*60e3`, `NEEDS_YOU_MS = 24*3600e3`, `KEEP_REPORTS_MS = 90*24*3600e3`, `MAX_REPORTS = 500`, `ITEMS_MAX = 200`

- [ ] **Step 1: Write the failing tests** in `reports-test.ts` (node:assert, same harness style as `incidents-test.ts`), each with fixture names only:
  - `storm`: 50 alert items over 20 minutes from hardware, guard, logs, autopilot (scopes host, lab-a, lab-b) → exactly one `standard` report, 50 items kept (cap not hit), one `opened`, one `log-open`; `push-open` only at the first step ≥ opened+5 min while still open.
  - `gap`: alert at T, next at T+16 min → two reports; at T+14 min → one.
  - `serious-own`: a standard report open; an `isSerious` hardware-critical item arrives → a second report of kind `serious`, both `links` set to each other; `push-open` for the serious one is suppressed when `pushedByBroker` is true.
  - `lesser-joins-serious`: serious open, then a logs alert on lab-a → joins the serious report.
  - `close`: all items' duties `status.ok === true` and nothing new for 10 min → `closed`, `log-close`, `push-close`; a standard report closed within 5 min of opening emits no `push-open` and no `push-close` (Mac only: the wiring sees `pushed.open` absent).
  - `maintenance`: a Window with folded items and `to` set → a `maintenance` report; alerts within 10 min after `to` join it; never any push action; if the window's recovery found items still wrong (`stillWrong` true) at to+10 min the report becomes `standard`.
  - `needs-you`: an item whose duty stays not ok for 24 h → `needs-you` once, `push-still-open` once.
  - `restart-idempotent`: `saveReports`/`loadReports` round trip in the middle of an episode, then the same items again → no second `opened`/`log-open`/`push-open`.
  - `future-and-order` (Review Focus 5): items with `at` 2 h in the future or out of order are placed by step time; no report opens earlier than `now - EPISODE_GAP_MS`.
  - `bounded` (Review Focus 1): 300 items in one step → `items.length === 200`, `dropped === 100`.
  - `keep`: closed reports older than 90 days dropped; with 600 reports the oldest closed go first; open ones never dropped.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/reports-test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** `reports.ts` with the interfaces above. Recovered items attach to the report holding an alert with the same `fp` (else the newest open report with overlapping scope) and never open a report; info items are ignored except those `isSerious` recognises.
- [ ] **Step 4: Run** the test → PASS; also `incidents-test.ts`, `incidents-wire-test.ts` unchanged → PASS.
- [ ] **Step 5: Commit** `agent: report engine (episodes, serious/standard/maintenance, close and push timing)`.

### Task 2: Facts builder (`reports-facts.ts`)

**Files:**
- Create: `projects/management-agent/agent/src/reports-facts.ts`
- Test: `projects/management-agent/agent/tests/reports-facts-test.ts`

**Interfaces:**
- Consumes: `Report` (Task 1); broker reads through an injected `get(path: string): Promise<unknown>` (the wiring passes the existing `brokerGet`).
- Produces:
  - `type Facts = { span: { from: string; to: string }; complete: boolean; missing: string[]; plans: { id: string; verb: string; status: string; at: string; vm?: string }[]; actions: { at: string; source: "autopilot" | "guard" | "hardware"; text: string }[]; iloLines: { at: string; log: "IML" | "IEL"; text: string }[]; temps: { series: string; min: number; max: number; points: [number, number][] }[]; outages: { vm: string; from: string; to: string | null; minutes: number; cls: string; cause: string }[]; guestsDown: { vm: string; minutes: number }[] }`
  - `buildFacts(report: Report, get: (path: string) => Promise<unknown>, now: number, timeoutMs?: number): Promise<Facts>` — reads `/v1/plans`, `/v1/autopilot`, `/v1/guard`, `/v1/hardware`, `/v1/metrics?series=hw.cpu1,hw.cpu2,hw.inlet,hw.ctrl.slot&from=…&to=…&points=120`, `/v1/availability/outages?from=…&to=…`; span = opened−5 min … (closed ?? now)+5 min; each read bounded (default 8 s); a failed read adds its name to `missing` and sets `complete=false`; every text field passes `scrubCut` and is ≤ 300 chars.
- [ ] **Step 1: Write the failing tests** with a fake `get` returning fixture JSON in the shapes the broker serves (copy shapes from `broker/broker.ts` route functions; fixture names only): `all-sources` (each section filled, outages filtered to scope and span, `guestsDown` summed per VM), `one-source-down` (Review Focus 3: hardware throws → `complete=false`, `missing=["hardware"]`, the rest filled), `slow-source` (a `get` that never resolves → returns within timeout with it missing), `scope-filter` (a VM report keeps only its VMs' outages; a host report keeps all), `text-bounds` (a 5 kB text is cut to 300 and control characters replaced).
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/reports-facts-test.ts` → FAIL.
- [ ] **Step 3: Implement** `buildFacts`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `agent: incident report facts from broker routes (bounded, partial when a source fails)`.

### Task 3: Insight (`reports-insight.ts`) — the ambitions

**Files:**
- Create: `projects/management-agent/agent/src/reports-insight.ts`
- Test: `projects/management-agent/agent/tests/reports-insight-test.ts`

**Interfaces:**
- Consumes: `Report`, `ReportsState` (Task 1); `Facts` (Task 2).
- Produces:
  - `type Memory = { seen: number; last?: { id: string; at: string; minutes: number; cause?: string; resolvedBy: "plan" | "autopilot" | "itself" | "unknown" }; knownPattern: boolean }`
  - `episodeMemory(report: Report, past: readonly Report[]): Memory` — match on the fingerprint set (Jaccard ≥ 0.5 of `fp`s, at least one shared); `knownPattern` when ≥ 3 past matches all closed by `itself`, none with guests down, none serious.
  - `type TrackRecord = { verb: string; ok: number; of: number }`
  - `nextStep(report: Report, past: readonly Report[], facts: Facts): { line: string; verb?: string; record?: TrackRecord } | null` — only verbs already in the broker's plan verbs (`rb_restart_service`, `vm_clean_reboot`, `rb_patch`, `patch_vm`, `host_guests_up`, …: take the list from `broker/plans.ts` at implementation time); the record counts past reports with the same fingerprint set where a plan of that verb ran in the span and the report then closed.
  - `checkCause(lines: readonly string[], report: Report, facts: Facts, vms: readonly string[]): { kept: string[]; dropped: { line: string; why: string }[] }` — max 3 lines, each ≤ 200 chars; drop a line naming a VM (from `vms`) outside the report scope, a plan id not in `facts.plans`, a duty not among the items, or an HH:MM time outside the span ±5 min; also drop lines that contain no letters or exceed limits.
  - `spokenLine(report: Report, facts: Facts, memory: Memory): string` — one sentence < 25 words, no VM names other than those in scope, no guest text, e.g. "Host incident closed after 22 minutes: fans and sensors after power-on, two guests down, seen before."
- [ ] **Step 1: Write the failing tests:** memory (`seen` counts, `last` picks newest, `knownPattern` true after 3 self-closing matches, false when one had guests down); next step (record "3 of 3" from fixtures; no verb outside the list); `checkCause` each drop reason plus a clean line kept, and Review Focus 4 (`["", "x".repeat(5000), "\u0007"]` → all dropped); `spokenLine` word count < 25 for a 50-item fixture.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/reports-insight-test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `agent: incident report insight (episode memory, next-step track record, cause fact-check, spoken line)`.

### Task 4: Broker additions (LOG route, alive gate, push titles)

**Files:**
- Modify: `projects/management-agent/broker/broker.ts` (POST routes, `notifyAlert` allow-list), `projects/management-agent/broker/hardware.ts` (push gating at the push loop, ~880-905)
- Create: `projects/management-agent/broker/reports-wire.ts` (validation and the LOG line builders, pure)
- Test: `projects/management-agent/broker/reports-selftest.ts` (called from `broker.ts --selftest` like the other self-tests)

**Interfaces:**
- Produces:
  - `POST /v1/reports/log` body `{ id: string, shape: "open" | "close", kind, scope: "host" | string[], firstDuty?, minutes?, alerts?, guestsDown?: { vm: string; minutes: number }[], cause?: string, observe: boolean }` → writes exactly one LOG.md line through the broker's existing LOG appender (author "agent"); `id` `^r-[a-z0-9]{6,24}$`; VM names must be in the current VM list (else replaced by "a VM"); duty `^[a-z-]{2,20}$`; cause cut to 160 printable; returns `{ written: true }` and is idempotent per `(id, shape)` (a second call returns `{ written: false, already: true }`).
  - `POST /v1/reports/alive` body `{ mode: "on" | "observe" | "off" }` → stores `{ at, mode }` in memory; `reportsGateActive(now): boolean` (true when `at` < 3 min old and `mode === "on"`) exported for hardware.ts through its existing deps object.
  - `notifyAlert` accepts the four titles in Global Constraints with the fixed body.
  - hardware.ts: in the push loop, a finding at level `alert` (not `critical`, not an A1/A1b/A2 action) is not pushed while `deps.reportsGateActive(now)`; its `S.active` bookkeeping is unchanged (so it is not pushed later just because the gate closed).
- [ ] **Step 1: Write the failing self-test cases:** LOG line exact text for both shapes and the `(observe)` suffix; an unknown VM replaced; a 500-char cause cut to 160; idempotency per (id, shape); bad id → 400; alive gate true at 2:59 and false at 3:01 and false with mode observe; hardware: an ordinary alert finding not pushed while the gate is active, pushed when inactive; a critical finding and an A1 action pushed while active; four push titles accepted, a fifth refused.
- [ ] **Step 2: Run** `cd projects/management-agent/broker && node broker.ts --selftest` → the new checks FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the self-test → `SELFTEST PASS`.
- [ ] **Step 5: Commit** `broker: incident report LOG route, reports alive gate for ordinary hardware pushes, report push titles`.

### Task 5: Wiring in the agent (`main.ts`, `reports-wire.ts`)

**Files:**
- Create: `projects/management-agent/agent/src/reports-wire.ts` (mode parsing, the step around I/O, cause from triage, pure where possible)
- Modify: `projects/management-agent/agent/src/main.ts` (duty loop: after `incidentStep`), `projects/management-agent/agent/src/duties.ts` (`notifyBody` callers only if needed), `projects/management-agent/agent/model.conf` comment line for `AGENT_REPORTS` (the file is local; add the key to the template `model.conf` documentation in `PHASE*`/AGENTS only if one exists)
- Test: `projects/management-agent/agent/tests/reports-wire-test.ts`

**Interfaces:**
- Consumes: Tasks 1-4.
- Produces:
  - `type ReportsMode = "off" | "observe" | "on"`; `reportsMode(v: string | undefined): ReportsMode` (default observe; unknown → observe with a log line)
  - `reportsTick(deps: { state: ReportsState; mode: ReportsMode; items: FeedItem[]; windows: Window[]; ledger; status; get; post; vms: () => Promise<string[]>; askTriage: (r: Report) => Promise<string[] | null>; notifyMac: (title: string) => void; log: (m: string) => void }, now: number): Promise<ReportsState>` — runs `reportStep`, executes actions: `log-open`/`log-close` via `post("reports/log", …)` (retry on later ticks until `logged` is set; after 10 failures note once and stop); `push-*` via `post("notify", …)` only in `on` (in observe: nothing; a standard report closed before its push delay → `notifyMac`); `triage` via `askTriage` only in `on` (in observe the existing triage runs as today); on close: `buildFacts`, `episodeMemory`, `nextStep`, `checkCause` on the triage cause, `spokenLine`, stored on the report; knownPattern standard reports skip `push-open`/`push-close`.
  - `selectForTriageWithReports(mode: ReportsMode, items, reports): FeedItem[]` — in `on`, only the first items of a newly opened report (and none for joins); otherwise the existing selection unchanged.
  - main.ts: every minute in `on`, `post("reports/alive", { mode })`; state file `/data/reports.json`.
- [ ] **Step 1: Write the failing tests** with fake deps: observe never calls `notify` or `askTriage` and writes LOG lines with `observe: true`; on calls `notify` with `incident open: host` once after 5 min for a standard report, never for a known pattern, and `askTriage` once per report; broker down during close (Review Focus 3) → report closed with `facts.complete=false`, LOG retried next tick and written once; triage returns null (Review Focus 4) → `cause: []`, LOG line says `cause (probably): none`; restart (Review Focus 2) → no duplicate LOG or push across a save/load; a replay of a 2026-12-11-style power-on feed fixture (≈20 items, 19:18-19:38, fixture names) → one report, one open push in `on`, one LOG open + one LOG close.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/reports-wire-test.ts` → FAIL.
- [ ] **Step 3: Implement** `reports-wire.ts` and wire `main.ts` (status line "reports: observe|on|off" in `agent_status` like incidents).
- [ ] **Step 4: Run** reports-wire, incidents, incidents-wire, duties, triage-open, tools, cli tests → PASS.
- [ ] **Step 5: Commit** `agent: incident reports wired in (AGENT_REPORTS observe|on|off, per-report triage and pushes in on)`.

### Task 6: Surfaces: console Reports view with timeline, MCP, CLI

**Files:**
- Modify: `projects/management-agent/agent/src/ui.ts` (`/api/view/reports`, `/api/view/report/<id>`), `projects/management-agent/agent/src/mcp.ts` (`agent_reports`), `projects/management-agent/agent/cli.ts` (`reports [ID]`), `projects/management-agent/agent/web/panels.js` (Watch tab: Reports list and report view), `projects/management-agent/agent/web/app.css`
- Create: `projects/management-agent/agent/web/timeline.js` (swimlane SVG, pure function `timelineSvg(report, facts, opts) -> SVGElement`, DOM built with `createElementNS` and `textContent` only)
- Modify (tests): `projects/management-agent/agent/web-dev/fixtures.js`, `mock-api.js`, `mock-shim.js`, `ui-test.mjs`; `projects/management-agent/agent/tests/cli-test.ts`, `tools-test.ts`

**Interfaces:**
- Consumes: `ReportsState`, `Report`, `Facts`, `Memory` (Tasks 1-3; the views serve them from the wiring's state).
- Produces:
  - `/api/view/reports` → `{ mode, reports: { id, kind, status, scope, opened, closed, alerts, guestsDown, spoken, knownPattern }[] }` (newest first, open first; 50 max); `/api/view/report/<id>` → the full report with facts, memory, next step, kept and dropped cause lines.
  - MCP `agent_reports` `{ id? }`: the list, or one report with facts as counts/times/names and cause lines; guest-derived text only as lengths.
  - CLI `reports [ID]` prints the list or one report (facts, then "cause (probably)").
  - Console: Watch tab section `| REPORTS` (list rows: status dot, kind, scope, opened `2026.12.12 19:18`, minutes, alerts, guests down; known pattern marked); clicking a row opens the report view: header, spoken line, timeline figure (`[ FIG. 1 ]` caption), facts tables, then the cause block labelled `CAUSE (PROBABLY)` with dropped lines counted, then memory and next step (a "propose" button only when `verb` is set: it opens the existing ask flow prefilled, never approves).
  - Timeline: x = span; rows: host, then each VM in scope; marks: alert (warning text colour), recovery (success), plan (ink bar from start to end), autopilot/guard/hardware actions (ink tick), outages (error-text bar, planned hatched), temperature trace on the host row (grey line, one lime highlight for the hottest series per house style). Uses the console's existing tokens; no new colours.
- [ ] **Step 1: Write the failing UI checks** in `ui-test.mjs`: Reports list renders fixture rows in both themes; a report view renders the timeline with one row per VM in scope plus host; a fixture cause line containing `<b>x</b>` renders as text; dropped-lines count shown; the house-style audit (existing checks) passes on the new view; the propose button absent when no verb. CLI and tools tests: `reports` output and `agent_reports` reply contain no guest text beyond lengths.
- [ ] **Step 2: Run** `node projects/management-agent/agent/web-dev/build-mockup.mjs <tmp>/m.html && node projects/management-agent/agent/web-dev/ui-test.mjs <tmp>/m.html` → new checks FAIL.
- [ ] **Step 3: Implement** the views, MCP, CLI, `timeline.js`, CSS.
- [ ] **Step 4: Run** ui-test, scene3d-test, scene3d-layout-test, cli, tools tests, `.githooks/pre-commit --all` → PASS.
- [ ] **Step 5: Commit** `console, MCP, CLI: incident reports (list, report view with swimlane timeline)`.
