# Daily and weekly digest with capacity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (with the spec's Ambitions 1-7) A daily and weekly digest (facts in code, model summary checked, spoken line in code) with capacity figures from a
new broker endpoint, shown in a console Digest tab, `agent_digest` and `cli.ts digest`.

**Architecture:** The broker gains a pure capacity module (`broker/capacity.ts`) served read-only at `GET /v1/capacity`,
an hourly `sr.<uuid>.used` series and `from`/`to` filters on `/v1/plans` and `/v1/log`. The agent gains a pure digest
builder (`agent/src/digest.ts`) and its wiring (`agent/src/digest-wire.ts`: sources, 09:00 schedule, storage, last-looked,
model summary); the surfaces (console, MCP, CLI) read the stored digest or build the live one.

**Tech Stack:** Node (TypeScript run directly, no build step), SQLite via the broker's metrics store, vanilla ES modules
in the console, Intersect vendored CSS.

**Spec:** `docs/superpowers/specs/2026-12-12-digest-capacity-design.md` (approved 2026-12-12, with its "Rulings after the
builder check" section, which binds).

## Global Constraints

- `AGENTS.md` binds every task: no site values (IPs, MACs, VM names, domain, user names) in tracked files; fixtures use RFC 5737
  addresses and `02:00:00:00:00:xx` MACs; secrets never printed; never `--no-verify`; never push.
- **NEVER import `projects/management-agent/broker/broker.ts` or run `node broker.ts` except `node broker.ts --selftest`**:
  importing it starts a live broker against the live state. Test exported helpers through the self-test or by importing the
  smaller module that defines them. The same goes for `agent/src/main.ts` (it starts the agent).
- Work only in your own git worktree; never in the live folder `/Users/zombie.pilot/Development/AI/xcp-ng-manager`.
- Not pushed, ever: no phone push, no Mac notification, no LOG.md line for a digest.
- No kWh: watts slot `{ "meter": null, "why": "no meter: iLO reports 0 W" }` unless `hw.psu.watts` has non-zero points.
- Daily digest = the 24 h to 09:00 local; weekly = the 7 days to Monday 09:00; local = the container's `TZ` (Europe/London).
- Spoken line: one sentence, fewer than 40 words, fixed words, counts and `DUTY_WORDS` duty names only; never a VM name or item text.
- Model summary: at most 4 lines, scheduled digests only, 60 s limit; each line fact-checked (names and numbers must be in the facts).
- MCP returns summary lines as lengths only.
- Storage: `/data/digests/daily/YYYY-MM-DD.json` (90 days), `/data/digests/weekly/YYYY-Www.json` (104 weeks).
- Live "since" window clamped to 30 days; a change with no earlier data is null with the note "no earlier data".
- Off switch `AGENT_DIGEST=off` in `model.conf` (default on); capacity off with the existing `METRICS_OFF=1` (503 "metrics off").
- British English in prose and comments; 24-hour times; comment the why of non-obvious code.

## Review Focus

1. Summer-time change at 09:00 (last Sunday of March / October): exactly one daily digest per local date, never two or none
   — test in Task 4.
2. XO unreadable: `/v1/capacity` still answers the metrics parts, with RAM/vCPU fields null and a reason — test in Task 1/2.
3. A quiet day (no incidents, no changes): the digest says so in one line per section and the spoken line reads naturally
   ("Since yesterday: no incidents; nothing waiting; backups fine.") — test in Task 3.
4. Agent down across Monday 09:00 or several days: on start it builds only the latest missed daily and weekly digest — test in Task 4.
5. The first 3 days after deploy: storage forecast "not enough history" for every SR, no division by zero, no negative days —
   test in Task 1.

---

### Task 1: Capacity maths (broker, pure)

**Files:**
- Create: `projects/management-agent/broker/capacity.ts`
- Create: `projects/management-agent/broker/capacity-selftest.ts` (run from the broker self-test, like `availability-selftest.ts`)
- Modify: `projects/management-agent/broker/broker.ts` (self-test list only: call the new self-test)

**Interfaces:**
- Produces:
  - `type Series = { at: number; value: number }[]`
  - `tempStats(cur: Series, prev: Series): { min: number|null; max: number|null; mean: number|null; prev_mean: number|null; change: number|null; note?: "no earlier data" }`
  - `storageForecast(samples: Series, sizeBytes: number, now: number): { growth_per_day: number|null; days_to_full: number|null; note?: "not enough history" | "shrinking or flat" }` (least squares over the last 7 days; fewer than 3 days of samples → "not enough history"; growth ≤ 0 → days_to_full null, "shrinking or flat")
  - `hostCpuP95(vmCpu: { vcpus: number; series: Series }[], hostThreads: number): number|null` (per timestamp: sum of cpu × vcpus / hostThreads, then p95)
  - `ramHeadroom(host: { total_gib: number; used_gib: number } | null, vms: { memory_gib: number; mean_used_mib: number|null }[] | null): { total_gib; configured_gib; measured_gib; headroom_gib } | { why: string }`
  - `wattsSlot(watts: Series): { meter: number|null; why?: string }`
  - `buildCapacity(input: CapacityInput, now: number): Capacity` assembling the above into `{ version: 1, from, to, temperature: {inlet,cpu1,cpu2,ctrl}, ram, vcpu: { host_threads, vm_vcpus, ratio, cpu_p95 }, storage: [{ name, uuid, size_gib, used_gib, used_pct, allocated_gib, forecast }], watts }`

- [ ] **Step 1: Write failing self-test cases** in `capacity-selftest.ts`: temp stats with and without a previous window
  (`change === null && note === "no earlier data"`); forecast with 2 days of samples → "not enough history"; 7 days rising
  1 GiB/day on a 100 GiB SR at 50 GiB used → `days_to_full` 50 ± 0.5; flat → null + "shrinking or flat"; cpu p95 of two VMs
  (2 and 4 vCPUs) on 8 threads; ram headroom with host null → `{ why }`; watts all zero → `{ meter: null, why: "no meter: iLO reports 0 W" }`.
- [ ] **Step 2: Run** `cd projects/management-agent/broker && node broker.ts --selftest` — expected FAIL on the new cases.
- [ ] **Step 3: Implement** `capacity.ts` (pure, no I/O, no imports from broker.ts).
- [ ] **Step 4: Run** the self-test — expected `SELFTEST PASS`.
- [ ] **Step 5: Commit** `broker: capacity maths for the digest (roadmap 2.8)`.

### Task 2: Capacity wiring (broker)

**Files:**
- Modify: `projects/management-agent/broker/metrics-wire.ts` (hourly `sr.<uuid>.used` = `physical_used_gib` in bytes, from the
  broker's SR read; series class keeps 400-day rollups like hardware)
- Modify: `projects/management-agent/broker/broker.ts` (route `GET /v1/capacity?from&to`, default last 24 h, 60 s cache per
  window key; `from`/`to` (ISO) filters on `/v1/plans` and `/v1/log`; add `/v1/capacity` to `ROUTE_PATHS`)
- Test: `capacity-selftest.ts`, `metrics-selftest.ts`

**Interfaces:**
- Consumes: Task 1's `buildCapacity`.
- Produces: `GET /v1/capacity` → Task 1's `Capacity` JSON; 503 `{ error: "metrics off" }` under `METRICS_OFF=1`; with XO
  unreadable, `ram` and `vcpu` carry `{ why }` and the rest answers. `/v1/plans?from=ISO&to=ISO` and `/v1/log?from=ISO&to=ISO`
  filter by time and add `truncated_before: ISO|null` when the store does not reach back to `from`.

- [ ] **Step 1: Failing self-test cases**: the SR sample is written once per hour (not per 60 s tick) and only from the
  collector; the capacity route reads metrics through the read-only path (no write handle); `METRICS_OFF` → 503; XO failure →
  partial answer; plans filter excludes out-of-window plans and sets `truncated_before`.
- [ ] **Step 2: Run** the self-test — expected FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node broker.ts --selftest` — `SELFTEST PASS`; parse every touched file with `module.stripTypeScriptTypes`.
- [ ] **Step 5: Commit** `broker: /v1/capacity, hourly SR usage series, time filters on plans and log`.

### Task 3: Digest builder (agent, pure)

**Files:**
- Create: `projects/management-agent/agent/src/digest.ts`
- Create: `projects/management-agent/agent/tests/digest-test.ts`

**Interfaces:**
- Consumes: `DUTY_WORDS` and the cause-line checker from `agent/src/reports-insight.ts` (export what is needed; do not copy).
- Produces:
  - `type DigestKind = "daily" | "weekly" | "since"`
  - `type DigestSources = { reports; plans; patch; autopilot; guard; waiting; heldPlans; ledgerOpen; dutiesNotOk; availability; arcGaps; backups; capacity; due: { patchDay; firmware; xoUpdates; sandboxesExpiring; inventory } }` — each field either its data or `{ unreadable: string }`
  - `buildDigest(kind: DigestKind, from: number, to: number, src: DigestSources): Digest` → `{ version: 1, kind, from, to, built, headline: { incidents_opened, incidents_closed, serious, approvals_waiting, due_soon }, sections: { incidents, changes, waiting, guests, backups, capacity, coming_up } (each { lines: string[]; note?: string }), spoken: string, summary: { lines: string[]; dropped: { count: number; reasons: string[] } } | null }`
  - `spokenDigestLine(d: Digest): string`
  - `checkSummary(lines: unknown, d: Digest): { kept: string[]; dropped: { count; reasons } }`
  - `summaryPrompt(d: Digest): string` (facts only, no guest text)

- [ ] **Step 1: Failing tests** in `digest-test.ts`: sections in the spec's order from a full fixture; an unreadable source
  gives its section one line naming the source and the rest still builds; a quiet day gives one line per section and
  `spoken === "Since yesterday: no incidents; nothing waiting; backups fine."` (daily wording; weekly "This week: …", since
  "Since you last looked: …"); spoken line < 40 words and contains no VM name from the fixture; `checkSummary` drops a line
  naming a VM not in the facts and one with a number not in the facts, keeps a correct one, caps at 4; incident lines carry
  no cause text.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/digest-test.ts` — FAIL.
- [ ] **Step 3: Implement** `digest.ts` (pure).
- [ ] **Step 4: Run** — PASS; also `reports-test.ts` and `reports-wire-test.ts` still pass.
- [ ] **Step 5: Commit** `agent: digest builder (roadmap 2.4)`.

### Task 4: Digest wiring (agent)

**Files:**
- Create: `projects/management-agent/agent/src/digest-wire.ts`
- Create: `projects/management-agent/agent/tests/digest-wire-test.ts`
- Modify: `projects/management-agent/agent/src/main.ts` (start the digest timer after the duties; pass reports, ledger and duty
  state in-process; read `AGENT_DIGEST`)

**Interfaces:**
- Consumes: Task 3's `buildDigest`, `checkSummary`, `summaryPrompt`; Task 2's routes; the agent's broker client.
- Produces:
  - `createDigests(deps: { broker; reports(); ledger(); duties(); model(prompt): Promise<string[]>; now(); dir: string; tz?: string; log }) => { tick(): Promise<void>; latest(kind: "daily"|"weekly"): Digest|null; list(kind): string[]; get(kind, id): Digest|null; since(from?: number, who: "console"|"session"): Promise<Digest>; looked(who: "console"|"session", at: number): void; lastLooked(who): number|null }`
  - `digestMode(): "on" | "off"` from `AGENT_DIGEST`.

- [ ] **Step 1: Failing tests**: tick at 09:00 local builds the daily (and on Monday the weekly) once; a second tick in the
  same minute builds nothing; across the March and October clock changes exactly one daily per local date; started after
  3 missed days and a missed Monday builds only the latest daily and the latest weekly; retention removes the 91st daily and
  105th weekly file; `since()` clamps to 30 days with a note; `since()` uses `lastLooked(who)` else 24 h; model rejects or
  takes > 60 s → `summary: null`, digest stored; `since` never calls the model; `AGENT_DIGEST=off` → no files, `latest()` null.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/digest-wire-test.ts` — FAIL.
- [ ] **Step 3: Implement** (injected clock and directory; files written atomically: temp then rename).
- [ ] **Step 4: Run** — PASS; plus the agent suites `duties`, `reports-wire`, `incidents-wire`, `scheduler`.
- [ ] **Step 5: Commit** `agent: digest schedule, storage and since-last-looked`.

### Task 5: Surfaces (console, MCP, CLI) and docs

**Files:**
- Modify: `projects/management-agent/agent/src/ui.ts` (`GET /api/view/digest?kind=since|daily|weekly&id=…`, `GET /api/view/digests?kind=…`; opening `kind=since` records `looked("console")`)
- Create: `projects/management-agent/agent/web/digest.js`; Modify: `index.html`, `app.js`, `app.css` (Digest tab, next free key)
- Modify: `projects/management-agent/agent/src/mcp.ts` (`agent_digest` with `kind`, `since`; summary as line lengths; records `looked("session")`)
- Modify: `projects/management-agent/agent/cli.ts` (`digest [--weekly] [--since ISO]`)
- Modify: `projects/management-agent/agent/web-dev/build-mockup.mjs` fixture, `ui-test.mjs` checks
- Modify: `AGENTS.md` test table (rows for `digest`, `digest-wire`, `capacity`)
- Test: `tools-test.ts`, `cli-test.ts`, `ui-test.mjs`

**Interfaces:**
- Consumes: Task 4's `createDigests` object.

- [ ] **Step 1: Failing tests**: `agent_digest` returns facts and spoken line, summary as `[n, n, …]` lengths, and marks the
  session look; `cli.ts digest` prints sections in order; the console tab renders headline tiles, `| SECTION` blocks and the
  storage table under the production CSP, every label via `textContent`; the tab with `AGENT_DIGEST=off` reads "digest off".
- [ ] **Step 2: Run** the suites and `node projects/management-agent/agent/web-dev/build-mockup.mjs <out.html>` then
  `ui-test.mjs <out.html>` — FAIL on the new checks.
- [ ] **Step 3: Implement** in the Intersect style already used by the console (vendored `web/intersect/`).
- [ ] **Step 4: Run** all agent suites, `ui-test.mjs`, `scene3d-test.mjs`, `scene3d-layout-test.mjs`, `.githooks/pre-commit --all` — PASS.
- [ ] **Step 5: Commit** `agent: digest tab, agent_digest and cli digest`.

### Task 6: Ambitions (spec "Ambitions" 1-7)

**Files:**
- Create: `projects/management-agent/broker/anomaly.ts` + cases in `capacity-selftest.ts` (robust z-score per series against the
  same hour of day over 30 days from the hourly tier: median, MAD; |z| >= 3 for >= 2 consecutive hours); extend `/v1/capacity`
  with `unusual: [{ series, label, z, since, direction }]` (top 3) and `runway: { storage: [{ uuid, full_on|null }], vm_slots: { n, size_gib, bound: "ram"|"vcpu" }, thermal_margin: { sensor, margin_c, change_4w|null } }` (critical limits from the hardware monitor's thresholds)
- Create: `projects/management-agent/agent/src/digest-extra.ts` (handled-without-you counts, 12-week reliability trends, decisions
  due, new/open/resolved markers against the previous digest of the same kind, session "start here" list)
- Modify: `digest.ts` (sections `unusual`, `runway`, `handled`, `trends` (weekly only), `decisions`; `start_here` on kind since),
  `digest-wire.ts` (previous digest lookup; `decisions.json` read), `cli.ts` (`decision add <date> <text>|done <id>|list`),
  `web/digest.js` (unusual sparklines, runway lines, trends small multiples)
- Test: `capacity-selftest.ts`, `digest-test.ts`, `digest-wire-test.ts`, `cli-test.ts`, `ui-test.mjs`

**Interfaces:**
- Produces: `markLines(cur: Digest, prev: Digest|null): Digest` (each line `{ text, mark: "new"|"open"|"resolved" }`; resolved
  shown once); `startHere(d: Digest): string[]` (max 3, order: approval waiting, decision due, open serious report, unusual, due item);
  `handledWithoutYou(src): { autopilot_fixes, containments, reports_closed_unattended, triage_runs, retries, needed_you }`.

- [ ] **Step 1: Failing tests**: a series flat for 30 days then +4 MAD for 3 h is listed, for 1 h is not; a series with MAD 0
  never divides by zero; no history → no unusual entries ("nothing unusual"); runway storage date from Task 1's forecast;
  vm_slots uses the median running VM size and the tighter of RAM and vCPU (ratio cap 4:1); thermal margin null without
  thresholds; markers: same line in both → open, only in current → new, only in previous → resolved once then gone;
  `startHere` order and cap; decisions overdue first; `decision add` rejects a non-ISO date; spoken line still < 40 words.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** No guest text anywhere; labels for VM series come from the broker's VM names (local), never from guests.
- [ ] **Step 4: Run** the broker self-test, all agent suites, `ui-test.mjs` — PASS.
- [ ] **Step 5: Commit** `digest ambitions: unusual, runway, handled without you, trends, decisions, markers, start here`.
