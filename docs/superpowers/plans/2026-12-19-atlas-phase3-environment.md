# Atlas phase 3 (Environment) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the Environment view's 3D map so it reads at a glance and reasons honestly. That means glass blocks, a schematic tower,
calm trays, presets and focus, Layers with a paired comparison, lighting with a quality setting, and optional bloom, with no broker
change.

**Architecture:** The map stays render-on-demand three.js r185 in plain ES modules under the strict CSP. New behaviour goes into small,
focused modules beside `scene3d.js` / `scene3d-gfx.js` / `scene3d-layout.js`:
- pure logic (state composition, series alignment, focus rules, quality) lives in DOM-free modules with Node unit tests;
- drawing stays in the gfx layer;
- the add-ons come from the same three@0.185.1 release, in a new versioned vendor folder with the bare `three` specifier rewritten.

**Tech Stack:** three.js 0.185.1 (vendored) and its add-ons (RoomEnvironment, EffectComposer, RenderPass, UnrealBloomPass, ShaderPass,
Pass, MaskPass, CopyShader, LuminosityHighPassShader). Plain ES modules, headless Chrome over CDP for browser tests, Node for unit tests.

**Spec:** `docs/superpowers/specs/2026-12-15-atlas-console-design.md`. Sections 14 and 15 are the scope; 15 overrides 14, and 12 overrides
6. Also read section 6 for the original intent and section 12's "Also decided". The 3D spike's notes (method only, not code to copy) are
at `/private/tmp/claude-501/s/524177001839/scratchpad/atlas/spike3d/NOTES.md`.

## Global Constraints

- **Scope.** No broker change, no CSP change, no import map, no inline script or style, and no raster image in the repository (the hatch
  and every texture are drawn in the browser).
- **Vendored files.**
  - Add-ons only from three@0.185.1. The npm `dist.integrity` must equal the value the r185 header records.
  - They go in a NEW folder `web/vendor/r185a/`, which also holds copies of `three.core.min.js` and `three.module.min.js`, byte for byte.
  - Every `from 'three'` / `from "three"` is rewritten to the folder's own `three.module.min.js` (one THREE instance).
- **Identity.** Guests are identified by VM uuid only. A name is never identity, and no same-name substitution is ever allowed.
- **Honesty.** Nothing moves without data, and the camera is never moved by data.
  - A failed read shows as "not read", never as empty or zero. No sample shows as "no sample", never as 0.
  - Ages show in words past three minutes ("4 min old").
- **Budget.** Idle and visible on Environment, at most 30 requests a minute, including Layers open. Zero while the page is hidden.
- **Motion.** Motion tokens are 160 / 320 / 620 / 750 ms with `cubic-bezier(.2,0,0,1)`. Reduced motion (the console's switch or
  `prefers-reduced-motion`) shows final states at once, the selection ring included.
- **Colour roles.**
  - mint `#75F5D2` = selection and focus only;
  - amber `#FFCC73` = attention;
  - coral `#FF918D` = fault;
  - blue `#A8CFFF` = comparison.

  Every state also has a glyph and a word. No emissive lanes. Hover is an outline, never a lift. Bloom never touches a fault.
- **Metric domains (fixed).**
  - CPU 0-100 % of the VM's own vCPUs;
  - memory 0-100 % of its allocation, or MiB with no fill when the allocation is unknown;
  - net rx 0-125 MB/s on a log scale;
  - disk write 0-500 MB/s on a log scale.
- **Text.** Guest, model and tool text is rendered with `textContent` only. British English in copy and comments.
- **Keys (ruling P3-K).** New map keys are handled by the map region's own keydown while focus is inside `#scene3d`, never added to the
  shell KEYMAP (1-8, c and l are taken there): `P` presets, `T` list, `O` connections, `Y` Layers, Esc resets.
- **Repository rules.**
  - No site values (addresses, MACs, VM names) in tracked files; fixtures use the mock's invented names. The pre-commit hook enforces
    this; never `--no-verify`.
  - Never import `broker/broker.ts` or `agent/src/main.ts`. No Keychain tests.
  - Browser suites run one at a time. Kill only orphaned headless Chrome (ppid 1) after each run.
- **Tests per task.**
  - Units in `web-dev/scene3d-p3-units-test.mjs` (new; Node, no browser).
  - The browser checks in `web-dev/scene3d-test.mjs` and `web-dev/ui-test.mjs`, plus `web-dev/scene3d-layout-test.mjs`.
  - Each task adds its checks FIRST and shows them failing.
  - At the end of each task: the full ui-test, scene3d-test, layout test, `node projects/management-agent/agent/tests/tools-test.ts`, and
    `.githooks/pre-commit --all`.

## Review Focus

1. **A guest whose metrics series is empty because it was never collected (sandbox, restore copy, new guest) while it runs.** Its plate
   must say "history not collected", never "0" or "not read". Pinned in Task 6 (`alignSeries` unit) and Task 7 (browser).
2. **Rapid pair changes with replies arriving out of order.** A late reply for an older pair must never fill the current plates. Pinned
   in Task 6 (`layersRequest` token) and Task 7 (reverse-order delivery).
3. **An urgent guest appearing while any focus is active, with the map collapsed.** The "N urgent outside focus" chip must stay visible
   and reachable. Pinned in Task 5.
4. **A long idle gap followed by one slow frame.** Quality must not step down. Pinned in Task 8 (`qualityStep` unit with idle gaps).
5. **The hardware read failing after a good read.** The cage must turn hatched "disks not read" with the last-read time, never keep
   showing stale disks as current. Pinned in Task 3.

---

### Task 1: Vendor the add-ons in `vendor/r185a/` and serve them

**Files:**
- Create: `projects/management-agent/agent/web/vendor/r185a/` (two core copies; `addons/environments/RoomEnvironment.js`;
  `addons/postprocessing/{EffectComposer,RenderPass,UnrealBloomPass,ShaderPass,Pass,MaskPass}.js`;
  `addons/shaders/{CopyShader,LuminosityHighPassShader}.js`; `README.md` stating the origin, the integrity value and the rewrite rule).
- Create: `projects/management-agent/agent/web-dev/vendor-addons.mjs`, the reproducible copier. It takes `--tarball <tgz>` and checks the
  integrity, then copies the closure and rewrites the specifier. `--check` re-verifies the folder against the tarball.
- Modify: `projects/management-agent/agent/src/ui.ts` (`STATIC`): allow exactly the 11 files above under `vendor/r\d{1,4}[a-z]?/`. This
  is a fixed list of names, not a wildcard; the old `r185` stays served.
- Modify: `projects/management-agent/agent/web/scene3d.js`: `THREE_DIR = "vendor/r185a"`.
- Modify: `projects/management-agent/agent/web-dev/build-mockup.mjs`:
  - accept the `r\d+[a-z]?` folder;
  - single-file mode: inline every add-on and load it through blob URLs in dependency order, rewriting each relative specifier to its
    dependency's blob URL;
  - `--folder` mode: copy the tree.
- Test: `projects/management-agent/agent/tests/tools-test.ts` (the static allowlist), `web-dev/scene3d-test.mjs` part 2.

**Interfaces:**
- Produces: `web/scene3d-addons.js` exporting `async function loadAddons(dir: string): Promise<{ RoomEnvironment, EffectComposer,
  RenderPass, UnrealBloomPass }>`. It imports lazily from `./${dir}/addons/…` and is called only when the map is first drawn.

- [ ] **Step 1: Get the tarball.** The spike's unpacked copy is at `…/scratchpad/atlas/spike3d/_npm/`. Use it ONLY if its
  `package.json` version is 0.185.1. Re-pack it, or point the copier at the unpacked folder (`--from <dir>`). Never download anything
  new without asking the controller.
- [ ] **Step 2: Write failing checks.**
  - tools-test: `GET /vendor/r185a/addons/postprocessing/UnrealBloomPass.js` is served, `/vendor/r185a/addons/postprocessing/OutputPass.js`
    is 404, and `/vendor/r185a/addons/../../app.js` is 404.
  - scene3d-test part 2:
    - "add-ons load under the production CSP with no CSP report";
    - "no add-on is requested on another view or with the band collapsed";
    - "one THREE instance: `addons.RoomEnvironment` builds a scene that `PMREMGenerator.fromScene` accepts".
- [ ] **Step 3: Run them.** Expected: FAIL (404, and THREE_DIR still r185).
- [ ] **Step 4: Implement** the copier, the folder, the allowlist, `loadAddons` and build-mockup. Run `node web-dev/vendor-addons.mjs
  --check`. Expected: `OK 11 files, 0 bare specifiers, integrity sha512-…` equal to the r185 header's.
- [ ] **Step 5: Run the end-of-task suite.** Expected: all pass. The scene looks unchanged.
- [ ] **Step 6: Commit.** `Atlas P3 Task 1: three r185 add-ons vendored in vendor/r185a (specifier rewritten, fixed allowlist, lazy loader)`.

### Task 2: Glass blocks, state composition, metric chooser, trays and the label column

**Files:**
- Create: `projects/management-agent/agent/web/scene3d-look.js` (pure, no THREE): state composition and label text.
- Modify: `web/scene3d-gfx.js` (glass shell and inner fill with `MeshPhysicalMaterial`, a hatch drawn to a canvas texture, the dashed
  wire ghost, coral fault edges, trays replacing lane strips, the sandbox tray's dashed inset fence).
- Modify: `web/scene3d-layout.js` (label column positions to the right of each block; tray rectangles).
- Modify: `web/scene3d.js` (metric chooser in the toolbar: `metric · CPU / memory / net rx / disk write`, remembered in localStorage key
  `atlas.scene.metric`; DOM labels in two lines).
- Modify: `web/scene3d.css`.
- Test: `web-dev/scene3d-p3-units-test.mjs`, `scene3d-layout-test.mjs`, `scene3d-test.mjs`.

**Interfaces:**
- Produces:
  - `blockState(row, sample, now): { fill: number | null, missing: boolean, halted: boolean, fault: { glyph: string, word: string } |
    null, ageWords: string | null }`;
  - `labelLines(row, state, metric): [string, string]`;
  - `METRICS = ["cpu", "mem", "netrx", "diskw"]`;
  - `metricValue(metric, row, sample): { value: number | null, unit: string, frac: number | null }`.

  Task 5 and Task 7 use these.

- [ ] **Step 1: Write failing units.**
  - `blockState`:
    - measured 0 gives `fill 0, missing false`;
    - null gives `fill null, missing true`;
    - halted with a stale sample gives `halted true, fill null`;
    - "service down" gives `fault.word "service down"`.
    - The combinations from R9-D (missing+fault, halted+fault) keep both flags.
  - `labelLines`: line 2 never drops "no sample", "halted" or the age; "0 %" appears for a measured 0.
  - `metricValue("mem")` with no allocation gives `frac null`, unit "MiB".
- [ ] **Step 2: Write failing layout and browser checks.**
  - layout: "labels sit right of their block, never overlapping another block"; "each lane is one tray whose rectangle holds its
    blocks"; "the sandbox tray carries a fence".
  - scene3d-test:
    - a combined-state fixture shows zero, max, missing, halted, fault and missing+fault together at Top and Front;
    - each block's label text carries its state word, and the `#s3-summary` text names every state;
    - the metric chooser switches fills and is remembered across reload;
    - at 60 guests in Top view, colliding labels fold into a counted group button ("+N") whose list keeps every state word and age,
      reachable by Tab.
- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement.** Glass: per the spike's notes, tint lerped 80 % to white, attenuation distance 9, fill in the lane colour.
  Hatch: an alpha-tested stripe canvas texture. Ghost: dashed `LineSegments`, no shadow.
- [ ] **Step 5: Run the end-of-task suite.** Expected: all pass.
- [ ] **Step 6: Commit.**

### Task 3: The schematic tower host (R9-E)

**Files:**
- Create: `web/scene3d-host.js`. It holds pure `hostModel(hardware, readOk, readAt, now)` and the gfx builder `buildTower(THREE, model)`
  used by gfx.
- Modify: `web/scene3d-gfx.js` (replace `buildHost`), `web/scene3d-layout.js` (`HOST_Z`, the tower footprint), `web/scene3d.js` (read
  `view("hardware")` on the scene tick at most every 60 s; the scene already shares `panelCache` for host).
- Test: units and scene3d-test.

**Interfaces:**
- Produces: `hostModel(...) -> { cage: "listed" | "empty" | "not-read", disks: { bay: string, status: string, ok: boolean }[],
  fans: string[], tint: { inlet: number | null, cpu1: number | null, cpu2: number | null }, readAtWords: string | null }`.

- [ ] **Step 1: Write failing units.**
  - Disks `[["1I:1:1","OK"],["2I:1:3","Failed"]]` (non-contiguous) list two members in that order with `ok` false on the second.
  - `disks: []` with a good read gives `cage "empty"`.
  - A failed read gives `cage "not-read"`, with `disks` kept only as the last-read list and its time in words.
  - A missing inlet sensor gives `tint.inlet null`.
- [ ] **Step 2: Write failing browser checks.**
  - "the host plate reads schematic";
  - "a failed hardware read shows a hatched cage and 'disks not read'" (mock `hwVariant` error);
  - "a good empty read says 'no disks reported'";
  - "a failed disk shows its bay id and 'Failed' in words";
  - "fans are listed by name on the host plate".
- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement.** A procedural tower (front bezel, drive cage drawn as a frame holding one slab per reported disk in order,
  no slot geometry) plus a "schematic" DOM plate. Tint only on the three zones; no reading means no tint.
- [ ] **Step 5: Run the end-of-task suite.** Expected: all pass, including the 60-VM frame print.
- [ ] **Step 6: Commit.**

### Task 4: Interaction (presets, hover outline, settling ring, list toggle, WebGL callout)

**Files:**
- Modify: `web/scene3d.js` (toolbar buttons `Front`, `Angle`, `Top`, `list`; key `P` cycling Front, Angle and Top, and `T` for the list;
  both scene-local, ruling P3-K), `web/scene3d-gfx.js` (`setPreset(name, ms)`, hover outline via an `EdgesGeometry` overlay, a ring of 750 ms
  that settles once), `web/scene3d.css`.
- Test: scene3d-test.

**Interfaces:**
- Produces: `gfx.setPreset(name: "front" | "angle" | "top", ms: number): void`. ms is 0 under reduced motion. Also the list panel
  element `#s3-list`: a `<table>` with a search input, one row per guest (name, power, metric and age, issue), whose rows select by uuid.

- [ ] **Step 1: Write failing checks.**
  - "presets move the camera to three distinct poses in 620 ms and back with Angle";
  - "under reduced motion the preset is applied in one frame";
  - "a data tick never changes the camera matrix" (shift the mock clock, then compare);
  - "hover draws an outline and the block's y does not change";
  - "the hover tooltip shows name, power, metric with its age, and issue";
  - "select shows the ring once; under reduced motion the ring has no animation";
  - "the list toggle shows every guest with state words; typing filters; Enter on a row selects that uuid in the table";
  - "a forced WebGL failure shows the callout 'map unavailable: <reason> · the table below has every guest'".
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the end-of-task suite.** Expected: all pass.
- [ ] **Step 5: Commit.**

### Task 5: Focus modes and the urgent disclosure (R9-C)

**Files:**
- Create: `web/scene3d-focus.js` (pure).
- Modify: `web/scene3d.js` (Show connections: a button on the card plus key `O` on a selected guest (scene-local, ruling P3-K), with Esc to reset; filter-dim fed
  by the fleet table's current filter), `web/fleet.js` (an exported read-only `currentFilterUuids(): Set<string> | null`; null = no
  filter), `web/shell.js` (the chip in the band header so it stays visible while collapsed), `web/scene3d.css`.
- Test: units, scene3d-test.

**Interfaces:**
- Consumes: `blockState` (Task 2).
- Produces: `focusSet({ filter: Set<string> | null, connections: string | null, lane: string | null, rows, networks }) -> { inFocus:
  Set<string>, dimmed: Set<string> }`, and `urgentOutside(rows, states, inFocus) -> { uuid: string, name: string, issue: string }[]`
  (distinct uuids). Task 10's pulled lane passes `lane`.

- [ ] **Step 1: Write failing units.**
  - With filter = net A, a fault on net B is in `urgentOutside`.
  - Connections on a multi-NIC guest put both of its networks in focus.
  - A guest urgent on two counts is listed once.
  - With no focus, `urgentOutside` is empty and `dimmed` is empty.
- [ ] **Step 2: Write failing browser checks.** The 009-03 retest:
  - filter to one network, Show connections on a multi-NIC guest, then inject a fault on an unrelated network with `__mock`;
  - the urgent block is NOT dimmed and its label stays;
  - the chip reads "1 urgent outside focus" and is a button; its list names the guest and issue;
  - choosing it shows the guest without clearing focus or changing the selection;
  - repeat with the band collapsed (`V`) and with no fleet filter;
  - clearing focus restores the previous working state.
- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run the end-of-task suite.** Expected: all pass.
- [ ] **Step 6: Commit.**

### Task 6: Layers data (alignment, coverage, bound requests) (R9-A, R9-B data)

**Files:**
- Create: `web/scene3d-layers-data.js` (pure, plus one fetch helper that takes `view` as a parameter).
- Modify: `web-dev/mock-api.js` (a `layersVariant` for `/api/view/metrics` with `vm.*` series: "staggered", "gap10", "zero",
  "uncollected", "error", plus a delay hook for reverse-order delivery).
- Test: units, ui-test (budget).

**Interfaces:**
- Produces:
  - `alignSeries(points: [number, number|null][], to: number, minutes = 60) -> { slots: (number | null)[], coverage: number, newest: {
    at: number, value: number } | null }`. Slot i covers `[to - (60 - i) min, to - (59 - i) min)`; each sample lands by its own
    timestamp.
  - `seriesState(answer, ok: boolean) -> "ok" | "not-collected" | "not-read"`.
  - `layersRequest(pair: { a: string, b: string | null }, to: number) -> { token: string, query: string }`. The query is
    `?series=vm.<a>.cpu,…&from=<ISO>&to=<ISO>&points=120`, with the six series per uuid.
  - `acceptAnswer(activeToken: string, token: string) -> boolean`.
  - `pairEnded(pair, fleetReadOk: boolean, fleetUuids: Set<string>) -> "ok" | "gone" | "unverified"`.

- [ ] **Step 1: Write failing units.** These are the 009-01 and 009-02 retests at data level:
  - two series sampled at :10 and :40 past each minute align to the same slots;
  - a 10-minute gap gives 10 nulls and coverage 50 of 60;
  - a true 0 gives value 0, not null;
  - `points: []` gives "not-collected";
  - a failed read gives "not-read";
  - a stale token is refused;
  - a rename with the same uuid gives "ok";
  - a failed fleet read gives "unverified";
  - a uuid missing from a GOOD read gives "gone";
  - a same-name replacement with a new uuid gives "gone" for the old uuid.
- [ ] **Step 2: Write the failing ui-test budget check.** "Layers open on Environment for 120 simulated seconds: at most 30 requests a
  minute in total, metrics reads at most 1 a minute plus one per pair change; 0 while hidden".
- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run the units and ui-test.** Expected: PASS.
- [ ] **Step 6: Commit.**

### Task 7: Layers plates and Compare (R9-B UI, R9-F)

**Files:**
- Create: `web/scene3d-layers.js` (plates as meshes with canvas-texture sparklines, the DOM readings, the "Compare with…" pick mode, the
  compact paired text table).
- Modify: `web/scene3d.js` (the `Layers` button and key `Y` on a selected guest (scene-local, ruling P3-K); the selection is untouched by the compare pick),
  `web/scene3d-gfx.js` (plate separation over 620 ms; no guest or camera moves), `web/scene3d.css`.
- Test: scene3d-test.

**Interfaces:**
- Consumes: Task 6's functions and `metricValue` (Task 2).
- Produces: `#s3-layers` (the DOM readings) and `#s3-layers-table` (the fallback, shown when a plate would be narrower than 140 CSS px).

- [ ] **Step 1: Write failing checks.** These are the 009-01, 009-02 and 009-06 retests in the browser:
  - each plate shows the reading, "N of 60 min", the age, and "plate: HH:MM · map: HH:MM" when the times differ;
  - "history not collected" and "not read · try again" are worded apart, and a measured 0 shows "0";
  - "Compare with…" then a table click: the primary selection, Inspector, camera, table scroll and Agent draft are unchanged;
  - two guests with the same name are compared by uuid;
  - a rename keeps the pair;
  - a failed fleet read shows "inventory not read · comparison unverified";
  - a removal on a good read shows "Guest no longer in current inventory";
  - replies for an old pair delivered after the new pair's are ignored;
  - the primary trace is solid and the comparison dashed;
  - block positions and the camera matrix are equal before and after opening and closing Layers;
  - at 1120x768 with the dock open, and at 200 % zoom, the text table appears with the same readings and is keyboard-reachable;
  - the 620 ms separation, with reduced motion going straight to the final state;
  - the WebGL-failure path offers the same table.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the end-of-task suite.** Expected: all pass.
- [ ] **Step 5: Commit.**

### Task 8: Lighting, shadows and the quality setting

**Files:**
- Create: `web/scene3d-quality.js` (pure).
- Modify: `web/scene3d-gfx.js` (RoomEnvironment through PMREMGenerator at `environmentIntensity` 0.55, ACES tone mapping, contact
  shadows at High only), `web/scene3d.js` (the toolbar control `quality · High / Balanced / Low`, localStorage `atlas.scene.quality`,
  default High on the Mac; headless test runs pass `?quality=low`).
- Test: units, scene3d-test.

**Interfaces:**
- Produces: `qualityStep(frames: { ms: number, at: number }[], current: "high" | "balanced" | "low") -> { next, reason: string | null }`.
  Only frames rendered in an active period count (a gap over 1000 ms starts a new period). It steps down one level when the mean of the
  last 60 counted frames is over 22 ms. It never steps up by itself.

- [ ] **Step 1: Write failing units.**
  - 60 frames at 25 ms step high to balanced with the reason "quality lowered: slow frames";
  - one 40 ms frame after a 30 s idle gap among 16 ms frames gives no change;
  - Low stays Low.
- [ ] **Step 2: Write failing browser checks.**
  - "High and Balanced build and render one frame without errors";
  - "the injected slow frames step quality down and the toolbar says so";
  - "idle 30 s then one frame: quality unchanged";
  - "Low draws no shadow map".
- [ ] **Step 3: Run them.** Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run the end-of-task suite.** Expected: all pass. Record the 60-VM frame times at each quality in the report.
- [ ] **Step 6: Commit.**

### Task 9: Selective bloom (first to cut)

**Files:**
- Modify: `web/scene3d-gfx.js`.
- Test: scene3d-test.

Method from the spike's notes:
- draw the scene normally;
- render a BLOOM-layer-only pass (every other object black) through EffectComposer + RenderPass + UnrealBloomPass into a half-float
  target;
- composite additively with one full-screen quad.

No OutputPass. Shadow maps are frozen during the bloom pass. Bloom applies only at High, only on the selection ring and active flow
particles, and never on a fault.

- [ ] **Step 1: Write failing checks.**
  - "at High the bloom layer holds only the ring and flow particles";
  - "a fault block is never on the bloom layer";
  - "Balanced and Low create no composer".
- [ ] **Step 2: Implement, then run the end-of-task suite and the 60-VM frame print at High.**
- [ ] **Step 3: Check the cut rule.** If the 60-VM High frame time printed with `--gpu` is more than 1.5x Task 8's, or any check fails
  after one fix round, the controller CUTS this task: revert it and shrink the vendored set to RoomEnvironment. That cut needs its own
  allowlist and copier change, with the tests.
- [ ] **Step 4: Commit.**

### Task 10 (stretch): Measured flow trails and pull a lane forward

Built only if Tasks 1-9 closed within their fix-loop caps.

Note, 2026-12-22: the trails were dropped (the owner's decision, after Codex 013). The steps below are
the plan as it was built; the heads, the three bands, the legend and the pulled lane stay (`r13-04-no-trails.spec.mjs`).

**Files:**
- Modify: `web/scene3d-gfx.js` (short trails; speed from three rate bands, with a legend), `web/scene3d-layout.js` (pulled-lane offset),
  `web/scene3d.js` (a "pull forward" action on a tray, with Esc to restore), `web/scene3d-focus.js` (the `lane` focus).
- Test: scene3d-test, layout test.

- [ ] **Step 1: Write failing checks.**
  - "trails only on measured flows; a stale flow (age over 3 min) has no trail and stops";
  - "three bands in the legend";
  - "a pulled lane raises one tray with the note 'NIC 1 · <net> / NIC 2 · <net>' on multi-NIC guests";
  - "the urgent chip counts guests outside the pulled lane".
- [ ] **Step 2: Implement, then run the end-of-task suite.**
- [ ] **Step 3: Commit.**

### Task 11: Documents and the evidence capture for Codex review 010

**Files:**
- Modify: `AGENTS.md` (the `agent/web/` row: `scene3d-p3-units-test.mjs`, the vendor copier `--check`), and the design's section 13
  status line for phase 3. No IPv4 anywhere.
- Create (outside the repo): `~/Documents/AI/Atlas-Design-Handoff/review/010-phase3-build/`: the mock built at the branch head,
  `shots/`, `results/` and `evidence.md` (the controller writes `request.md`).

- [ ] **Step 1: Update the documents.** Run `.githooks/pre-commit --all`. Expected: exit 0.
- [ ] **Step 2: Capture the 009 evidence list.**
  - the combined-state fixture (monochrome filter, Low quality, Top and Front, 60 guests, 200 % zoom);
  - the comparison fixtures;
  - a dense keyboard walkthrough;
  - a request trace (Layers open, rapid pair changes, hidden and resume);
  - a stale-flow example.

  Use synthetic mock data only. Do not run the capture alongside any other browser suite.
- [ ] **Step 3: Commit the documents.**
