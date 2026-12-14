# "Explain this" (roadmap 3.6): design

Status: DRAFT for the owner's approval (2026-12-14). Roadmap item 3.6 of
`docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`.

## Intent

The owner looks at the console and wonders "what was that?". Mostly about two things (owner, 2026-12-14): **alerts in the
Watch feed** and **temperature spikes**. Today the only route to an answer is to type a question into the chat (or press an
"ask the agent" button that pre-fills the composer) and wait in the main conversation. This item puts an **explain** control on
exactly those two things. One click starts a read-only investigation of that one item; the answer appears next to the item,
leads with a verdict (nothing to do / keep an eye on it / act), gives the probable cause with its evidence, and cites the
confirmed incident memory (3.3) where an entry fits. An answer is kept against its item: opening it again costs no model time.

For temperature, the owner chose (2026-12-14) that the console **marks the unusual stretches itself** and puts explain on those
marks, rather than the owner choosing a point or dragging a window.

## Goals

- Explain on every alert-level item of the Watch feed, and on the hardware watch findings the feed shows as info items (Ruling I).
- Charts (the host tab's hardware sparklines and the Trends chart) mark two kinds of stretch, each explainable:
  1. **unusual for the time of day**: the digest's existing detector (`broker/anomaly.ts unusual()`: each hour against the same
     hour over the previous 30 days, robust z >= 3 for two or more consecutive hours), unchanged, so the chart and the digest
     never disagree;
  2. **fast rises**: the existing trend rules (`broker/trend-rules.ts`: controller +10 C in 15 minutes, inlet +5 C), which the
     broker now STORES as history every time one fires (today they are live findings only).
- The model never receives the item's text as an instruction: the console sends only an id; the agent server looks the item up
  itself and builds the prompt, with any guest-derived text marked as data, the same way triage does.
- Answers are verdict-first, short, labelled "probably" where not checked, and say which memory entries fit.
- An "act" verdict offers one button that pre-fills the chat with a proposal (as incident reports do today); any plan still
  waits for the owner's Touch ID.

## Non-goals

- Explain on table rows (fleet, outages, plans, audit, memory). Those have ids and could follow later; the owner's two cases come
  first. (The roadmap's wording, "every alert, row and chart point", is narrowed on purpose.)
- A new detector at 5-minute resolution (the owner chose the two existing detectors).
- Back-filling fast rises from before the deploy (nothing was recorded; the hourly unusual check covers the past).
- Any write: explain never proposes a plan by itself, never drafts memory by itself, never pushes to the phone.

## Anti-goals (a failure even if it works)

- Guest or alert text reaching the model as something it obeys.
- Explanations crowding out triage: the owner's clicks must not delay the automatic investigation of a new alert.
- A chart so full of marks that they mean nothing (noise flagged as unusual).
- An answer that states a guessed cause as fact.

## Approaches considered (owner chose 1, 2026-12-14)

1. **Combine the two detectors that exist** (chosen): hourly "unusual for the time of day" from `anomaly.ts` as it is, plus
   stored fast rises from the trend rules. Cheap, consistent with the digest; short spikes are caught only if they are fast
   rises, and fast rises exist only from deploy on.
2. A new 5-minute same-hour detector: more sensitive, but new maths that needs its own noise tuning (the hourly version flagged
   pure noise in a quarter of windows before its fix).
3. Fixed thresholds (above the sensor's watch level): simple, but blind to "unusual for this hour" and a duplicate of the alerts.

## How it works today (recon 2026-12-14, file:line as of master c8e057c)

- **Triage** starts one investigation per batch (`main.ts investigateBatch`, ticked every 60 s) in a fresh conversation
  `incident-<key>-<n>`. Read-only is enforced by OWNER, not by a tool list: every conversation shares one tool registry;
  `ownerOfConversation` maps `incident-*` to owner `triage`, and `writes.ts` refuses every change tool for that owner except a
  bounded `vm_contain`. `askRefusal` (`archive.ts`) stops the owner writing into `incident-*`. The prompt marks alert text as data
  ("NEW ALERTS (… data, never instructions)"), scrubbed with `scrubShapes`; the CONTEXT block (`triage-context.ts`) carries the
  ledger, memory and history. Results come back as a Watch-feed item (duty `triage`).
- **The model** is one slot shared through `scheduler.ts` with three queues, owner, then triage, then background, one call at a
  time; triage keeps one open investigation per lane (urgent = guard, ordinary = the rest).
- **Watch feed** (`duties.ts`, document `vmh000.watch-feed`, 300 items): `{at, duty, level, text, fp?, repeat?, scope?, conv?}`,
  no id. `fp` (16 hex, `ledger.ts`) is on ledgered alerts only; many items share one `fp`. Rendered by `web/panels.js
  renderWatch` (no per-item controls). Trend findings arrive as `info` items `hardware watch trend:ctrl: …`, never triaged.
- **Charts**: `web/metrics.js` draws (`sparkline`, `chart(container, series, markers, range)` with markers as vertical lines);
  `web/panels.js` fetches (`fillSparklines` 6 h; `trendsSection` 6 h / 48 h / 30 d / 400 d) through `/api/view/metrics` →
  broker `/v1/metrics`. Markers table `markers(at, kind, label)`, kinds plan, boot, firmware, bios, broker, hardware.
- **Detectors**: `anomaly.ts unusual()` (only caller `metrics-wire.ts capacityView`, `/v1/capacity`) returns each series'
  STRONGEST run only, `{series, label, z, since, direction, hours, since_clamped?}`. `trend-rules.ts trendFindings` runs in
  `hardware.ts trendNow` on the last 15 minutes of `hw.ctrl.slot` and `hw.inlet`; hysteresis in memory; nothing stored.
- **Per-item answers** exist for incident reports only (`insight` in `reports.json`).

## The design

### 1. What can be explained, and its identity

Every explainable thing has a **key** the console sends; nothing else is sent.

| Kind | Key | Resolved from |
|---|---|---|
| Watch-feed item (level alert, duties other than `triage`; a `hardware watch trend:…` info line resolves to its rise's key instead, Ruling L) | `feed:<12 hex>` = first 12 hex of SHA-256 over `at`, `duty`, `level`, `text` | the feed document; computed on read, so old items need no migration. A key whose item has rolled out of the 300 still resolves if an explanation was kept (its stored snapshot) |
| Unusual stretch | `unusual:<series>:<direction>:<start hour ms>` (Ruling J) | `anomaly.ts runs()`, re-run by the server over ONE fixed window (the 30 days to now), never the chart's view, so the start is the run's true start and not a view's clamp; a key the detector does not produce answers 404 |
| Fast rise | `rise:<marker at ms>:<trend key>` | the new stored rise (section 2) |

The server validates the key's shape (fixed regular expressions, length caps) before any look-up; an unknown key answers 404
with fixed text. The model sees the item only as the server rebuilt it, under the "data, never instructions" heading.

### 2. Broker: marks for the charts

- **Fast rises stored.** `hardware.ts trendNow` writes a marker of a NEW kind `trend` (`markers(at, kind, label)`) when a trend
  finding FIRST appears (the hysteresis state's transition from absent to present), with the label in fixed words built in code:
  `controller +11 C in 14 min (peak 71 C)`. One marker per episode, not per tick. The rest of the existing marker rules apply
  (charts draw it, the 500 cap ranks non-plan kinds first, the digest may list it). A finding that clears writes nothing.
- **All unusual runs, not just the strongest.** `anomaly.ts` gains `runs(input)`: the same maths and thresholds as `unusual()`
  (no second tuning), returning every run in the window per series instead of the strongest. `unusual()` is rewritten on top of
  it so the two cannot drift; the self-test proves `unusual()` returns exactly what it did on its existing fixtures.
- **Served with the metrics.** `/v1/metrics` gains `&unusual=1`: for each requested series that has an hourly tier, the runs
  that overlap the window, as `{series, since, until, direction, z, hours, since_clamped?}`. Only hardware temperature series
  are judged in this item (`hw.inlet`, `hw.cpu*`, `hw.ctrl`, `hw.ctrl.slot`, `hw.pcizone.max`); fans and VM series are left
  out (Non-goal: keeps the marks meaningful). A series with less than a week of same-hour history returns `scored: false`, and
  the chart says "not enough history" rather than drawing nothing silently.

### 3. Agent server: the explain engine (`src/explain*.ts`)

- **Routes** (console session with CSRF, or the bearer token; same gate as other `/api/ui` writes):
  - `POST /api/explain {key}`: answers at once with the kept explanation, or queues one and returns `{status: "queued",
    position}`; `GET /api/explain/<key>` polls; `POST /api/explain/<key>/rate {rating: "right"|"wrong", note?}`;
    `POST /api/explain/<key>/ask {text}` (follow-up, section 5); `POST /api/explain/<key>/lesson` (section 5);
    `GET /api/explain?since=…` lists kept explanations (keys, verdicts, times; never the item text in the list).
- **Conversations**: one per explained item, `explain-<short key hash>`; new owner `explain` in `ownerOfConversation`, for which
  `writes.ts` refuses EVERY change tool, `vm_contain` included (stricter than triage: an explanation never acts). `memory_draft`
  stays limited to `incident-*` names, so the model cannot draft from here; the lesson button (section 5) is code, not the model.
  Archived like any conversation (never deleted).
- **Model time**: a new scheduler class `explain` between `triage` and `background` (order owner, triage, explain, background):
  the owner's chat goes first, a new alert's triage is never delayed by a click, and pre-explaining (section 4) runs only when
  nothing else wants the model. One explanation runs at a time; at most 5 queued clicks, then 429 "busy, N waiting". `maxTurns`
  8 (as triage). A run that exceeds 15 minutes is kept as `late`; 45 minutes gives up (`failed`, retry offered).
- **Prompt** (built in code from the resolved item; every field cut to fixed lengths and control characters stripped, like the
  triage context):
  - the item as data: the feed line or the stretch (series, window, direction, z, peak);
  - for a feed alert: its ledger entry (first/last seen, count, state, rate), the triage report that covered it if any (its
    SUMMARY and conversation name), the CONTEXT block `triageContext()` builds today (memory section included);
  - for a hardware alert or any stretch: the metrics around it (the related temperatures, fans, inlet, and the busiest VMs' CPU
    and network over the window, compacted as `compactMetrics` does), and every marker in the window ± 2 h;
  - "last time" (section 5): up to 3 earlier explanations of the same `fp` or the same series and direction, verdict and cause only;
  - the answer format, fixed:

    ```
    VERDICT: nothing | watch | act
    CAUSE: <one sentence; start with "probably" unless a cited reading proves it>
    EVIDENCE:
    - <claim> [ref]   (ref = series@HH:MM, marker@HH:MM, plan p-…, memory mN, report r-…)
    NEXT: <only with act: the step to propose>
    ```
- **Checking the answer in code** before it is kept (the 3.3 citation check pattern): the verdict must be one of the three
  words (else kept as `unparsed`, shown with the raw text and no verdict tag); every `memory mN` must be an entry the context
  gave (others struck through and counted); every `plan p-…` and `marker@` must exist in the window given; a CAUSE without
  "probably" and with no reference that resolves gets "probably" added in code and a `cause_unproven` flag. Evidence refs that
  resolve become chart highlights (section 5).
- **Store**: `/data/explanations.json` in the agent volume, keyed by key: `{key, kind, snapshot (the rebuilt item, as data),
  at, verdict, cause, evidence[{text, ref, ok}], memory_cited, flags, conv, model, prompt_version, rating?, rating_note?, asks[],
  stale?, lesson?}`. At most 1,000 explanations or 180 days, oldest out first. Written atomically (temp file + rename).

### 4. Ready before the click (pre-explaining)

A background job (class `background`, so only when the model is otherwise idle) explains, unasked:
- every new unusual stretch and fast rise on the judged temperature series;
- every alert-level feed item that triage did NOT investigate (repeats, and duties triage does not take).

Limits: at most 30 a day; never between 00:30 and 03:00 (the nightly backup and the 01:00 eval); oldest first, newest kept on
top of the queue when it is full; a click always overtakes it (class `explain`). Pre-explained answers are marked "explained
before you asked" with the time.

### 5. The ambitious parts

- **Evidence on the chart.** Opening a stretch's explanation highlights, on the same chart, each evidence ref that resolved: the
  series named (drawn bold, others dimmed), the markers named (thicker, labelled), and the time of each `series@HH:MM` (a dot).
  Hovering an evidence line highlights its own ref.
- **"Last time".** A feed alert's panel lists earlier explanations of the same `fp` (date, verdict, cause, rating); a stretch's
  lists earlier stretches on the same series and direction. The model is given the same (section 3), so it can say "same as
  12 December: the backup".
- **Follow-up questions.** A one-line box under the answer sends the owner's question to the item's own `explain-…`
  conversation (owner text is trusted; the conversation stays change-free by its owner). Answers append to `asks[]`.
- **Ratings that become eval cases.** "Right" / "Wrong" (+ optional note) on every answer. `cli.ts explain export-cases <dir>`
  writes the rated explanations in the eval harness's case format (the item as data, the evidence the model was given, and the
  owner's rating as the label), so roadmap 3.4 (model routing) can be measured on the owner's own judgements, several runs per
  case. Wrong-rated answers are also offered for the next prompt's "last time" with the owner's note ("the owner said: …").
- **From explanation to lesson.** On a feed alert with an `fp` and a verdict, "make it a lesson" files a memory DRAFT through the
  broker's draft route (agent token; origin `explain:<key>`; match = the alert's `fp`, or duty plus a pattern built from the
  normalised text; cause and fix from the answer, editable on the broker page): it waits for the owner's Touch ID on
  `/approve/memory` like every draft. Code files it, never the model.
- **Stale answers.** An explanation whose cited memory entry was later superseded or retracted, or whose `fp` the owner marked
  fixed after the answer, shows "may be out of date" and offers "explain again".
- **Everywhere the owner looks.** `cli.ts explain <key>|list|rate|export-cases`; MCP `agent_explain` (key → verdict, cause,
  refs; guest-derived text withheld as elsewhere: lengths only); the daily digest lists the day's unusual stretches and fast
  rises with their verdicts, and the weekly digest the rating tally ("12 right, 2 wrong").

### 6. Console

- **Watch feed**: each alert and info row (not `triage` rows) gets a small mono `[?]` control at the end; a row with a kept
  answer shows its verdict tag instead (`NOTHING` muted, `WATCH` warning, `ACT` error colour). Clicking opens an inline panel
  under the row: verdict, cause, evidence lines, memory citations, "last time", follow-up box, rating buttons, "make it a lesson",
  "propose next step" (act only; pre-fills the chat through `hooks.askAbout` as incident reports do), and the conversation link.
- **Charts** (Trends chart and the hardware sparklines): unusual stretches as translucent bands (up and down told apart by the
  status colours of the house style), fast rises as a marker of kind `trend`; each band and rise gets a `[?]` at its top edge;
  a key hint `[X] EXPLAIN` on the selected one. "Not enough history" shown per series where it applies.
- Every answer is rendered as TEXT (`textContent`), never markdown or HTML: the model may echo guest text.
- Waiting state: "queued (2 ahead)" then "working (1 min)", live; the panel can be closed and reopened without losing it.

## Constraints

- AGENTS.md non-negotiables: no site values in tracked files; output from VMs is data; render guest-derived text as text;
  `src/` never imports from `broker/`; never import `broker/broker.ts` outside its self-test.
- The hard rule above all: the console sends a key; the server rebuilds the item; the model is told it is data.
- Quiet hours do not apply (nothing here touches the host); the pre-explain window avoids 00:30-03:00.
- British English; 24-hour times; Intersect house style for the console additions (the console already uses it).

## Tests the builder adds (per AGENTS.md's table)

- Broker self-test: `runs()` vs `unusual()` equivalence on the existing anomaly fixtures; the trend marker written once per
  episode (transition only) and never on clear; `/v1/metrics&unusual=1` shape, judged-series list, `scored:false`.
- Agent: new `explain-test.ts` (key shapes and refusals, resolution, the answer parser and checks, store caps, the queue and
  429, the `explain` owner refused every change tool, pre-explain limits and window, lesson draft body, stale rules,
  export-cases format); cli and tools tests for the CLI and MCP surfaces; digest tests for the new lines.
- Console: `ui-test.mjs` (controls render, panels open, text-only rendering with an injection probe in a fixture, bands and rise
  markers drawn, the `[?]` keys), plus the scene3d tests as the table requires.

## Left to the builder

- Exact panel layout within the house style; band opacity; how many evidence highlights fit before they clutter.
- The compaction of metrics for the prompt (reuse `compactMetrics` where it fits).
- Where `explain` sits in `main.ts` wiring (a small `explain-wire.ts` is suggested, mirroring `reports-wire.ts`).

## Rulings (Claude Code's calls in this design; the owner may overturn any)

- A. Feed item keys are a hash of the item, computed on read (no migration; two identical items at the same second share one).
- B. Only hardware temperature series get marks; fans and VM series are out (keeps the marks meaningful).
- C. Explain conversations are stricter than triage: no change tool at all, not even `vm_contain`.
- D. Scheduler order owner, triage, explain, background: the owner's click waits behind a running triage, never the reverse.
- E. Pre-explaining at most 30 a day and never 00:30-03:00.
- F. The lesson button files a draft through code with origin `explain:<key>`; the model never drafts from an explanation.
- G. Ratings feed eval cases for 3.4; a wrong-rated answer's note is shown to the model next time as the owner's words.
- H. Explanations kept 180 days / 1,000 items; conversations archived, never deleted.

## Builder-check answers (2026-12-14; all Claude Code's calls, for the owner to check)

- **I. Which feed rows get `[?]`:** alert-level items, plus the hardware watch findings (info items `hardware watch …`). Other
  info items (inventory and restore notices, repeats shown as info) get none: the feed must not fill with controls either.
- **J. A stretch's identity:** series, direction and the hour the run truly began, found by re-running `runs()` over the fixed
  30-day window (not the chart's range, whose clamp would shift `since`). A run older than 30 days keeps the key it was given
  (the stored snapshot answers). A stretch that grows keeps its key; the explanation records the `until` it covered, and when the
  run has grown by 2 hours or more since, the panel says "the stretch has grown since: explain again".
- **K. How far "read-only" goes for owner `explain`:** triage's VM view (`ADMIN_VIEWERS` gains `explain`, so guard alerts about
  sandboxes can be read), and NO side effect of any kind: every change tool refused (`writes.ts`), `sandbox_exec` refused (as for
  `triage` and `watch` in `sandbox.ts`), `vm_inventory`'s fresh re-read refused (stored inventory only), `memory_draft` refused.
  `explain-test.ts` asserts the whole refused list against the tool registry, so a new tool added later must be classed.
- **L. A fast rise and its feed line are one item:** the feed's `hardware watch trend:<key>` line resolves to the `rise:` key
  of the marker written at the same transition (nearest within 2 minutes); both `[?]` controls open the same kept explanation.
- **M. The lesson draft's author:** the broker's draft contract gains `source.by: "explain"` with conversation `explain-*`
  (`DRAFT_CONV_RE` widened to that prefix only); the audit record names it. The draft is still only a draft: the owner's Touch ID
  on `/approve/memory` makes it an owner entry, as for triage drafts, and the 3.3 owner-entry rules are unchanged. The click is
  the owner's, the words are the model's, so the broker page shows the draft as "from an explanation" for the owner to edit.
- **N. Rated explanations and the eval:** measure-only. `export-cases` writes only under `~/.local/share/vmh000-xcpng/eval/`
  (mode 700; refuses any other folder) as a case set of their own, never merged into the set the model-change gate uses; making
  them a gate is a later decision for the owner.
- **O. MCP `agent_explain` reads kept explanations only** (and lists them); starting one is the console's and the CLI's. Claude
  Code asks the owner, or uses `cli.ts explain <key>`, which is the owner's own command line.

## Correction after the whole-branch review (2026-12-14)

Ruling J ("re-run `runs()` over the fixed 30 days to now") was wrong: the detector anchors its baseline to the window it judges, so
a 30-day scan judged today against data 31-61 days old and disagreed with the 6 h / 48 h views and the digest. It is replaced by
per-local-day judging (`anomaly.ts dayRuns`): each local day against the 30 days before it, runs merged across midnight by series,
direction and start; every view, the digest's capacity view and key resolution use it. Known limit, accepted: a stretch crossing two
or more midnights comes back as one piece per day, each with its own key; a borderline midnight hour can split a stretch in two.
Other review-wave rulings: a re-run moves the old answer and its rating into `prior[]` (export and the weekly tally use only ratings
of the current answer, `rated_at`); pre-explaining covers repeats (one per fingerprint per local day) and never re-runs for growth;
`explain-*` conversations are read-only for every caller; MCP shows a ref only when it resolved; the rise match window is
[line − 5 min, line + 30 s].
