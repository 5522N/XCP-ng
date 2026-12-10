# Metrics Store (Wave 1.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The broker keeps a history of the host's hardware readings and every VM's load (30 s for 48 h, 5-minute rollups for 400 days), with markers for plans, reboots, firmware and BIOS changes; the agent and the console can read it, and two trend rules watch it.

**Architecture:** A new broker module `metrics.ts` owns one SQLite file (`node:sqlite`, built into the Node the broker runs) in the broker's state folder. The hardware monitor's tick and a new 60 s per-VM collector write samples into it; plan, boot, firmware and BIOS changes write markers. `GET /v1/metrics` serves series and markers; the agent gets a `metrics_query` tool and a `metrics` view verb; the console's host tab gets sparklines and a trends chart drawn as SVG. Trend rules are pure functions evaluated after each hardware tick and start as `watch` findings (no push).

**Tech Stack:** Node (TypeScript run directly), `node:sqlite` `DatabaseSync`, plain ES modules and SVG in the console, the existing broker self-test and agent tests, headless-Chrome console tests.

**Spec:** `docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`, Wave 1 item 1.1 ("Metrics store … 30 s for 48 h, 5-min rollups for 400 days, ~20 MB/year; `GET /v1/metrics`; sparklines and a chart page with plan/reboot/BIOS markers; trend rules ('controller +10 C in 15 min')"; done when there are no ad-hoc sampler scripts in LOG and Optimal-vs-Increased cooling is readable off one chart).

## Global Constraints

- No site values in tracked files (addresses, MACs, domain, guest VM names, user names); fixtures use RFC 5737 ranges and `02:00:00:00:00:xx`; the pre-commit hook must pass (never `--no-verify`).
- The broker alone holds credentials; nothing new reads the Keychain except through the existing broker clients (XO, iLO, dom0).
- New automatic behaviour starts in observe: trend rules raise `watch` findings only (no push, no action).
- Guest and iLO text is data: series and marker labels rendered with `textContent`, never `innerHTML`; MCP/agent output holds numbers and fixed labels only.
- The metrics store must never stop or slow the hardware monitor: every write is fail-open (one log line per hour at most) and runs after the tick's own work.
- Retention: raw samples 48 h; 5-minute rollups (min, max, avg, count) 400 days. Size target about 20 MB/year.
- Off switch without a code change: `METRICS_OFF=1` in the broker LaunchAgent's environment (no collection, `/v1/metrics` answers `{off:true}`).
- British English in comments and prose; every touched file parsed with its real parser; broker self-test ends `SELFTEST PASS`; agent tests and console tests as in AGENTS.md.

## Review Focus

1. **Gaps** (broker restart, iLO unreachable, a stale sensor): a null reading is not stored; a gap longer than 3 sample intervals is returned as a break in the series, and the chart does not draw a line across it.
2. **Damaged or full store** (corrupt file, disk full, locked file): the hardware monitor keeps ticking, `/v1/metrics` answers `{error:"metrics store unavailable"}` and the console shows "no history", never a blank tab.
3. **Wide or reversed queries** (`from` after `to`, 400 days of raw): clamped, raw only within 48 h, at most 1,000 points per series (bucketed), answered in under 1 s.
4. **VMs renamed or destroyed**: series keyed by VM uuid, labelled by the current name; a destroyed VM's series ages out with retention and is never shown under another VM's name.
5. **Broker restart during a rollup**: rollups are idempotent (`INSERT OR REPLACE` per series and 5-minute bucket), so a rerun after a crash gives the same rows.

Each line has its test in the owning task below.

---

### Task 1: The store (`broker/metrics.ts`)

**Files:**
- Create: `projects/management-agent/broker/metrics.ts`, `projects/management-agent/broker/metrics-selftest.ts`
- Modify: `projects/management-agent/broker/broker.ts` (import and call `metricsSelftest(check)` beside the other module self-tests)

**Interfaces:**
- Produces:
  - `type Sample = { series: string; at: number /* ms */; value: number }`
  - `type Marker = { at: number; kind: "plan" | "boot" | "firmware" | "bios" | "broker" | "hardware"; label: string }`
  - `type SeriesOut = { name: string; step: "raw" | "5m"; points: [number, number | null][] }` (a `null` value marks a gap)
  - `function openMetrics(file: string, opts?: { now?: () => number; log?: (m: string) => void }): Metrics`
  - `interface Metrics { add(samples: Sample[]): void; mark(m: Marker): void; rollup(): void; prune(): void; query(q: { series: string[]; from: number; to: number; maxPoints?: number }): { series: SeriesOut[]; markers: Marker[] }; seriesNames(prefix?: string): string[]; ok(): boolean; close(): void }`
- Schema: `samples(series TEXT, at INTEGER, value REAL)` with index `(series, at)`; `rollups(series TEXT, bucket INTEGER, min REAL, max REAL, avg REAL, n INTEGER, PRIMARY KEY(series, bucket))`; `markers(at INTEGER, kind TEXT, label TEXT)`; WAL mode.

- [ ] **Step 1: Write the failing self-test checks in `metrics-selftest.ts`** (temp folder from `tmpdir()`, injected clock):
  - `metrics: add then query raw returns the points in order`
  - `metrics: a gap longer than 3 intervals comes back as a null point` (samples every 30 s, then none for 5 min)
  - `metrics: rollup makes min/max/avg/n per 5-min bucket and running it twice gives the same rows` (Review Focus 5)
  - `metrics: prune keeps raw 48 h and rollups 400 days` (clock advanced 49 h and 401 d)
  - `metrics: query beyond 48 h answers from rollups; maxPoints caps each series at 1,000` (Review Focus 3)
  - `metrics: from after to is swapped, not an error` (Review Focus 3)
  - `metrics: a corrupt file gives ok()=false, add/mark do not throw, query answers error` (write junk bytes into the file before opening; Review Focus 2)
  - `metrics: markers in range are returned with the series`
- [ ] **Step 2: Run** `cd projects/management-agent/broker && node broker.ts --selftest`; expected FAIL (module missing).
- [ ] **Step 3: Implement `openMetrics`** with `DatabaseSync`; every method catches its own errors (fail-open, log at most once an hour); `query` uses raw rows when `from` is within 48 h of now, rollup `avg` otherwise; buckets points to `maxPoints` (default 1,000) by averaging.
- [ ] **Step 4: Run the self-test**; expected `SELFTEST PASS`.
- [ ] **Step 5: Commit** `metrics store: SQLite history for the broker (raw 48 h, 5-min rollups 400 days, markers), fail-open; self-tests`.

### Task 2: Collection, markers and `GET /v1/metrics`

**Files:**
- Modify: `broker/hardware.ts` (after the tick's findings, hand the readings to a `d.metrics?.add(...)` callback; on the slow tick read the BIOS thermal setting), `broker/hw-rules.ts` (`parsePower` also keeps the consumed watts), `broker/broker.ts` (open the store at start unless `METRICS_OFF=1`; per-VM collector; markers; route; `ROUTE_PATHS`), `broker/plans.ts` (a marker when a plan reaches a final state), `broker/firmware.ts` (a marker when a component's `running` version changes)
- Test: `broker/metrics-selftest.ts`, `broker/hardware-selftest.ts`

**Interfaces:**
- Consumes: Task 1's `Metrics`.
- Produces: series names (fixed, documented in `metrics.ts`):
  - `hw.inlet`, `hw.cpu1`, `hw.cpu2` (sensors "01-Inlet Ambient", "02-CPU 1", "03-CPU 2"), `hw.ctrl` (from the controller slot sensor and, when fresh, `ctrl.tempC`), `hw.pcizone.max` (highest sensor matching `/PCI \d+ Zone/`), `hw.fan.<n>` (fan percentage by fan number), `hw.psu.watts`;
  - `vm.<uuid>.cpu`, `vm.<uuid>.mem_used_mib`, `vm.<uuid>.disk_read_bps`, `vm.<uuid>.disk_write_bps`, `vm.<uuid>.net_rx_bps`, `vm.<uuid>.net_tx_bps`.
- Produces: `GET /v1/metrics?series=<comma list or prefix*>&from=<ISO>&to=<ISO>&points=<n>` → `{ series: SeriesOut[], markers: Marker[], labels: Record<string,string> }` (labels map `vm.<uuid>` to the VM's current name); `GET /v1/metrics?list=1` → `{ names: string[] }`; with `METRICS_OFF=1` → `{ off: true }`.
- Markers: `plan` (label "<verb> <final status>"), `boot` (host `up_since` changed, label "host booted"), `firmware` (label "<component> <old> -> <new>"), `bios` (label "ThermalConfig <old> -> <new>", from `Systems/1/Bios/` on the slow tick), `broker` (label "broker started"), `hardware` (A1/A2 record opened).

- [ ] **Step 1: Write failing checks:**
  - `metrics wiring: a hardware tick fixture adds hw.inlet/cpu1/cpu2/ctrl/pcizone.max/fan.N and a stale sensor (c:null) adds nothing for it` (Review Focus 1)
  - `metrics wiring: parsePower keeps PowerConsumedWatts as hw.psu.watts` (fixture in `fixtures/hardware/`)
  - `metrics wiring: the per-VM collector turns an XO stats fixture into vm.<uuid>.* samples for every running VM, and skips halted ones`
  - `metrics wiring: a destroyed VM's series keeps its uuid and is labelled by uuid, never by another VM's name` (Review Focus 4)
  - `metrics wiring: plan done, firmware change, BIOS ThermalConfig change and host up_since change each add one marker; an unchanged value adds none`
  - `metrics wiring: a throwing store never stops the hardware tick` (stub `add` that throws; the tick's findings still come out; Review Focus 2)
  - `metrics wiring: /v1/metrics answers {off:true} with METRICS_OFF=1 and {error} when ok() is false`
- [ ] **Step 2: Run the self-test**; expected FAIL.
- [ ] **Step 3: Implement.** Per-VM collector every 60 s: running VMs from the VM list the monitor already reads; XO `vms/<uuid>/stats?granularity=seconds` through the existing client, averaged over the last minute with `metricsFromStats`; at most 4 requests at once; skipped while `patch.lock` is held. Rollup and prune every 5 minutes on the same timer. Read the BIOS setting with the iLO client already used by the monitor (read-only GET); treat its text as data (only the `ThermalConfig` value, cut to 40 characters, control characters removed). The path `Systems/1/Bios/` is not yet proven on this iLO 4: if it answers anything but a JSON object holding `ThermalConfig`, log once and make no `bios` markers (the deploy step checks it live).
- [ ] **Step 4: Run the self-test**; expected `SELFTEST PASS`.
- [ ] **Step 5: Commit** `metrics collection: hardware ticks, per-VM load every 60 s, plan/boot/firmware/BIOS markers, GET /v1/metrics (METRICS_OFF=1 to stop); self-tests`.

### Task 3: Trend rules (observe)

**Files:**
- Create: `broker/trend-rules.ts`
- Modify: `broker/hardware.ts` (evaluate after the tick, add the findings to the tick's findings), `broker/hardware-selftest.ts`

**Interfaces:**
- Consumes: `Metrics.query`.
- Produces: `function trendFindings(h: { ctrl: [number, number][]; inlet: [number, number][] }, now: number): { key: string; level: "watch"; text: string }[]`. Rules (fixed): `trend:ctrl` when the controller rose 10 °C or more within the last 15 minutes; `trend:inlet` when the inlet rose 5 °C or more within the last 15 minutes. Text: "controller +<n> C in <m> min" (whole numbers).

- [ ] **Step 1: Write failing checks:** `trend: controller 48 -> 59 C in 12 min gives trend:ctrl watch`; `trend: 48 -> 55 C gives nothing`; `trend: a rise across a gap (no samples for 10 min) gives nothing`; `trend: findings are watch only and never pushed` (stub push sender records nothing).
- [ ] **Step 2: Run**; expected FAIL.
- [ ] **Step 3: Implement** `trendFindings` (pure) and call it from the tick with the last 15 minutes of `hw.ctrl` and `hw.inlet` from the store (skipped when the store is not ok).
- [ ] **Step 4: Run**; expected `SELFTEST PASS`.
- [ ] **Step 5: Commit** `trend rules (observe): controller +10 C / inlet +5 C within 15 min as watch findings; self-tests`.

### Task 4: Agent tool and view verb

**Files:**
- Modify: `agent/src/skills.ts` (tool `metrics_query`, `compactMetrics`; one instruction line), `agent/src/main.ts` (add `metrics_query` to the investigation tool list), `agent/src/ui.ts` (`metrics` in `VIEW_VERBS`; `viewPath` passes `series`, `from`, `to`, `points`, `list` only, each validated)
- Test: `agent/tests/tools-test.ts`

**Interfaces:**
- Consumes: Task 2's `GET /v1/metrics`.
- Produces: tool `metrics_query({ series: string, hours: number })` (series = a name or a prefix ending `*`; hours 1-9600, default 6); `compactMetrics(raw)` returns per series `{ name, label, step, n, min, max, last, first_at, last_at }` plus at most 24 evenly spaced points and the markers in range (labels cut to 80 characters); view `/api/view/metrics?series=…&from=…&to=…&points=…`.

- [ ] **Step 1: Write failing tests:** `compactMetrics keeps min/max/last and at most 24 points`; `compactMetrics drops anything but numbers and the fixed fields`; `viewPath metrics refuses a series with characters outside [a-z0-9.*_-]` and `clamps points to 1000`; `the instruction text tells the model to quote values only from metrics_query, never estimate`.
- [ ] **Step 2: Run** `node projects/management-agent/agent/tests/tools-test.ts`; expected FAIL.
- [ ] **Step 3: Implement.** Instruction line (no backticks: the INSTRUCTIONS block is a template literal): "For temperatures, fan speeds, power or VM load over time use metrics_query and quote its numbers; never estimate a trend from one reading."
- [ ] **Step 4: Run all ten agent tests**; each exits 0.
- [ ] **Step 5: Commit** `agent: metrics_query tool and metrics view (validated parameters); tests`.

### Task 5: Console sparklines and the trends chart

**Files:**
- Create: `agent/web/metrics.js` (SVG drawing; `export function sparkline(points, opts)`, `export function chart(container, series, markers, range)`)
- Modify: `agent/web/panels.js` (sparklines beside each sensor and fan in `#hw`; a `#hw-trends` section with range buttons 6 h, 48 h, 30 d, 400 d and a series picker: hardware, or one VM), `agent/web/app.css` (classes only, no inline styles), `agent/web-dev/fixtures.js` and `mock-api.js` (a `metrics` fixture with a gap and markers), `agent/web-dev/build-mockup.mjs` (module list), `agent/web-dev/ui-test.mjs`

**Interfaces:**
- Consumes: Task 4's `metrics` view.

- [ ] **Step 1: Write failing ui-test checks:** `metrics: every sensor row in #hw has an svg sparkline`; `metrics: #hw-trends draws one path per series and breaks the path at a gap` (two `M` commands for a series with one gap; Review Focus 1); `metrics: markers render as labelled lines whose label is set as text`; `metrics: an error answer shows "no history", not an empty section` (Review Focus 2); `metrics: range buttons change the query's from` .
- [ ] **Step 2: Build the mock-up and run ui-test**; expected FAIL.
- [ ] **Step 3: Implement** with `document.createElementNS` only (no innerHTML), colours from the console's existing CSS variables, tabular numbers on axis labels.
- [ ] **Step 4: Run** `build-mockup.mjs`, `ui-test.mjs`, `scene3d-test.mjs`, `scene3d-layout-test.mjs`; all `ALL PASS`.
- [ ] **Step 5: Commit** `console: hardware sparklines and a trends chart with plan/boot/firmware/BIOS markers; ui tests`.

### Task 6: Deploy and prove (controller)

- [ ] Final whole-branch review, merge, broker self-test in the live checkout, check the ops lock, restart the broker, `up.sh`.
- [ ] After 15 minutes: `GET /v1/metrics?series=hw.*` holds about 30 points per series; the store file size is logged; per-VM series exist for every running VM.
- [ ] After 6 hours: the first rollups exist; the console chart shows the day with the deploy's `broker` marker.
- [ ] Records: LOG.md, CHANGES.md (undo: `METRICS_OFF=1` and delete the store file), CLAUDE.md "What is running", AGENTS.md test table if a new test file, the skill copy (`metrics_query` in the agent's tools).
- [ ] The cooling question: once a week of data exists, one chart of `hw.ctrl`, `hw.inlet` and `hw.fan.*` with the `bios` markers answers Optimal vs Increased Cooling.
