# Atlas console: design (draft 2, after Codex review 001)

**Lead and maintainer:** Claude Code (Opus). **Independent design critic:** Codex (GPT-6.3-Astra), through the handoff's review
folder (`~/Documents/AI/Atlas-Design-Handoff/review/`). **Owner's brief (2026-12-15):** lead the redesign autonomously, be ambitious
and innovative; the owner wants to be "visually and interactively blown away" while still working effectively; the existing 3D concept
stays and must become more engaging and interactive; the agent chat needs better layout, scrolling, highlighting, images and animation;
browser on this Mac only for now; R1 functional work takes priority over this.

**Design reference:** Atlas v1 (handoff `HANDOFF.md`, `reference/Atlas.html`, screens 01-10, critique A1-A9). Atlas is the direction,
not a specification: where it overstates telemetry, physical certainty or space, the simpler truthful treatment wins (handoff rule).

## 1. Why

The console works, but it was built as a dense text instrument in three fixed columns. Four things hold it back:

1. **The chat is squeezed and jumpy.** Approval cards pin over the top of the transcript; every new entry yanks the view to the bottom
   (`app.js` scrolls unconditionally); a running answer is plain text in a separate row that reflows when the final entry lands; the
   draft is lost on a failed send and shared across conversations; markdown has no links, nested lists, language labels or
   highlighting; older entries beyond 200 cannot be loaded.
2. **Spatial context is a separate tab.** The 3D scene, the fleet table and the inspector cannot be seen together, so finding a guest
   in space, reading its exact figures and acting on it are three screens.
3. **Time is per panel.** Sparklines, the Trends chart, the inspector's performance section and the Watch feed each have their own
   clock; nothing compares guests at one instant.
4. **The look is functional but flat.** Intersect's paper-and-lime is excellent for documents; for an always-on operations console the
   owner preferred Atlas's dark teal, physical hardware and measured motion.

## 2. Goals, non-goals, anti-goals

**Goals**
- G1 One screen answers *where* (host band and guest map), *which guest* (map and table, one selection), *how much* (exact table and
  inspector) and *what next* (inspector, agent, reviews), without switching tabs.
- G2 The agent chat is a first-class, comfortable reading and writing surface: stable scrolling, rich safe rendering, visible runtime
  state, drafts that never get lost.
- G3 The 3D environment becomes the centrepiece: a tactile, lit, interactive model of the lab whose every motion is backed by data.
- G4 A shared clock across Signals, inspector, table and map, honest about resolution and coverage.
- G5 No regression: every current route, key, preference and safety rule still works (parity map in section 9).

**Non-goals (this programme)**
- Phones and the TV wall display (owner: Mac browser only). Narrow-window behaviour stays usable, nothing more.
- New telemetry collection or faster polling to match the mock-up. We show what the broker already measures.
- Any new approval path. Approval stays only on the broker page; the console links there.

**Anti-goals (fail even if it looks right)**
- Wrong-target decisions made easier; a stale or historic reading shown as current; unavailable history drawn as zero; invented
  traffic, LEDs or component labels; flashing alarm loops; hover-only actions; a GPU required for basic work; whole-screen motion for
  routine polls.

## 3. Constraints carried from the project (unchanged)

- Plain ES modules, no framework, no bundler, no CDN; CSP `script-src 'self'; style-src 'self'; img-src 'self' data:`; no inline script or
  style; CSSOM for dynamic geometry.
- Every guest, model, report and tool string is rendered as text; markup only from our own fixed tag set (section 5.3 sets the new rules).
- Root `.js`, CSS and fonts are served without sign-in: no site values or secrets in `web/`; fixtures use RFC 5737 addresses.
- three.js stays vendored in a versioned folder (`web/vendor/r185/`), loaded lazily. **Addons are not byte-for-byte:** three's
  `examples/jsm` files import the bare specifier `three`, which needs an import map, and an inline import map is an inline script the CSP
  refuses. So each vendored addon gets ONE recorded mechanical rewrite (`from "three"` → `from "./three.module.min.js"`), with the upstream
  SHA-256 and the rewrite rule in its header, checked by a test that re-applies the rule to the upstream bytes. The static route regex,
  `inventory-test`'s whitelist and `build-mockup.mjs` (which inlines exactly two files today) are extended to the named addon files only.
- Raster images (PNG, JPEG, WebP ...) need the OWNER's SHA-256 in `.githooks/reviewed-images.txt`. **Design choice: ship no raster
  art in the first release.** The host, guests and lanes are procedural geometry, shaders and SVG (SVG is not an image under the hook).
  Astra generates concept stills to steer the look, and code-defined elements (SVG icon set, geometry and shader proposals) that we can
  ship. A raster asset can still be proposed later as one owner-approved batch if procedural work falls short. (Told to the owner in the
  first milestone summary, since they asked Astra to make images and 3D elements.)
- The headless pi-durable runtime keeps working when the browser is closed; the console never infers runtime state from its own stream.

## 4. Information architecture

### 4.1 The shell

```
┌ header (56 px) ─────────────────────────────────────────────────────────────────────────────┐
│ ◇ <host name>  Environment  Fleet  Signals  Host  Watch  More▾ │ agent ● working · stream ● live │ 2 reviews │ lock │ health │ ⌘K │ ◐ │
├──────────────────────────────── workspace ─────────────────────────┬──── dock (resizable) ────┤
│ the current view                                                   │ [ Inspector | Agent ]     │
│                                                                    │                          │
└────────────────────────────────────────────────────────────────────┴──────────────────────────┘
```

- **Primary views:** Environment (new default: host band + guest map + fleet table), Fleet (table full height), Signals (new), Host,
  Watch. **More:** Network, Backups, Log, Digest, Audit, Memory. Every current key keeps its meaning (F N E H B L W D A M; E now opens
  Environment, whose map is the 3D scene). New: S Signals, C agent dock, I inspector dock, ⌘K / Ctrl-K command palette, `.` pause motion.
- **The dock** (right, resizable, persisted width as today) holds either the Inspector or the Agent, switched by a two-segment control
  and keys I / C. At 1800 px and wider the dock can split vertically into both (owner's choice, persisted). Focus mode (Z) still hides the
  dock. This replaces the fixed chat column: the chat gets the dock's full height, and the workspace gets the width the chat column took.
- **The conversation rail** moves into the Agent dock: a conversation switcher (name, unread count, last active, running dot), archive
  and new conversation, refreshed every 30 s while visible.
- **Reviews (approvals)** become a header button with a count and a tray (popover anchored under it) holding the existing cards
  unchanged in content and actions. The Agent dock shows a one-line strip "1 review waiting: reboot db-01 → open" that never overlays the
  transcript. A `sleeping` tool still opens the tray's count pulse once (no loop).
- **Runtime evidence** (handoff table): the header shows two independent dots: *stream* (live / reconnecting since HH:MM / offline, last
  event time) and *agent* (idle / working / waiting for approval / compacting / stopped: reason / unknown), the latter from the `live`
  summary, never inferred from the stream.

### 4.2 Environment (default view)

Top band (about 45 % height, resizable): the **3D scene** (section 6) showing host, Mac side, storage, backups and network lanes with
guests. Below it the **fleet table** (current fleet.js, reconciled in place, same filters, sort and columns). Selecting in either selects
in both and opens the inspector in the dock; sorting the table never reflows the map. A filter dims non-matching guests in the map but
keeps urgent markers at full strength and shows "N urgent outside filter" (critique A4).

### 4.3 Fleet

The current Fleet tab, full height, unchanged in behaviour, restyled. It remains the no-WebGL equivalent of the map.

### 4.4 Signals (new, section 7)

### 4.5 Host and Watch

Host keeps every section (hardware, firmware, BIOS, Arc gaps, health, patching, Trends with Explain marks) and gains a **schematic**
of the chassis: an SVG drawn from the sensor list we actually read (fans by iLO name, temperature sensors grouped by zone, the
controller and its slot sensor separately), never generic LEDs. The sensor list stays authoritative and complete.

Watch keeps duties, incidents, reports and the feed and gains a **guest swimlane** (the report timeline component, reused) for the
visible window: facts as marks, intervals with observed bounds, "first observed" when the transition is unknown.

## 5. The agent dock (chat v2)

### 5.1 Layout

- Header: conversation switcher, run-state chip, "load earlier" when the transcript does not start at the conversation's first entry.
- Transcript: single scroller with **stick-to-bottom only when already within 48 px of the bottom**; otherwise new entries increment a
  "N new ↓" pill; Home/End and PageUp/PageDown when focused; scroll position kept per conversation in memory.
- Live run: rendered **in place as a provisional entry at the end of the transcript** (not a separate row), as markdown, throttled to
  4 renders a second, marked "streaming". The `live` summary carries no turn or entry id and a run emits several entries, so matching
  is positional: the provisional node always sits after the last durable entry; when a durable ASSISTANT entry arrives during the run it
  is inserted before the provisional node, and the provisional text resets to what the next `live` event says (the partial restarts per
  model message). When the run ends (`busy` false) the provisional node is removed. Scroll anchoring keeps the reader's position if they
  are not following. If this proves unreliable in the fixture tests, the separate live row stays as the fallback. Tool activity is a compact timeline inside the provisional entry: each tool as a row with
  name, status (running spinner, done tick, error), duration, and an expandable argument summary.
- Composer: auto-growing textarea (3 to 12 lines), **draft per conversation** saved to localStorage on input (debounced), restored on
  failed send (the text is cleared only after the POST succeeds), Up-arrow recalls the last sent message when the field is empty, a
  context chip row ("about: db-01, web-01" from Ask agent / fleet selection) that the owner can remove, a visible "stop following" when
  the transcript is scrolled up. Sending stays explicit (Enter / button).

### 5.2 Older entries

New agent route `GET /api/conversations/<name>/entries?before=<id>&limit=100` (same `simplify` and scrub as the stream; read-only;
session + CSRF rules as other GETs). "Load earlier" prepends and keeps the reading position (scroll anchoring by measuring the first
visible entry before and after). The `gap` hint becomes this button.

### 5.3 Rendering (safe rich text)

A new `richtext.js` replaces `md()` for the chat (Log keeps the old one until moved): a small block/inline parser that **builds DOM
nodes directly** (no `innerHTML`), supporting nested lists, tables with alignment, block quotes, headings, task lists, strikethrough,
inline code, fenced code with a language label, line numbers on long blocks, wrap toggle and a copy button, and **syntax highlighting**
by a tiny tokeniser for sh, json, yaml, ini/toml, ts/js, python, diff and log lines (spans with classes, text nodes only).
- **Which entries:** only ASSISTANT entries and compaction summaries go through `richtext.js`. User entries stay plain text; tool
  results stay highlighted JSON or plain text, never parsed as markdown.
- **Links (lead's ruling, before review):** model text can relay guest text, so a link is a new channel (a guest-planted "Approve in the
  broker window" pointing elsewhere is the failure case). External `http:`/`https:` URLs become links only in the form whose **visible
  text is the full URL itself** (a `[label](url)` shows the label as plain text followed by the full URL as the link); never for private,
  loopback or link-local hosts, never for the broker's origin (approval stays a fixed console link built from a checked plan id);
  `rel="noopener noreferrer"`, new tab. Any other scheme stays text.
- **Entity chips:** a VM name, plan id (`p-…`), memory id (`m…`) or conversation name that matches a **current** known identity becomes a
  chip that selects it (VM → map + inspector; plan → review tray; memory → Memory tab). Matching is exact against the current fleet,
  never fuzzy, and a renamed or unknown name stays plain text.
- **Images and charts:** the agent cannot ship pixels into the page. Instead, two safe sources:
  1. **Live charts by reference.** A fenced block ` ```chart ` holding a JSON object `{ "series": [...], "range": "6h" }` (series names as
     the metrics route already accepts) is drawn by the console with its own `metrics.js` from the broker's data, captioned "drawn by
     the console from broker data", with a fallback to the JSON text if the series is unknown. The model chooses *what* to show; the data
     never comes from model text. Teaching the agent to emit these blocks is a change in `src/prompts/`, which moves the prompt version,
     restarts the eval's baseline block series, voids lesson-trial history for the new combination and holds the `set-model.sh` gate for a
     week. So the console side ships first (it renders blocks if they appear) and the prompt change waits until R1's first E3 week has
     ended, as its own decision.
  2. **Tool results that are images.** Restore-proof screenshots already served by `/api/restores/<uuid>/screenshot` can be shown inline
     when a tool result names one; nothing else.
  Raw `![...](...)` stays text.
- Tool calls: a collapsed card per call (name, short argument summary up to 120 characters, expand for full JSON highlighted); tool
  results keep `<details>` with JSON highlighted and size shown.
- Compaction summaries: a distinct folded card "earlier conversation compacted".

### 5.4 Motion in the chat

Entry fade-and-rise 160 ms; tool row status transitions; the streaming caret; the "N new" pill slides in. All disabled under
`prefers-reduced-motion` and the console's motion switch.

## 6. The environment scene (3D v2)

Keep `scene3d-layout.js`'s deterministic topology rules and the honesty rule ("nothing moves unless data says it is happening"); rebuild the
look and add interaction.

### 6.1 Look

- **Lighting and materials:** physically based materials, an environment map generated in-browser (`RoomEnvironment` + `PMREMGenerator`
  from three's addons, vendored), soft contact shadows under blocks, tone mapping. Dark teal ground with a fine grid that fades with
  distance; network lanes as light strips with a subtle emissive core.
- **Selective bloom** (`EffectComposer` + `UnrealBloomPass` + `OutputPass` from three's addons) only on emissive accents: selection ring, active flow
  particles, fault markers. Off under reduced motion and on low-power fallback; a quality setting (High / Balanced / Low) with automatic
  step-down when frame time stays above 22 ms.
- **The host** as a procedural, recognisable *tower server* body (the HPE ML150 Gen9 is a tower; the mock-up's 2U rack is not our
  hardware), drawn schematic: front bezel, drive cage with the bay count the controller reports, fan positions only where the iLO names
  them. Labelled "schematic". Temperature tint on zones uses real sensor readings.
- **Guests** as glass blocks whose inner fill height is the current metric (CPU by default; switchable to memory, net rx, disk write) with
  the number printed on the label; unknown = hatched, never empty-as-zero; halted = wire ghost; markers keep glyph + word.

### 6.2 Interaction

- Orbit, pan, zoom as now; **camera presets** (Front, Angle, Top) and a smooth return; the owner's camera is never moved by data.
- **Hover** lifts a block and shows a compact tooltip (name, power, metric, issue); **click** selects (map, table and inspector together)
  with one settling ring (750 ms).
- **Show connections** (the critique's renamed Trace): highlights a guest's lanes and the other guests on them; Esc resets.
- **Layers:** with a guest selected, the host band separates into four plates (CPU, memory, network, disk) floating above the host, each
  with its exact reading, a sparkline on the plate (canvas texture), unit and keyboard target; 620 ms separation; reduced motion = final
  state. Plates are labelled as an abstraction ("not physical placement").
- **Time scrub:** when Signals pins a time, blocks show the pinned reading with a visible "14:02 replay" banner on the scene; current
  power, issues and new urgent markers stay current.
- **Measured flows:** existing flow definitions kept; particles get trails and speed scaled to the measured rate band (three bands, with
  a legend), only for measured activity. (Note, 2026-12-22: the trails were dropped (the owner's decision, after Codex 013). The heads, the three
  bands and the legend stay.)
- **Keyboard and text equivalent:** the DOM overlay buttons stay; a "list" toggle shows the searchable text equivalent; WebGL failure
  falls back to the table with a callout.

### 6.3 Performance

**Idle budget, now that the map is on the default view:** today the scene polls only while the 3D tab is open. On Environment it would
poll whenever the console is visible, so its tick stays at 10 s with at most 3 `vm-stats` calls, shares the fleet model and panel caches
with the table instead of fetching its own, and stops when the page is hidden. Target: at most 20 requests a minute from the whole
console while it sits visible and idle on Environment; zero while hidden (measured in the ui test by counting mock-api calls).

Render on demand as now; target 60 fps while interacting on the Mac, idle at 0 fps when nothing moves; bloom and shadows only at High; the
scene stops when hidden. Measured in the scene test (frame time printed, GPU run with `--gpu`).

## 7. Signals and the shared clock

- **Heatmap:** rows = eligible guests (grouped by network, stable order), columns = time buckets; one metric at a time (CPU, memory used,
  net rx, net tx, disk read, disk write). **Window and resolution from the broker's actual data:** default 1 h at 1-minute buckets (raw
  tier), 24 h at 5 minutes, 7 d at 1 hour; the header states window, bucket, aggregation (mean of samples per bucket), time zone and
  coverage ("14 of 17 guests reporting"). Null buckets are drawn hatched; halted is its own state; sandboxes and restore copies listed
  with "history not collected" (A2).
- **Series and units (checked in `broker/metrics-wire.ts` / `metrics.ts`):** per VM `vm.<uuid>.cpu` (percent of the VM's OWN vCPUs, the mean
  over its vCPUs, not of the host), `mem_used_mib`, `disk_read_bps`, `disk_write_bps`, `net_rx_bps`, `net_tx_bps`; raw kept 48 h, 5-minute
  rollups 90 days for vm.*, hourly 400 days; a capped answer is bucketed in SQLite with nulls for empty runs; at most 1,000 points per
  series and 80 series per request (self-test checks 80 × 1,000 under 1 s). Rows, chips and cursors are keyed by **VM uuid**, never by
  name; a series whose uuid no longer matches a current VM is shown as "removed or renamed", with its historic label kept separately.
- **Query plan:** one metric for all guests per request, in chunks of at most 80 series (the route's limit), cancelled when the metric or
  window changes; stale answers never change the selection (A1, query shape).
- **Shared cursor:** drag or keys (← → move one bucket, Shift ×10) pin an instant; the header turns into a time banner "Replay 14:02 UTC ·
  Resume"; the inspector's performance section, the table's metric column and the map's blocks follow the pin; current power, issues and
  reviews never do (handoff table). New urgent findings still appear while pinned.
- **Peak** = highest bucket value among reporting guests, stated with population and aggregation ("highest 5-min mean among 14 reporting
  guests"). **Closest trend** is deferred: the paired comparison chart ships (compare two guests on one metric, common scale); automatic
  matching waits until there is a no-match and coverage design we trust (A7).

## 8. Visual system

- A new **Atlas theme** (dark, default) as a third `data-theme`, with its tokens mapped onto the console's existing token names so every
  module keeps working: canvas `#05141D`, surface `#0A1B26`, inset `#051019`, focus mint `#75F5D2`, attention amber `#FFCC73`, fault coral
  `#FF918D`, comparison blue `#A8CFFF`; Instrument Sans and JetBrains Mono (already vendored); tabular figures. Intersect light and dark
  stay selectable (theme control cycles Atlas → Light → Dark). Contrast checked to WCAG AA for text in all three.
- Colour roles never shared: mint = selection/focus, amber = attention, coral = fault, blue = comparison, data magnitude = a single
  sequential ramp. Every state also has a glyph and a word.
- Motion tokens: 160 / 320 / 620 / 750 ms with `cubic-bezier(.2,0,0,1)`; one global "motion" switch (header `.`) that also obeys
  `prefers-reduced-motion`; pausing motion never pauses polling.

## 9. Parity map (nothing lost)

| Today | After |
|---|---|
| Tabs F N E H B L W D A M | Same keys; N B L D A M live under More and still open directly by key |
| Conversation rail, archive, select, new | Agent dock switcher with the same actions |
| Approvals above the transcript | Reviews tray (same cards and actions) + one-line strip in the dock |
| Inspector drawer over the tab, keys 1-8, [ ] | Inspector in the dock, same sections and keys |
| Focus mode Z | Hides the dock |
| Theme and density | Theme cycles three; density unchanged |
| Host mini in the rail | Header health/lock chips + Host view |
| Explain this, Digest, Audit, Memory, Backups, Log | Unchanged content, restyled |
| 3D tab E | Environment view's map (E), plus full-height option |

## 10. Delivery phases (each shippable on its own)

1. **Foundation:** Atlas theme, header and More menu, dock (Inspector | Agent), reviews tray, runtime evidence, command palette.
2. **Agent dock:** scrolling, in-place live entry, drafts, richtext with highlighting, chips, chart blocks, load earlier (agent route).
3. **Environment:** 3D v2 look, interactions, map + table + dock together, Layers.
4. **Signals:** heatmap, shared clock, peak, comparison.
5. **Host schematic and Watch swimlane.**

Each phase: build in a worktree with the SDD method, browser tests extended first (ui-test, scene3d-test), screenshots for Codex review,
deploy with `up.sh` only (no broker change except phase 2's read route if it must live in the broker: it does not; it is the agent's).

## 11. Questions for the critic

Q1 Dock vs. third column: is a switchable dock (Inspector | Agent) right for a 1440-1920 px Mac screen, or should the agent stay
visible beside the inspector by default?
Q2 Environment as the default view with the map above the table: how tall should the map be by default, and is the table below it
enough, or does Fleet need to stay the default?
Q3 The "wow" budget in 3D: which two or three effects give the most delight per cost without becoming decoration (bloom on accents,
contact shadows, block glass with metric fill, Layers, flow trails, camera presets)? (Flow trails were dropped on 2026-12-22.)
Q4 Chart blocks in chat: is the "model chooses the series, console draws broker data" contract clear enough to the owner, and how should
the chart look so it cannot be mistaken for model-made content?
Q5 Signals default window: 1 h of 1-minute buckets vs 6 h of 5-minute buckets as the opening view.
Q6 What would you cut first if this ran long?

## 12. Revisions after review 001 (binding; they override earlier sections where they differ)

Codex review 001 ("revise before proceeding", 7 major findings, all accepted) is in the handoff folder (`review/001-plan/review.md`,
`disposition.md`). The decisions:


| ID | Disposition | What changes in draft 2 |
|---|---|---|
| 001-01 | Accepted | VM names in prose are never identity chips. They become an explicitly labelled **"find <name>"** search affordance (current-name search, visibly a search). Only immutable ids (plan `p-…`, memory `m…`) become selecting chips, and a plan chip opens the CURRENT broker record or "no longer pending". |
| 001-02 | Accepted | No provisional entry in the transcript. Progress lives in a separate **activity strip** above the composer (reviewer's Q9 agent idea 1): transient, labelled, markdown-rendered partial, tool lifecycle, last confirmed entry. Durable entries only in the transcript, one per id. Sends have three states: sending, accepted (2xx), unknown (network failure). The draft is kept with its `request_id` until accepted; "unknown" offers **Check** (re-reads the stream for the user entry) before **Retry with the same request id** (the agent treats a repeated request id as the same send). Edits during an outstanding send are kept as the next draft. |
| 001-03 | Accepted | Four independent identities: workspace selection, conversation (and draft target chips), batch selection, open review. Selecting a guest while Agent is open updates the Inspector in the background (its toggle shows "Inspector · db-01") and never switches the dock. Draft context chips change only by an explicit action. |
| 001-04 | Accepted | Encodings split: block fill = measured value at the shown instant (hatched = no sample, with "no sample" in words); outline style = CURRENT power (ghost = halted now); a pinned instant inside a recorded outage shows "down (recorded)" from the availability store; a gap without an outage record stays "no sample", never "down". Bucket bounds and date on the replay banner and every pinned label. |
| 001-05 | Accepted | Review count and critical status stay in the header through replay. The tray always says "current broker record, read HH:MM:SS"; cards keyed by plan id + digest: a digest change replaces the card with a visible "changed since you opened it" note. Decision, execution and verification are separate lines ("executed · verification pending" until fresh inventory is newer than the execution). |
| 001-06 | Accepted | Parity map completed: Passkeys and Sign out (header account menu), delegated-window cue (header chip, visible with the dock closed), model indicator (in the runtime evidence panel and its compact chip), Watch count (header), slash search, bulk actions, lock vs delegated authority as two chips. |
| 001-07 | Accepted | Budget re-set and measured, not assumed: target at most 30 requests a minute visible and idle on Environment with 29 guests, 0 while hidden; vm-stats sampling covers only on-screen running guests; every block's label carries its sample age when older than 3 minutes ("4 min old"), and flows stop with "flow data stale". Hidden: polling stops, the stream stays open (SSE), resume re-reads everything once. A ui-test counts requests over a fixed simulated window. |


**Also decided:** Agent dock 480-560 px and Inspector 400-450 px remembered separately; split opt-in at 1800 px; Environment default only for a
fresh preference; at least eight readable guest rows at 1440 x 920 and a scene collapse key; 3D effort order: glass blocks and typography,
Layers into a paired comparison, lighting/shadows/camera presets, then bloom (first to cut); no emissive lanes, hover = outline not lift,
bloom never on faults; temperature tint only on inlet, CPU 1 and CPU 2; fixed metric domains; chart blocks need an absolute interval (else
"live window, drawn now"), at most 6 fetched per view, lazily; Signals opens at 1 h of one-minute buckets with a per-bucket reporting count;
runtime evidence = two header chips plus one expandable evidence panel with "verification pending"; drafts in localStorage per conversation
(30 days, at most 50, cleared at sign-out, a failed write says "draft not saved").

**Reviewer ideas adopted:** activity strip and return point (phase 2); compare two guests in place with Layers, pull a lane forward
(phase 3, the latter a stretch); delta since a pinned sample and evidence snapshots in drafts (phase 4).

## 13. Revisions after review 007 (binding; they override earlier sections and earlier rulings where they differ)

Codex follow-up 007 (`review/007-followup/review.md`, the lead's `disposition.md`) showed two ordinary sequential two-tab failures and
an ambiguity in transcript recall. Built in Task 26.

**R7-A: drafts across tabs say what was sent and lose nothing. It supersedes R5-E's last-writer-wins for the draft TEXT** (R5-E still
governs the kept set and its ended ids, which every save merges).

1. The accepted marker names what was sent: the typed words, the guest chips (by uuid) and the guests left out past the cap, and the
   send's own time. An older marker never overwrites a newer one: markers are ordered by the time the owner pressed Send (then by
   request id), never by when a send settled.
2. A tab that learns another tab's send was accepted compares its own draft with it (text, chips and omission state: identical text
   with other chips is a different draft). The same draft: its field and chips clear, Enter sends nothing, the line reads "Sent from
   another tab" (the words in its description), and Up still recalls it (R6-U). A different draft: it stays, the line reads "Not sent.
   Another tab sent “…”" (never "Added to conversation" beside it), and Send stays available for a deliberate send.
3. The stored draft carries a revision. Before a tab writes its own text it re-reads storage; when the revision moved and the stored
   draft is a different, non-empty one, the stored draft is kept as one unsent entry ("Unsent draft from another tab": text, chips and
   omission state; it survives reload and comes back with Restore to draft into an empty draft only, R5-D) before this tab writes, and
   the tab says so. The same displaced draft is never kept twice. At most 10 such entries per conversation (and never past the kept
   list's 50): at the cap nothing is overwritten and the tab says "Draft not saved: another tab changed it". A send clears the stored
   draft only when storage still holds that tab's own revision or exactly what was sent. Texts and guest contexts are never merged.
   The revision is checked before each write; truly simultaneous writes remain the disclosed residual R6-H.
4. (Ruling T26-C1, fix round 1.) "Unchanged" means CLEAN: a draft not edited in this tab since it was loaded or last cleared is an
   inherited copy of the shared draft (a prefix of what the other tab went on to type, say). When another tab's send is accepted, a
   clean draft clears with "Sent from another tab" whatever its text, Enter sends nothing, and Up recalls the sent words with their
   chips. Only a draft edited in this tab that differs from the send reads "Not sent…". Clean fields do not follow other storage
   events: the rule applies at acceptance only.

**Disclosed residuals of R7-A and R7-B (Task 26):**

- A single tab can read "Another tab": the console knows which sends it made only in the page's memory, so a tab that reloads while its
  own send is out, then types a next draft, reads "Not sent. Another tab sent …" when that send settles. A per-tab id in sessionStorage
  would fix it, but a browser's "duplicate tab" copies sessionStorage, giving two tabs one id.
- R7-B's "Left out" notice lives in the page's memory only: after a reload the recalled text is still in the field but the notice is
  gone. The left-out line is still in the transcript, so nothing is lost.
- Same-page ABA: when another tab changes the draft and then changes it back to this tab's text, the revision has still moved, so this
  tab's next edit keeps a copy of (a prefix of) its own words as an "Unsent draft from another tab". It is harmless (deduplicated and
  recoverable) but noisy.
- Swapped roles under ruling T26-C5 ("clean" = not edited in this tab since it was loaded or last cleared; a save does not make a draft
  clean): when tab A typed and saved a prefix and tab B completed and sent it, A keeps its prefix and reads "Not sent…". Accepted,
  because the console never clears text typed in this tab; if that judgement is wrong, the cost is that the owner clears one stale
  prefix by hand.
- After a clean clear, a different stored draft (this tab's own unsent one, say) stays stored but out of sight; it comes back as an
  "Unsent draft from another tab" entry at this tab's next edit.
- Truly simultaneous writes (R6-H): the revision is checked before each write, so two tabs saving at the same instant can both keep the
  same displaced draft, which is then kept twice.

**R7-B: recall from the transcript leaves nothing out silently.** With no structured provenance (the CLI's, MCP's, another tab's or a
reload's backlog), a first line in the shape of the console's own About line (quoted, with or without a uuid) is left out of the field
VISIBLY: "Left out: “…”" above the field (the whole line and "the console may have written it" in its description) with "Put it back",
which inserts the line as plain text at the top (no chips, no identity restored). Structured recall of the console's own sends is
unchanged. No claim of lossless transcript recall.

**R7-C: cached cards say what was true then.** While approvals or delegations are unknown, cached plan and window cards show "deadline
recorded HH:MM" instead of a live countdown, and the plan footer reads "was waiting for your decision at the last good read"; a good
read puts the countdown and the present tense back.

**Status of phase 3 (2026-12-21).** Phase 3 (section 14, with section 15's revisions) is BUILT on the branch `feat/atlas-p3`: Tasks 1 to 10, with Task 9's bloom kept (its cut rule did not trip) and Task 10's stretch built. It is NOT deployed; its final review and Codex review 010 are pending.

## 14. Phase 3, Environment: scope and the lead's decisions (draft for Codex review 009)

Phase 3 rebuilds the Environment view's map (sections 6.1 and 6.2) on top of phase 1's map, table and dock, which already work
together (selection by uuid, the band, the `V` collapse key). This section turns sections 6 and 12 into a buildable scope. Where it
differs from section 6, this section and section 12 win.

**Section 12 already overrides section 6.** It wins in all of these:
- no emissive lanes;
- hover is an outline, never a lift;
- the idle budget is at most 30 requests a minute (not 20), with 0 while hidden;
- temperature tint appears only on inlet, CPU 1 and CPU 2;
- metric domains are fixed;
- effort order: glass blocks and typography, then Layers into a paired comparison, then lighting, shadows and camera presets, then bloom
  (bloom is the first thing to cut).

**P3-1 The look: glass blocks, trays and a label column.** These come from the 002 spike and concepts.
- **Blocks.** Each guest is a near-clear glass shell with an inner fill whose height is the chosen metric on a fixed domain. The metric
  is CPU by default and can be switched to memory used, net rx or disk write. The number sits in a DOM label with tabular figures.
- **States.**
  - No sample: a hatched full-height column with the words "no sample", never an empty fill.
  - Halted now: a dashed wire ghost with no shadow.
  - Fault: coral shell and edges, a glyph and a word, and never in bloom.
- **Trays.** Network lanes become solid, subdued trays the guests stand on. They show membership, not traffic. The sandbox tray has a
  dashed inset fence.
- **Labels.** They sit to the right of each block in two lines (name; metric and value), never over the block. Priority labels win
  collisions, and the rest fold into the "labels: auto" rule.

**P3-2 The tower host, drawn schematic.** A procedural tower body with a front bezel and a drive cage, plus a plate that says
"schematic". The cage draws exactly the disks the hardware view lists from the controller (bay ids such as `1I:2:1`, with status).
When the read fails it draws an empty cage reading "disks not read", never an invented count. Fans are drawn only where the iLO names
them. A temperature tint goes on the inlet, CPU 1 and CPU 2 zones, from real readings with their age. This replaces today's
rack-unit body; the ML150 Gen9 is a tower.

**P3-3 Interaction.**
- **Camera presets.** Front, Angle and Top, with a smooth return (620 ms; instant under reduced motion). Data never moves the camera.
- **Hover.** An outline plus a compact tooltip: name, power, metric with its age, issue.
- **Click.** Selects as now (map, table and inspector), with one settling mint ring (750 ms).
- **Show connections.** The guest's trays and the other guests on them are emphasised and everything else dims. Esc resets.
- **Text equivalent.** A "list" toggle gives a searchable text equivalent of the scene.
- **WebGL failure.** It keeps the table, with a callout naming the failure.
- **Filter-dim (section 4.2).** It is in phase 3: the fleet table's filter dims non-matching guests in the map, and a chip says
  "N urgent outside filter" so the filter never hides an urgent marker.

**P3-4 Layers and the paired comparison.**
- **Layers.** With a guest selected, Layers separates four plates (CPU, memory, network, disk) above the host. Each plate has the exact
  reading, its age, a sparkline, a unit and a keyboard target. The separation takes 620 ms (reduced motion shows the final state). The
  plates are labelled "an abstraction, not physical placement".
- **Compare.** Picking a second guest puts its plates beside the first, on a common scale, coloured blue for comparison.
- **Data.**
  - Plates and sparklines read the agent's existing metrics route by VM uuid: `vm.<uuid>.cpu`, `mem_used_mib`, `net_rx_bps`,
    `net_tx_bps`, `disk_read_bps` and `disk_write_bps` over the last hour, at most 60 points each.
  - It is one request for the two guests' series, sent when Layers opens or the selection changes, then refreshed every 60 s while
    Layers stays open.
  - No broker change.
- **Budget.** The Layers reads count in the idle budget: with Layers open on Environment the console stays at or under 30 requests a
  minute (measured).
- **Ending.** A series whose uuid no longer matches a current VM ends the comparison with "removed or renamed".

**P3-5 Lighting, shadows and the quality setting.**
- **Environment light.** The environment map is generated in the browser (RoomEnvironment through PMREMGenerator, intensity about
  0.55), with tone mapping and contact shadows.
- **Quality setting.** High / Balanced / Low, remembered.
  - Shadows and bloom only at High.
  - Automatic step-down when the frame time stays above 22 ms over 60 frames, shown as "quality lowered: slow frames".
  - The headless suite runs at Low with software GL, and asserts that High and Balanced build and render without errors. It does not
    assert frame times (the 60-VM test still prints them).

**P3-6 Add-ons, vendored without changing the CSP.**
- **Which files.** RoomEnvironment, EffectComposer, RenderPass, UnrealBloomPass, ShaderPass, Pass and MaskPass, plus CopyShader and
  LuminosityHighPassShader. OutputPass is not needed: selective bloom composites additively over a canvas that is already tone-mapped.
- **Where from.** They come from the same `three@0.185.1` tarball whose integrity the r185 header records.
- **Where they go.** They are copied into a NEW versioned folder `vendor/r185a/` beside the two core files, keeping the
  `addons/<dir>/` tree. The bare `three` specifier is rewritten to the folder's own `three.module.min.js` (one THREE instance).
- **What else changes.**
  - The agent's static allowlist (`src/ui.ts`) widens to exactly these files under the new folder, a fixed list rather than a pattern.
  - `build-mockup.mjs` inlines them.
  - `THREE_DIR` moves to the new folder.
- **Rules kept.** No CSP change, no import map, no inline script. Bloom is the last task; if it fails its budget it is cut and the
  add-on list shrinks to RoomEnvironment.

**P3-7 Measured flows (stretch).** Flow particles get short trails, and their speed follows the measured rate band (three bands, with a
legend). Only measured activity moves. Note, 2026-12-22: the trails were dropped (the owner's decision, after Codex 013).
The heads, the three bands and the legend stay.

**Pull a lane forward (stretch).** Pulling a lane forward raises one tray, with a multi-NIC note ("NIC 1 · private / NIC 2 ·
sandbox"). It is built only if P3-1 to P3-6 land within the fix-loop caps.

**Not in phase 3:**
- time scrub and the replay banner (phase 4, Signals);
- the host's Watch swimlane (phase 5);
- any raster image (the hatch and every texture are drawn in the browser, so no image needs the owner's hash);
- any broker change.

**Phase 1-2 leftovers.** They ship separately as a small composer branch ahead of phase 3 and do not wait for this review:
- R8-B: clear a conversation's status line when another tab's change drops its draft;
- after Up on the owner's own accepted send, the line reads "Recalled · Send sends it again" instead of "Added to conversation".

The untouched-second-tab residual (A1) stays a known limit. Fixing it needs a design for marking a mirrored field, and that design comes
with phase 4's shared clock at the earliest.

**Tests first.**
- `scene3d-test` gains checks for:
  - presets, including the return under reduced motion;
  - the plates' 620 ms and their final state under reduced motion;
  - compare, and its "removed or renamed" end;
  - hatched no-sample and the wire ghost;
  - filter-dim and the "outside filter" chip;
  - the list toggle;
  - the quality step-down, driven by an injected frame time;
  - part 2 under the production CSP with the new vendor folder: no CSP report, and no add-on requested before the map opens.
- `ui-test` counts requests over a fixed simulated window with Layers open.
- `scene3d-layout-test` covers the label column and the trays.

**Questions for the critic (009):**
1. Do the glass block's states (fill, hatched, ghost, coral) read as distinct without colour? Is "no sample" safe against being read as
   0?
2. Is Layers plus Compare on the host band the right home, or should Compare live in the Inspector?
3. Is the drawn drive cage, with exactly the controller's disks and an empty cage on a failed read, honest enough for a schematic?
4. Is filter-dim with an "urgent outside filter" chip the right guard against a filter hiding a fault?

## 15. Revisions after review 009 (binding; they override section 14 where they differ)

Codex review 009 (`review/009-phase3-design/review.md`, the lead's `disposition.md`) kept the direction and asked for three design
clarifications (Major) and three acceptance rules (Minor). All six are accepted.

**What the metrics route actually returns.** Read from `broker/metrics.ts`. It changes nothing in the broker.
- Each series comes back as `{ name, step: "raw" | "5m" | "1h", points: [[ms, value | null], …] }`.
- **Raw window.** Within the last 48 h the raw tier is used, with one sample per VM per minute at its real collection time.
- **Gaps.** An uncapped answer marks a gap with a null point wherever two stored samples are more than 3× the series' median interval
  apart.
- **Capping.** Only when the rows exceed `points` is the answer aggregated in SQLite into equal-width time buckets. Each run of empty
  buckets becomes one null.
- **Never collected.** A series the store has never seen comes back as `points: []`.
- **For Layers.** Phase 3 asks for the last 60 minutes with `points=120`, so the answer is never capped. The points are raw samples at
  their own times, and the aggregation is "none: one-minute samples".

**R9-A (009-01): one time grid, visible gaps, honest coverage.**
- **The grid.** Both guests' series go on one shared grid: the same 60-minute window, ending at the read time and cut into one-minute
  slots.
  - Each sample lands in the slot of its own timestamp.
  - A slot with no sample stays empty and is drawn as a gap. Lines never join across it.
  - Positions in an array are never compared.
- **Coverage per plate.** Each plate states it, for example "52 of 60 min".
- **The reading.** Each plate's figure is the newest sample, with its own age ("14:02, 1 min old"). The map block keeps its own vm-stats
  reading. When the two differ in time, the plate says "plate: 14:02 · map: 14:03"; neither is substituted for the other.
- **States kept apart.**
  - A measured 0 is "0" with its unit.
  - An empty series is "history not collected" (sandboxes, restore copies, or a guest newer than the collector).
  - A failed read is "not read · try again", which keeps the last good plates marked with their read time.
- **Units.**
  - CPU stays "% of its own vCPUs".
  - Memory shows MiB used, plus the percentage of its allocation only when the fleet model holds the allocation.
  - Network and disk are in bytes a second.
- **Domains.** They are fixed per metric. A common scale applies only between the two guests on the same metric.

**R9-B (009-02): two identities, bound responses, careful endings.**
- **Two uuids.**
  - The workspace selection (primary) and the comparison guest are separate uuids.
  - Compare is picked explicitly: a "Compare with…" action on the plates, then a pick on the map, in the table or the list. That pick
    never changes the primary selection, the Inspector, the camera, the table position or the Agent draft. Esc cancels the pick.
- **Bound responses.** Every Layers request carries its pair and window. A response whose pair or window is no longer active is dropped.
- **Renames.** A rename with the same uuid keeps the comparison and updates the name.
- **Endings.**
  - A comparison ends only when a SUCCESSFUL fleet read no longer holds that uuid. It then reads "Guest no longer in current
    inventory".
  - A failed fleet read shows "inventory not read · comparison unverified" and keeps the plates.
  - A guest with the same name is never substituted.

**R9-C (009-03): urgent markers survive every focus.**
- **No mode hides them.** Urgent markers and their labels are exempt from every dimming and label-suppression rule: the fleet filter,
  Show connections, a pulled lane, Layers, and label collisions.
- **One disclosure.** A single chip covers all three focus modes: "N urgent outside focus".
  - It counts distinct guest uuids.
  - It is a real button. Its list names each guest and its issue, and choosing one shows that guest without clearing the focus or
    changing the selection until the owner clicks.
  - It stays visible with the map collapsed (in the band header) and with Layers open.

**R9-D (009-04): block states compose.** Each property has its own channel, and the channels combine.

| Property | Shown as |
|---|---|
| Measured zero | An empty inner fill, plus "0" with its unit |
| Missing metric | A patterned interior, plus "no sample" |
| Halted now | A dashed outline, plus "halted" |
| Fault | Its own glyph, plus the issue word |
| Selection | A separate mint ring |

- **Label space.** A label never drops its state word or the three-minute age. Collisions fold into a counted, keyboard-reachable group.
- **Reduced motion.** It also stills the selection ring.

**R9-E (009-05): the cage tells read-failed from empty.**
- **Failed read.** The cage is drawn hatched with "disks not read".
- **Success with no disks.** The cage is drawn clear with "no disks reported".
- **Disks.** Reported disks are listed members carrying their bay id and status. They sit in reported order, never at a claimed physical
  position, and imply no chassis capacity.
- **Fans.** Named fans are listed on the host plate, not placed on the body.
- **Sensors.** A missing sensor shows no tint and no normal state.

**R9-F (009-06): comparison stays legible and spatial memory holds.**
- **Positions.** Opening or closing Layers or Compare never moves guests or the camera.
- **Layout.** Four aligned metric groups, each with named primary and comparison readings. The primary trace is solid and the
  comparison trace dashed, on the same domain, so they differ without colour.
- **Narrow fallback.** Below a minimum plate width (dock open at 1120 px, say, or 200 % zoom) the plates give way to a compact paired
  text table. It holds the same readings, ages and coverage, with the same keyboard access. The WebGL-failure path offers the same
  table.

**Quality step-down (009 note).** It measures only frames actually rendered, over active periods. A long idle gap with render on demand
can never trigger a downgrade.
