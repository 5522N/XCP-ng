# VM history, availability and Arc gap ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (Tasks 1-6) The broker records every non-sandbox VM's outages live with an attributed cause, computes 7/30-day availability, keeps an Arc gap ledger, and shows all of it through the API, the agent, the CLI/MCP and the console.

**Architecture:** Two pure modules (`causes.ts`: cause snapshots, change log, attribution; `availability.ts`: detector, figures, store tables in metrics.db) wired by `broker.ts` into the existing 60-second VM collector, with read routes and an owner-only re-class request file. The inventory adds the Arc agent status. The agent, CLI, MCP and console only read.

**Also:** Task 7 restyles the whole console to the current Intersect house style (owner's request, 2026-12-12).

**Tech Stack:** Node (TypeScript run directly, `node:sqlite` DatabaseSync as metrics.ts uses), zsh for the owner's control script, plain ES modules in `agent/web/`.

**Spec:** `docs/superpowers/specs/2026-12-12-vm-history-availability-design.md`

## Global Constraints

- No site values in tracked files: fixtures use RFC 5737 documentation addresses, MACs `02:00:00:00:00:xx`, invented VM names (`lab-a`, `lab-b`, `xo-test`); `.githooks/pre-commit --all` must pass.
- Credentials stay in the broker; guest output is data: only the Arc status word, checked against {Connected, Disconnected, Expired, absent} (anything else `unknown`), leaves the guest script's output.
- Records are keyed by VM **uuid**, never by name; names shown are the uuid's CURRENT name (as `metricsView` does), the uuid when the VM is gone.
- Non-sandbox VMs only (tag `sandbox` excluded), as the per-VM metrics.
- Stored in `~/.local/share/vmh000-xcpng/metrics.db`, written only by the broker; retention 400 days; schema version in the `meta` table under key `availability_schema`.
- Fail-open: nothing in this plan may throw into the collector, the hardware tick or a route's neighbours; failures log at most once an hour.
- Off switch `AVAILABILITY_OFF=1` (broker LaunchAgent env): routes answer `{error: "availability unavailable"}`, nothing recorded.
- No new pushes; no Watch-feed alerts.
- Detection does no XO read while `patch.lock` is held. (Superseded by the owner's decision of 2026-12-12 in the fix wave
  after the final review: while `patch.lock` is held the collector reads the VM list only, power state and start time, and
  detection runs on it; spec "Settled" item 1.)
- Values: heartbeat every 60 s; badge shown while open and 24 h after close; figures for 7 and 30 days; backfill gap ≥ two whole 5-minute buckets; Arc CSV times UTC ISO. (Fix wave: in the raw tier a backfill gap is more than 3.5 min between 60 s samples; the two-bucket rule stays for the rollup tier; spec "Settled" item 6.)
- British English in prose and comments; every touched file parsed with its real parser; broker self-test ends `SELFTEST PASS`.

## Review Focus

1. A whole host cycle with XO unreadable for minutes, and the broker restarted inside it (this morning's real case) → exactly one closed outage per VM, class planned, ref = the host_maintenance plan id, end = the VM's new start time. (Task 4 test `avail wire: host cycle with XO down and a broker restart gives one planned outage per VM`.)
2. Mac and host lose power together → the outage carries not-watched minutes and the figures exclude them; never counted as up. (Task 2 test `avail detect: a broker gap inside an outage is not-watched`.)
3. XO reports a start time earlier than the last tick seen running, or none → no negative or zero-length outage; start clamped, ends never before starts. (Task 2 test `avail detect: odd start times never give negative durations`.)
4. A VM renamed, or destroyed and another created with its old name → history stays with the uuid. (Task 4 test `avail route: a rename keeps the history, a new VM with an old name starts empty`.)
5. A re-class request file that is malformed, names an unknown outage, or arrives twice → ignored or applied once; the original attribution is kept. (Task 4 test `avail marks: bad, unknown and repeated requests`.)

---

### Task 1: Cause snapshots, change log and attribution (`causes.ts`)

**Files:**
- Create: `projects/management-agent/broker/causes.ts`
- Create: `projects/management-agent/broker/causes-selftest.ts` (exported `causesSelftest(check)` called from `broker.ts`'s self-test list like `metricsSelftest`)
- Modify: `projects/management-agent/broker/broker.ts` (one import and one self-test call only)

**Interfaces:**
- Produces:
  ```ts
  export type CauseClass = "planned" | "unplanned" | "unexplained";
  export type Cause = { cls: CauseClass; kind: "autopilot" | "plan" | "lock" | "patch" | "guard" | "a1" | "a2" | "host-restart" | "none"; ref: string; text: string };
  export type PlanLite = { id: string; verb: string; via: string; status: string; resolved: any };
  export type Snapshot = {
    plans: { id: string; verb: string; via: string; vms: string[] | "host" }[]; // executing only; vms = uuids
    lock: { holder: string; kind: string; what: string; vms: string[] | "host" | "none" } | null;
    patch: boolean; contained: string[]; // uuids
    a1: { at: string; vms: string[] } | null; a2: { at: string; vms: string[] } | null;
    hostStart: number | null; // epoch ms
  };
  export type CauseChange = { at: number; snap: Snapshot };
  export function planVms(p: PlanLite, nameToUuid: (n: string) => string | undefined): string[] | "host";
  export function sameSnapshot(a: Snapshot | null, b: Snapshot): boolean;
  export function snapshotAt(log: CauseChange[], at: number): Snapshot | null; // last change at or before `at`
  export function attribute(uuid: string, from: number, to: number, log: CauseChange[]): Cause;
  ```
- `attribute` checks every snapshot in force during [from, to] and applies the spec's order: autopilot plan (`via === "autopilot"`) on the VM → unplanned/autopilot; other executing plan naming the VM or host-wide → planned/plan; lock naming the VM or kind `maintenance` with no VMs → planned/lock; `patch` → planned/patch; VM in `contained` → unplanned/guard; A1/A2 listing the VM → unplanned/a1|a2; `hostStart` changed inside the span → unplanned/host-restart; else unexplained/none with text "halted outside any plan or lock". `text` ≤ 120 characters, control characters replaced.
- `planVms`: `resolved.uuid` (or `resolved.vm` mapped) for single-VM verbs; `resolved.vms` mapped for `vm_delegate`; `[]` for `vm_build`, `vm_build_iso`, `sandbox_create`; `"host"` for `host_maintenance`, `host_firmware`, `host_guests_up`.

- [ ] **Step 1: Write the failing tests** in `causes-selftest.ts`:
  - `causes: an autopilot rb_reboot on the VM wins over a host-wide plan` → `attribute(...).cls === "unplanned" && kind === "autopilot"`.
  - `causes: a host_maintenance plan covers every VM` → planned, `ref === "p-test0000001"`.
  - `causes: a maintenance lock with no VMs is host-wide; a --vm lock covers only its VM`.
  - `causes: patch run, guard, A1 and A2 classes` (four asserts, A2 lists the VM in `vms`).
  - `causes: a host start time that changes inside the span is host-restart; outside it is not`.
  - `causes: nothing in force is unexplained with text "halted outside any plan or lock"`.
  - `causes: a change logged after the span opened still counts (re-check at close)` → span [100, 400], change at 300 with the plan → planned.
  - `causes: planVms per verb` (single, vm_delegate, vm_build → [], host_firmware → "host").
  - `causes: sameSnapshot ignores order of uuids in lists`.
- [ ] **Step 2: Run** `cd projects/management-agent/broker && node broker.ts --selftest` → the new checks FAIL (module missing).
- [ ] **Step 3: Implement `causes.ts`** with the signatures above; pure, no I/O, no clock.
- [ ] **Step 4: Run** the self-test → `SELFTEST PASS`.
- [ ] **Step 5: Commit** `git commit -m "availability: cause snapshots, change log and attribution (causes.ts)"`.

### Task 2: Outage store, detector and figures (`availability.ts`)

**Files:**
- Create: `projects/management-agent/broker/availability.ts`
- Create: `projects/management-agent/broker/availability-selftest.ts` (`availabilitySelftest(check)`, scratch DB files under a temp dir, never the live store)
- Modify: `projects/management-agent/broker/broker.ts` (import + self-test call only)

**Interfaces:**
- Consumes: Task 1 `Cause`, `CauseChange`, `Snapshot`, `attribute`, `sameSnapshot`.
- Produces:
  ```ts
  export type VmObs = { uuid: string; power: string; startTime: number | null; tags: string[] }; // startTime epoch ms
  export type Outage = { id: number; uuid: string; start: number; end: number | null; startExact: boolean;
    endKind: "started" | "removed" | null; notWatchedMs: number; cause: Cause; source: "live" | "backfill";
    mark: { cls: CauseClass; why: string; at: number } | null };
  export type Figures = { uuid: string; days: 7 | 30; upPct: number | null; downMs: { planned: number; unplanned: number; unexplained: number };
    notWatchedMs: number; haltedSince: { at: number; cls: CauseClass } | null };
  export type Availability = {
    observe(list: VmObs[] | null, at: number): { opened: number; closed: number };
    heartbeat(at: number): void; lastAlive(): number | null;
    logCauses(at: number, snap: Snapshot): void; causeLog(from: number, to: number): CauseChange[];
    outages(q: { from: number; to: number; uuid?: string }): Outage[];
    figures(uuid: string, days: 7 | 30, at: number): Figures;
    recordArc(uuid: string, at: number, status: string): void;
    arcReads(from: number, to: number): { uuid: string; at: number; status: string }[];
    mark(id: number, cls: CauseClass, why: string, at: number): boolean;
    backfill(rows: { uuid: string; gaps: { from: number; to: number }[] }[], markers: { at: number; kind: string; label: string }[]): number;
    backfillDone(): boolean;
    ok(): boolean; close(): void;
  };
  export function openAvailability(file: string, opts?: { now?: () => number; log?: (m: string) => void }): Availability;
  ```
- Detection rules (spec "Detection"): Running→not Running opens at the last tick seen Running (`startExact` false); not Running→Running closes at `startTime`; Running with changed `startTime` = one closed outage [last tick seen Running, new startTime]; `list === null` (unreadable) records nothing; on the next readable list the start time decides (unchanged → nothing; changed → closed outage; halted → open outage since last tick seen Running); a VM missing from a readable list closes its open outage `endKind: "removed"`; `notWatchedMs` = the part of the outage between the last heartbeat before a gap of > 3 min and the next heartbeat. Cause = `attribute(uuid, start, end ?? at, causeLog(start, end ?? at))`, re-done at close. Sandbox-tagged VMs ignored. Start clamped so `start ≤ end`; an outage of 0 ms is not stored.
- Figures (spec "Availability figures"): `upPct = up / (window − notWatched − beforeFirstSeen)`, `null` when the VM was halted for the whole window (then `haltedSince` set). A mark overrides the class in figures; the original `cause` is kept.
- Tables (names the builder's; one migration, `meta` key `availability_schema` = 1): last-seen per uuid, outages, cause log, arc reads, marks folded into outages, heartbeat, backfill-done flag. Prune rows older than 400 days in `observe` at most hourly.
- `backfill`: gap rows become outages `source: "backfill"`, cause from plan/boot markers inside the gap (plan → planned/plan with the marker label as text; boot → unplanned/host-restart), else unexplained; never overlaps a live outage; sets the done flag; second call returns 0.

- [ ] **Step 1: Write the failing tests** in `availability-selftest.ts` (each a `check`):
  - `avail detect: running to halted opens at the last tick seen running, start not exact`.
  - `avail detect: halted to running closes at the VM's start time`.
  - `avail detect: a reboot inside one tick is one closed outage`.
  - `avail detect: an unreadable list records nothing; unchanged start time after it means no outage`.
  - `avail detect: changed start time after an unreadable stretch is one closed outage with the plan's cause` (cause log holds a host_maintenance plan).
  - `avail detect: a broker gap inside an outage is not-watched` (heartbeats at 0–10 min, none 10–40 min, VM down 5–45 min → `notWatchedMs === 30 * 60e3`).
  - `avail detect: odd start times never give negative durations` (startTime before last-seen tick; startTime null).
  - `avail detect: a VM gone from a readable list closes as removed`; `avail detect: sandbox-tagged VMs are ignored`.
  - `avail figures: 7-day up % excludes not-watched minutes` (exact numbers from the fixture); `avail figures: a VM halted all week has upPct null and haltedSince`.
  - `avail mark: a mark changes the class in figures and keeps the original cause`; returns false for an unknown id.
  - `avail backfill: gaps become probable outages with marker causes, never over a live one, only once`.
  - `avail store: survives close and reopen with last-seen intact` (broker restart).
- [ ] **Step 2: Run** the broker self-test → new checks FAIL.
- [ ] **Step 3: Implement `availability.ts`**: `DatabaseSync` on the same file as metrics.ts (WAL, `busy_timeout` 100 ms), its own `CREATE TABLE IF NOT EXISTS`, every method wrapped fail-open like metrics.ts (`ok()` false after a failure, one log line per method per hour).
- [ ] **Step 4: Run** the self-test → `SELFTEST PASS`.
- [ ] **Step 5: Commit** `git commit -m "availability: outage store, detector, figures, marks and backfill (availability.ts)"`.

### Task 3: Arc agent status in the inventory

**Files:**
- Modify: `projects/management-agent/broker/inventory.ts` (Linux and Windows read scripts, parser, the per-VM entry)
- Modify: `projects/management-agent/broker/inventory-selftest.ts`

**Interfaces:**
- Produces: each inventory VM entry gains `arc: "Connected" | "Disconnected" | "Expired" | "absent" | "unknown"`; exported `parseArcStatus(section: string): InventoryArc` (the section's text after a new `== arc` marker).
- Read: Linux `command -v azcmagent >/dev/null && azcmagent show 2>/dev/null | grep -m1 'Agent Status' || echo absent`; Windows the equivalent in the PowerShell script (`Get-Command azcmagent -ErrorAction SilentlyContinue`), the same `Agent Status` line the patch scripts already read (`projects/xcpng-migration/scripts/patch-windows.sh` near line 117). Bounded like the other sections (one line, cut to 200 characters).

- [ ] **Step 1: Write the failing tests**: `inventory: arc Connected / Disconnected / Expired parse from the Agent Status line`; `inventory: no agent is absent`; `inventory: an unexpected word or a long line is unknown, never echoed`; `inventory: the Windows script reads the agent status`.
- [ ] **Step 2: Run** the self-test → FAIL.
- [ ] **Step 3: Implement** the two script sections and `parseArcStatus`; add `arc` to the entry.
- [ ] **Step 4: Run** → `SELFTEST PASS`.
- [ ] **Step 5: Commit** `git commit -m "inventory: Azure Arc agent status per VM (constrained word only)"`.

### Task 4: Broker wiring, routes, re-class requests and the owner's control script

**Files:**
- Modify: `projects/management-agent/broker/metrics-wire.ts` (`CollectorDeps.vms` returns `{ uuid, running, tags, power, startTime }`; new optional dep `availability?: (list: VmObs[] | null, at: number) => void` called once per run BEFORE the `patchHeld` early return when not held, with `null` when the list read fails; when held, it is not called)
- Modify: `projects/management-agent/broker/broker.ts` (open the store in `startMetrics` unless `AVAILABILITY_OFF=1`; heartbeat each run; build the `Snapshot` each run from the plans, the ops lock record and `lockTargets`, `patchLockHeld`, the guard's contained VMs, the hardware monitor's open A1/A2 and the host's `up_since`, `logCauses` it; after each inventory collection `recordArc` per VM; run `backfill` once from the metrics store's `vm.<uuid>.cpu` series and markers; routes below; ingest re-class requests)
- Create: `projects/xcpng-migration/scripts/availability-ctl.sh` (owner, Mac only)
- Modify: `AGENTS.md` (a Tests-table row: `broker/availability*.ts`, `causes.ts` → the broker self-test; `scripts/availability-ctl.sh` → `zsh -n` plus a stub run with `AVAILABILITY_STATE_DIR`)
- Test: `projects/management-agent/broker/availability-selftest.ts` (wire and route checks, scratch server as the metrics route tests do near `broker.ts` line 2333)

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces routes (GET, broker token as every route; add each to `ROUTE_PATHS`):
  - `/v1/availability?vm=<uuid|name>&days=7|30` → `{ vms: [{ uuid, name, figures, open: Outage | null, last: Outage | null, badge: string | null }] }` (all non-sandbox VMs when `vm` is absent). `badge` text exactly: open → `"down <N> min, <class>"`; closed within 24 h → `"back since <HH:MM>, down <N> min, <class>"` (local time); else null.
  - `/v1/availability/outages?from=ISO&to=ISO&vm=` → `{ outages: (Outage & { name: string })[] }`, newest first, at most 500.
  - `/v1/availability/arc-gaps?from=ISO&to=ISO&format=json|csv` → rows `{ vm, uuid, from, to, minutes, cls, cause, source }` (outages of VMs whose latest inventory `arc` is not `absent`, plus not-Connected intervals bounded by the last Connected read and the next one, `to` empty when still not Connected); CSV with a header row, UTC ISO times.
- Re-class: `availability-ctl.sh mark <outage id> planned|unplanned|unexplained "<why>"` appends one JSON line `{id, cls, why, at, by: "owner"}` to `~/.local/share/vmh000-xcpng/availability-marks.jsonl` (mode 600); `availability-ctl.sh status` prints the route's summary. The broker reads new lines each run (byte offset kept in the store), applies valid ones once, logs and skips invalid ones. The container has no access to that folder, so the agent cannot re-class.

- [ ] **Step 1: Write the failing tests**: `avail wire: host cycle with XO down and a broker restart gives one planned outage per VM` (replay: list readable, plan executing, lists `null` for 6 runs, store closed and reopened, list readable with new start times); `avail wire: no detection while patch.lock is held; the patch reboot is caught after with cause patch`; `avail route: badge texts open and closed`; `avail route: a rename keeps the history, a new VM with an old name starts empty`; `avail route: arc-gaps CSV has a header and UTC times`; `avail marks: bad, unknown and repeated requests`; `avail route: AVAILABILITY_OFF answers unavailable`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the wiring, routes and `availability-ctl.sh` (zsh, `set -u`, `umask 077`, EXIT trap at top level, one-line messages; refuses a non-integer id or an unknown class).
- [ ] **Step 4: Run** `node broker.ts --selftest` → `SELFTEST PASS`; `zsh -n scripts/availability-ctl.sh`; a stub run of `availability-ctl.sh mark` with `AVAILABILITY_STATE_DIR=<scratch>` (the script honours this override) writes one valid line.
- [ ] **Step 5: Commit** `git commit -m "availability: broker wiring, routes, Arc gap ledger and owner re-class requests"`.

### Task 5: Agent tool, MCP tool and CLI

**Files:**
- Modify: `projects/management-agent/agent/src/skills.ts` (read tool `vm_availability`, `replay: "safe"`, beside `metrics_query`; a line in the instructions: use it for "is X back / how long was it down / was it planned")
- Modify: `projects/management-agent/agent/src/mcp.ts` (`agent_availability`: figures, open outage and last outage per VM, no free text beyond cause kind and ref; answer capped at 8 KiB)
- Modify: `projects/management-agent/agent/cli.ts` (`cli.ts availability [VM] [--days 7|30]`, `cli.ts arc-gaps [--from ISO] [--to ISO] [--csv]`; usage lines in the header comment)
- Test: `projects/management-agent/agent/tests/tools-test.ts`, `cli-test.ts` (and a new MCP check where the MCP tools are tested)

**Interfaces:**
- Consumes: Task 4 routes.
- `vm_availability` input `{ vm?: string, days?: 7 | 30 }`; output for the model: one line per VM `name: <upPct|halted since …> (7 d), down planned N min / unplanned N / unexplained N, not watched N; open: …; last: …` (≤ 2 KiB in all).

- [ ] **Step 1: Write the failing tests**: `tools: vm_availability formats one line per VM and caps the size`; `tools: vm_availability on an unavailable store says so`; `cli: availability and arc-gaps print the route's data; --csv passes CSV through`; `mcp: agent_availability carries no cause text beyond kind and ref`.
- [ ] **Step 2: Run** the touched tests → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node projects/management-agent/agent/tests/tools-test.ts` and `cli-test.ts` → pass; update the eval prompt version note if the instructions changed (the eval harness records it by itself).
- [ ] **Step 5: Commit** `git commit -m "agent: vm_availability tool, agent_availability MCP tool, cli availability and arc-gaps"`.

### Task 6: Console: badge, 7-day column, VM history, Arc gaps panel

**Files:**
- Modify: `projects/management-agent/agent/web/fleet.js` (7-day availability column; badge under the VM's state)
- Modify: `projects/management-agent/agent/web/inspector.js` (section "History": outages newest first, class, cause kind and ref, "re-classed by owner: <why>" when marked)
- Modify: `projects/management-agent/agent/web/panels.js` (host tab panel "Arc gaps": date range, table, "Copy as CSV" button using the route's CSV)
- Modify: `projects/management-agent/agent/src/ui.ts` (proxy the three GET routes for the console, read-only, as it proxies `/v1/metrics`)
- Modify: `projects/management-agent/agent/web-dev/fixtures.js`, `mock-api.js` (placeholder data), `ui-test.mjs` (checks)

**Interfaces:**
- Consumes: Task 4 routes through the console's existing API proxy.
- Rendering: `textContent` only for anything from a record; the console's existing styles (it keeps its own look); no new external assets.

- [ ] **Step 1: Write the failing checks** in `ui-test.mjs`: `fleet shows the 7-day availability and the badge text from the API`; `inspector History lists outages newest first with class and cause`; `Arc gaps panel renders rows and Copy as CSV puts the CSV on the clipboard`; `record text is rendered as text (a cause ref holding <b> shows the characters)`.
- [ ] **Step 2: Run** `node agent/web-dev/build-mockup.mjs <scratch>/m.html && node agent/web-dev/ui-test.mjs <scratch>/m.html` → new checks FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `ui-test.mjs`, `scene3d-test.mjs <out> <shots>`, `scene3d-layout-test.mjs` → all pass.
- [ ] **Step 5: Commit** `git commit -m "console: availability column and badge, VM history, Arc gaps panel"`.

### Task 7: Console restyle to the current Intersect house style (owner's request, 2026-12-12)

The console already loads Intersect tokens (a copy taken from the intersect-design skill on 2026-11-29). The owner's
current source of truth is the Intersect Design System artifact named in the owner's global CLAUDE.md ("House style");
its `project/tokens.css` and `project/components/bundle.css` hold the SAME 161 variables with the same values, packaged as
two files. This task vendors that packaging and brings every console screen fully in line with the rules. It runs after
Task 6 (same files). Source copies for the builder: `/private/tmp/claude-501/s/524177001839/scratchpad/intersect-new/`
(`tokens.css`, `bundle.css`, `tokens.json`, `DESIGN.md`); read `DESIGN.md` first, and the house-style rules in the brief.

**Files:**
- Replace: `projects/management-agent/agent/web/intersect/*.css` with `intersect/tokens.css` and `intersect/bundle.css` (copied byte for byte, except: the Google Fonts `@import` at the top of `bundle.css` is removed and the console's local `@font-face` rules (today in `intersect/fonts.css`, files in `web/fonts/`) are kept, because the console's CSP allows no external origins; a header comment says where the files came from, the date, and what was changed)
- Modify: `web/index.html`, `web/login.html`, `web/passkeys.html` (link `intersect/fonts.css` (kept), `intersect/tokens.css`, `intersect/bundle.css`, then `app.css`)
- Modify: `web/app.css`, `web/scene3d.css`, and the JS files that set colours (`metrics.js`, `scene3d*.js`, `netmap.js`, `panels.js`: read every hex or rgb() literal and replace it with the token read from CSS at run time, `getComputedStyle(document.documentElement).getPropertyValue("--…")`, refreshed on theme change)
- Modify: `web-dev/ui-test.mjs` (checks below), `web-dev/build-mockup.mjs` if it inlines the old file names

**Rules to apply** (the owner's house style; each is a check in the audit step):
1. No shadows on chrome (`box-shadow` only as `--shadow-media` on screenshots, if any); hairlines (`var(--rule)`), not boxes.
2. Display and headings Instrument Sans 400 with negative tracking, never bold; every label, tag, button, nav item, table header, path and code JetBrains Mono, labels 12px UPPERCASE +0.06em; tabular lining figures wherever numbers align (fleet table, metrics, availability, timestamps).
3. One lime accent per view (the send button today), plus selection, emphasis marks and the highlighted data series; lime as text on light only via `--accent-text`. In-progress and live dots use `--live` only. Status colours (`--success/--warning/--error/--info`) only in callouts and deltas, never as decoration.
4. Radii 0/2/3/4 px (8 px buttons); only icon buttons round. Motion `cubic-bezier(.2,0,0,1)` at 120/200/320 ms; no bounce, blur or glow.
5. Pipe-prefixed section labels (`| FLEET`, `| HISTORY`, `| ARC GAPS`), bracketed keyboard hints on nav and buttons that have a key (`[E] 3D`), charts framed as `[ FIG. N ]` window cards, dates in visible UI as `2026.12.12` (times unchanged), no emoji, mono glyphs as icons.
6. Both themes (`data-theme="dark"` default for the console, light via the existing toggle) pass: text ≥ 4.5:1, `--faint` never on text that must be read, focus rings via `--focus`.
7. Charts: grey series plus one lime highlight; the categorical palette only for more than two series.

- [ ] **Step 1: Write the failing checks** in `ui-test.mjs`: `style: no box-shadow on any element of the console chrome`; `style: no element with font-weight above 500`; `style: every th, button and .label computes to JetBrains Mono`; `style: at most one element per view has the accent background`; `style: numeric cells use tabular-nums`; `style: no hex or rgb literal colours left in web/*.js` (a file scan in the test); `style: both themes: every text element meets 4.5:1 against its background` (computed colours, sampled over the fleet table, inspector, approvals card, host tab and Watch feed).
- [ ] **Step 2: Run** `build-mockup.mjs` then `ui-test.mjs` → the style checks FAIL where the console drifts today.
- [ ] **Step 3: Vendor the two files and fix each drift**, screen by screen (fleet, inspector, conversations, approvals card, Watch feed, host tab incl. metrics and Arc gaps, network map, 3D tab chrome, login, passkeys).
- [ ] **Step 4: Run** `ui-test.mjs`, `scene3d-test.mjs <out> <shots>`, `scene3d-layout-test.mjs` → all pass; take before/after screenshots of six views in both themes into `<scratch>/restyle-shots/` for the owner (the look is the owner's call: the controller shows them before merging).
- [ ] **Step 5: Commit** `git commit -m "console: restyle to the current Intersect house style (vendored tokens.css + bundle.css; drift fixed; style checks)"`.

## Deploy (controller, daytime, owner's go; not a task)

Fast-forward master; broker self-test; ops lock free; restart the broker FIRST (the routes must exist), then `zsh up.sh`; check `/v1/availability` lists every non-sandbox VM with figures, the backfill ran once, and the badge for this morning's two cycles reads planned. Records in both LOG.md files and CHANGES.md; AGENTS.md rows committed with Task 4.
