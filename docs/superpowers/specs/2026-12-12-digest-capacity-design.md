# Daily and weekly digest with capacity (roadmap 2.4 + 2.8): design

Status: draft for the owner's approval, 2026-12-12. Roadmap rows 2.4 and 2.8 in
`docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`.

## Intent

The owner wants to stay informed without being pulled in: "both me and Claude Code out of the loop as much as possible ...
I need to be kept informed but getting overloaded with alerts and notifications is not productive" (2026-12-12). Incident
reports (2.3, live since 2026-12-12 19:16) cover what happens as it happens. The digest answers the other question:
**"what changed since I last looked?"**, without asking the agent, grepping LOG.md or opening five console tabs. It also
gives the cooling and replacement-host decisions numbers (2.8): headroom, storage forecast and temperature trends.

Success: a Claude Code session starts with `agent_digest`, not a LOG grep; the owner opens one console tab and knows what
happened, what is waiting for them and what is coming.

## Goals

- A **daily** digest (the 24 hours to 09:00 local, Europe/London) and a **weekly** digest (the 7 days to Monday 09:00),
  built by the agent at those times and stored.
- A live **"since you last looked"** view in the console, from the owner's last visit to the Digest tab.
- **Capacity** (2.8): RAM and vCPU headroom, storage forecast, temperature range and change, and a watts slot.
- Facts built in code; the model only writes a short summary, whose lines are checked against the facts.
- A spoken line under 40 words, built in code from fixed words and counts (like the reports' spoken line).
- MCP `agent_digest` and `cli.ts digest` for sessions.

## Non-goals (owner's decisions)

- **Not pushed** (owner, 2026-12-10): no phone push, no Mac notification for a digest.
- **Console and sessions only** (owner, 2026-12-12): no spoken playback on the Mac, no email, no Notion note.
- **No kWh** (owner, 2026-12-12): this iLO reports 0 W, so there is nothing to measure. The digest shows a watts slot
  reading "no meter" that fills in when a real meter exists (a metering plug or the UPS later); no estimate from load.
- No actions: the digest never proposes or runs a plan by itself (it may name a waiting approval or a due item).

## Anti-goals (failure even if it works)

- A digest that repeats every alert: it lists incident REPORTS (episodes) and counts, not feed items.
- A model sentence that states something the facts do not hold.
- Guest-written text in the digest (it never carries log lines, command output or cause lines of guest origin).
- A console tab that is slow to open, or a broker endpoint that stalls the monitor's metrics writes.

## Constraints

- Every rule in `AGENTS.md`: no site values in tracked files; secrets never appear; guest output is data; tests in the
  AGENTS.md table; never import `broker/broker.ts` outside `--selftest`.
- metrics.db is opened read-only for queries, as `/v1/metrics` already does; no write locks from the new endpoint.
- Console files under `agent/web/` are served without sign-in: nothing secret or site-specific in them; data comes through
  the signed-in API as today. Intersect house style (vendored tokens and bundle), text-only rendering for any label.
- British English in prose and comments; times in 24-hour form.

## Approaches (owner chose C, 2026-12-12)

- **A. All in the agent.** One place, the same pattern as reports, but capacity trends would pull a year of rollups through
  `/v1/metrics` point by point and redo maths the broker is better placed to do.
- **B. All in the broker.** Next to the data, but the broker knows nothing of reports, the ledger or duty states (agent
  side) and would grow a model-facing job it was kept away from.
- **C. Split (chosen).** The broker serves one new read-only endpoint, `GET /v1/capacity`, computed from metrics.db and
  XO; the agent builds the digest from that plus what it already holds, and only the agent talks to the model.

## The design

### Broker: `GET /v1/capacity?from=ISO&to=ISO`

Read-only, signed with the agent's token like every other route. Answers one JSON object for the window (default the last
24 h); cached for 60 s per window.

- **Temperature**: for hw.inlet, hw.cpu1, hw.cpu2 and hw.ctrl.slot: min, max, mean over the window, and the mean of the
  window before it of the same length (the change). Nulls when a series has no points.
- **RAM**: host total and free (XO host record), the sum of running VMs' configured memory, and the sum of their measured
  mean `mem_used_mib` over the window; headroom = total minus configured (what more could start).
- **vCPU**: host threads, the sum of running VMs' vCPUs (ratio), and the host's CPU p95 over the window (from the VM series
  or the host's own CPU series if one exists: builder's call, named in the answer).
- **Storage**: per SR (name, uuid, size, used, used %) and a forecast: growth per day from a least-squares fit over the last
  7 days and days to full. History: the broker records a new series `sr.<uuid>.used` hourly into metrics.db (raw 48 h, then
  the usual rollups, kept 400 days). Until 3 days of samples exist the forecast says "not enough history".
- **Watts**: `{ "meter": null, "why": "no meter: iLO reports 0 W" }` unless hw.psu.watts has non-zero points in the window.

Off without a code change with the existing `METRICS_OFF=1` (the endpoint then answers 503 "metrics off"; the digest shows
"capacity unavailable").

### Agent: the digest

A new module `agent/src/digest.ts` (pure: facts in, digest out) and `digest-wire.ts` (reads, schedule, storage).

**Sections, in order, each built in code** (a section whose source cannot be read says so in one line and the rest still
builds):

1. **Headline counts**: incident reports opened and closed, serious ones, approvals waiting, items due soon.
2. **Incidents**: the period's reports from the reports state: kind, scope, opened/closed, duration, known-pattern flag,
   report id (link in the console). No cause lines.
3. **Changes**: finished plans (`/v1/plans`: verb, target, result, approver), host cycles, patch runs (`/v1/patch-status`),
   autopilot actions and guard containments in the period.
4. **Waiting for you**: plans awaiting Touch ID; plans held for quiet hours (`held_until`); open ledger entries not acked;
   duties not ok now.
5. **Guests**: availability per non-sandbox VM for the period (`/v1/availability`), outages with class, Arc gaps
   (`/v1/availability/arc-gaps`).
6. **Backups**: last result per job (`/v1/backups`).
7. **Capacity**: from `/v1/capacity` (above). The daily digest shows one line each; the weekly one adds the week's
   temperature change and the storage forecast table.
8. **Coming up**: next monthly patch day (the patch rule: the Wednesday after Patch Tuesday), firmware updates available
   (`/v1/firmware`), XO/Node behind (`/v1/xo-updates`), sandboxes expiring within 7 days (`/v1/sandboxes`), VMs needing a
   reboot or with pending security updates (`/v1/inventory`).

**Summary (model)**: up to 4 short lines asked of the agent's model with only the digest's facts in the prompt. Each line is
checked in code like the report cause lines: any VM, plan id, report id, duty, SR or number it names must appear in the
facts; a failing line is dropped and counted ("1 summary line dropped"). If the model is unavailable or slow (limit 60 s),
the digest is complete without a summary. The summary runs on the scheduled digests only, never on the live view.

**Spoken line (code)**: one sentence, fewer than 40 words, from fixed words, counts and duty names (the reports'
`DUTY_WORDS` vocabulary): never a VM name or item text. E.g. "Since yesterday: two incidents, both closed; one approval
waiting; backups fine; storage fine for thirty days."

**Schedule**: built at 09:00 local daily (the weekly one too on Mondays), by the agent's scheduler; a missed build (agent
down) is built at the next start for the missed period. Stored as JSON in the agent volume, `/data/digests/daily/
YYYY-MM-DD.json` and `/data/digests/weekly/YYYY-Www.json`; daily kept 90 days, weekly 104 weeks.

**"Since you last looked"**: the console records the time the owner last had the Digest tab open (per signed-in owner, in
the agent volume). The tab opens on a live digest (facts only, no model) from that time to now, with the latest daily and
weekly digests below it and a picker for older ones.

**Session start**: MCP `agent_digest` (args: `kind` daily|weekly|since, `since` ISO optional): `since` without a time uses
the last `agent_digest` call by that MCP client (stored per client), else 24 h. It returns the digest's facts and spoken
line; the model summary is returned as line lengths only (the same rule as report causes over MCP). `cli.ts digest
[--weekly] [--since ISO]` prints the same in text. After building, the project CLAUDE.md's "Session start" line changes to
"call `agent_digest`".

**Console**: a Digest tab (next free inspector key), Intersect style: headline counts as a row of stat tiles, sections as
editorial blocks with `| SECTION` labels, capacity as a small table plus sparklines from `/v1/metrics`, the storage forecast
as a table. Text-only rendering for every label.

**Off switch**: `AGENT_DIGEST=off` in `model.conf` (default on): no builds, the tab and tool say "digest off".

## Left to the builder

- Exact JSON shapes of `/v1/capacity` and the stored digest (with a `version` field).
- Where the host CPU p95 comes from; the window cache's key.
- The console layout within the Intersect templates; which sparklines.
- How a missed weekly digest is rebuilt when more than one week was missed (build only the latest).

## Tests

- Broker self-test: capacity maths (min/max/mean, change, headroom, least-squares forecast, "not enough history", watts
  slot), the `sr.*.used` recording, read-only metrics access, 503 under METRICS_OFF.
- Agent: `digest-test.ts` (sections from fixtures, missing sources, spoken line under 40 words and free of names, summary
  line checks), `digest-wire-test.ts` (schedule incl. a missed build, storage and retention, since-last-looked, MCP lengths
  rule), `cli-test.ts` and `tools-test.ts` additions.
- Console: `ui-test.mjs` additions under the production CSP; mock-up builder fixture for the Digest tab.

## Rulings after the builder check (Claude Code's calls, 2026-12-12; the owner can overturn any)

1. **Windows.** The live "since you last looked" view is clamped to 30 days (the view says so when it clamps). A "change"
   whose earlier window has no data is null with the note "no earlier data". Capacity reads the tier that covers the
   window (5-minute rollups, else hourly), as `/v1/metrics` already does.
2. **Sources inside `/v1/capacity`.** There is no host CPU series: host CPU load = the sum of the running non-sandbox VMs'
   `vm.<uuid>.cpu` scaled by their vCPUs over the host's threads, from rollups (p95 over the window). Configured memory and
   vCPUs come from the broker's cached VM list, host memory from its host record. If XO cannot be read, those fields are null
   and the answer says why; the metrics parts still answer.
3. **Storage series.** `sr.<uuid>.used` records `physical_used_gib` (what fills the disk), written hourly by the broker's
   existing metrics collector, never by the endpoint. The table also shows allocated (thin-provisioned) size as
   overcommit, which the forecast does not use.
4. **Last looked.** One owner: one "console last looked" time and one "session last asked" time (MCP and CLI share it),
   global, stored in the agent volume; no per-session or per-client keys.
5. **Windowed history.** `/v1/plans` and `/v1/log` gain optional `from`/`to` filters (read-only). Autopilot actions and
   guard containments come from the broker's own records through those or their status routes; a source that does not
   reach back over the whole window says so in its section line ("plans before <time> not kept").
6. **Agent state.** Reports, the ledger and duty statuses are read in-process by the agent; no broker round trip.
7. **Patch day** comes from `/v1/patch-status` (its schedule), never recomputed.
8. **Time zone.** The container's `TZ` (Europe/London), with tests across the change to and from summer time.

## Ambitions (owner, 2026-12-12 21:0x: "Be ambitious, push the envelope and let's see what can be done")

Inside the approved design: facts from code, never pushed, no kWh, no actions run by the digest.

1. **What is unusual.** Each digest ranks the top 3 departures from normal, computed in code: every non-sandbox VM's CPU,
   memory, disk and network, and every hardware temperature, against its own 30-day baseline for the same hour of day
   (robust z-score: median and MAD from the hourly tier). Shown only above a threshold (|z| ≥ 3 for 2 hours or more), with the
   series, how far and since when, and a sparkline in the console. "Nothing unusual" is a valid and common answer.
2. **Runway.** Capacity turned into dates and plain answers: "storage <SR> full around <date> at this week's rate"; "room for
   <n> more VMs of the median size (RAM-bound)"; thermal margin = the smallest distance of any sensor's 95th percentile to
   its critical limit (from the iLO's thresholds), and its change against the previous 4 weeks. These are the replacement-host
   and cooling numbers the roadmap asked for. Once a year of data exists, the weekly digest also compares the same week last year.
3. **Handled without you.** What the system did on its own in the period, counted from records: autopilot fixes, guard
   containments, reports opened and closed with no owner action, triage runs, plans retried. The point is to show the owner
   that being out of the loop is working, and where it is not (anything that needed them).
4. **Reliability trends (weekly).** From the reports state and the availability history: incidents per week, mean time to
   close, known-pattern share, per-VM unplanned downtime, over the last 12 weeks, as small multiples in the console.
5. **Decisions due.** A small local file of the owner's pending decisions with dates (`decisions.json` in the agent volume,
   written only through `cli.ts decision add|done`; the first entry: the hardware act-mode review around 2026-12-15). The
   digest lists those due within 7 days and overdue ones first.
6. **New since the last digest.** Every line carries a marker: new, still open, or resolved since the previous digest of
   the same kind, so a reader skims only what moved. Resolved items show once, then drop.
7. **Session brief.** `agent_digest` with `kind: "since"` also returns a three-item "start here" list for a Claude Code
   session, chosen by code in this order: an approval waiting, a decision due, an open serious report, an unusual departure,
   a due item. The session reads that list first.
