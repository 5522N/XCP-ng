// scene3d.js: the 3D scene (phase 9; since Atlas phase 1 Task 3 the Environment view's band above the fleet table, shell.js):
// a live, interactive 3D view of the environment, generated from the console's model.
//
// What it shows (layout: scene3d-layout.js; drawing: scene3d-gfx.js):
//   the host as a schematic tower at the back (Atlas phase 3 Task 3: scene3d-host.js, with its "schematic" plate); each network as a lane with its VMs on it (multi-homed VMs arc across to
//   their other lanes); sandbox networks fenced off behind the gateway; the Mac (agent container, broker, local model);
//   Xen Orchestra; the storage repository as a tank filled to its physical use; backups as a vault.
//   State: power (solid, ghost with dashed edges when halted, pause bars when paused), problems as a floating marker
//   whose SHAPE and colour both say what it is (legend in the tab), CPU as block height and memory as a gauge when
//   stats exist. Flows: particles along their paths, with rates from the data where the data has them (net traffic from
//   vm-stats, the ops lock, backup runs, the inventory collection, a patch run); nothing moves otherwise.
//   Evidence only (Atlas Task 17, Codex 003-03): Xen Orchestra and the sandbox gateway are the guests the agent's vms view marks
//   with a role (by the site's addresses; scene3d-layout.js), never guessed from a policy, an OS or the networks a guest is on.
//   vm-stats net figures are ALL of a guest's interfaces, so they are drawn as its own send and receive (each on its own figure,
//   nothing at zero), never as egress to the outside; a backup or patch run is one job-level flow that names no guest.
//
// Data (all through core.js's api layer, every source optional: a missing route degrades to "no data", never an error):
//   the fleet model (model.js: /api/view/vms, inventory, networks), and the shared reads' copies: host, srs, health,
//   the agent's status and the Watch feed's duty states (panels.js's panelCache, filled by runtime.js); the ops lock and the
//   plans waiting from authority.js's one model (held / free / unknown with the last good answer; Atlas Task 19); its OWN reads are only backups and patch-status (60 s) and /api/view/vm-stats?name= for ONE running VM
//   ON SCREEN per 10 s tick (switched off for 10 min when the route is missing). Atlas Task 4: the tick is a job of the
//   console's one scheduler (poll.js, "scene"): 2 + 6 calls a minute with any fleet size, and NONE while the scene is not on
//   show (another view, the band collapsed) or the page is not visible. The fleet model is the scheduler's "fleet" job's
//   (app.js, 60 s); the scene reads it itself only when it is older than 150 s, at its first draw when it has none, and on
//   "vmh:refresh". It redraws from the shared copies when they change ("vmh:shared", no request).
//   Stats age (ruling T-fresh, final review A2): one guest per tick means a healthy guest's figures are up to (on-screen running
//   guests x 10 s) old, and the caption states that round. Any label, card or flow driven by a sample older than 3 minutes says
//   its age in words ("N min old"), whatever the round; the flow keeps moving only while the sample is within max(3 min, 2 x the
//   round) (3 min while vm-stats reads are failing), and stops past it; while reads fail and the newest figures are past 3 min the
//   caption says "flow data stale". A reading the answer does not carry (net send or receive, CPU) is "no sample", never 0, and
//   drives no motion.
//   Honesty rule: a flow is drawn moving only when data says it is happening (lock held, a run in progress, measured
//   traffic). There is no invented "idle" motion: without data the path is a faint line and nothing moves.
//
// Lifecycle: the first renderScene3d() mounts the tab ONCE (canvas, overlay, toolbar) and loads three.js lazily from
// web/vendor/ (the rest of the console never loads it); later calls only refresh the data and diff the scene. It never
// throws (shell.js's refreshView would replace the view's body, and with it the canvas and the owner's camera). It runs only
// while <body data-tab> is "environment", <body data-band> is not "collapsed" (shell.js) and the page is visible; shell.js
// never calls renderScene3d while the band is collapsed, so three.js is not loaded for a collapsed band.
// Selection (Atlas phase 1 Task 3): the workspace selection (core.js) is the scene's selection too: the selected guest's label
// button is aria-pressed and its block takes the accent, whether it was picked here or in the fleet table; an open card's
// subject takes the accent while the card is open.
//
// Accessibility: every component has a real button (its label) in a sensible tab order: Tab walks host, Mac, storage,
// backups, then each lane followed by its VMs; Enter or a click unfurls the component's card; Esc closes it. Arrow keys
// orbit (Shift pans), + and - zoom, 0 resets the view. A text summary of the scene is kept for screen readers, and
// changes are announced politely. Meaning never rests on colour alone (shapes and words).
//
// Safety: every string from the server is inserted as text (h()'s "text"), as everywhere in the console.
//
// Atlas phase 3 Task 2 (design §14 P3-1, §15 R9-D): guests are glass blocks whose inner fill is the metric chosen in the toolbar
// ("metric · CPU / memory / net rx / disk write", remembered in localStorage atlas.scene.metric) on its fixed domain; each block's
// state is composed by scene3d-look.js (blockState: measured 0, no sample, halted, fault, each its own channel). Each guest's label
// sits in the label column to the right of its block, in two lines (its name; the metric reading or "halted", the sample's age
// past 3 minutes, the fault's glyph and word). Colliding labels never drop a word: they fold into a counted "+N" group button
// (#s3-folds, after the labels in the Tab order) whose list (#s3-fold-list) names each folded guest with its line 2.
//
// Atlas phase 3 Task 10 (design P3-7, the stretch task): a MEASURED flow (a guest's vm-stats send or receive, up to 3 min old) moves at
// one of three rate bands' speeds (scene3d-layout.js RATE_BANDS: a glyph and a word each, in the legend); the job and control flows (fixed
// rates) and an aged sample (ruling T10-Q1) have none. (R13-4: the short trail drawn behind each head was dropped, the owner's decision.) PULL A LANE FORWARD: key U on a focused lane label (or on
// the selected guest's lane), or the lane card's toggle, raises that tray and the guests standing on it 0.8 over 620 ms (at once under
// reduced motion) and makes the lane a focus mode (below); multi-NIC guests in it carry a NIC note; Esc (ESC_CHAIN's "lane" step) or
// the focus row's × puts it back. Only the owner pulls a lane; the camera never moves for it.
//
// Atlas phase 3 Task 5 (design §14 P3-3, §15 R9-C): FOCUS MODES dim the map, decided by scene3d-focus.js (pure). The fleet table's
// filter (fleet.js currentFilterUuids) dims the guests it does not show; Show connections (a toggle button on a guest's card, or key O
// on the selected guest while focus is on the map; ruling P3-K) keeps that guest, its networks' trays and every guest on them, and dims
// the rest. The modes stack (in focus = passes every one). Esc on the map clears Show connections (a step of ESC_CHAIN, after the list);
// it never touches the fleet table's filter, which is the table's own state. An URGENT guest (ruling T2-U: the fault level) is never
// drawn dimmed and its label is never dimmed or folded; every urgent guest outside focus is counted on ONE chip, "N urgent outside
// focus", which shell.js keeps in the band's header (the scene's toolbar, or the collapsed band's strip). Choosing an entry of its
// list shows that guest (urgentFocus / showUrgentGuest below): the band is shown if it was collapsed and a locate ring closes in on
// the guest's block; the focus, the selection and the camera are left as they were.
//
// Atlas phase 3 Task 6 (design §14 P3-4, §15 R9-A and R9-B): LAYERS' READS. layersOpen({ a, b }) opens Layers on a pair of uuids (the
// primary and the comparison, or null) and reads the metrics view for both at once; the scheduler's "layers" job re-reads it once a
// minute while Layers is open and the scene on show, never while the page is hidden. Each read is bound to its pair and window by a
// token (scene3d-layers-data.js), and only the newest request's reply is kept. layersNow() is what Task 7's plates draw from; Task 7
// adds the Layers button, key Y and "Compare with…" (until then the mock-up's tests open it through hooks.sceneLayers). Each Layers
// read takes the place of the scene's next vm-stats read (builder ruling T6-B), so Layers open adds nothing to the idle budget.
//
// Atlas phase 3 Task 7 (design §14 P3-4, §15 R9-A, R9-B, R9-F): LAYERS' VIEW. The toolbar's "layers" toggle, a guest card's "layers" and
// key Y (scene-local, ruling P3-K) open Layers on the WORKSPACE SELECTION by its uuid; four plates (scene3d-gfx.js setLayers, faces
// painted by scene3d-layers.js) separate above the host over 620 ms, each with its reading in the DOM under it, or the compact paired
// text table (#s3-layers-table) when a plate would be narrower than 140 CSS px, and always on the WebGL-failure path. "Compare
// with…" starts a pick whose choice (map, fleet table, list) becomes the comparison and changes nothing else; Esc cancels it (the
// first step of ESC_CHAIN), and a further Esc closes Layers (its step after Show connections). Nothing moves a guest or the camera.

import { $, h, api, view, nameQ, fmtDate, fmtDur, ageS, ago, gib, plural, bar, hooks, loadPref, savePref, reducedMotion, motionOn, setMotion, selection, READ_TIMEOUT_MS } from "./core.js";
import { fleet, loadFleet, ISSUES, resolveName, inventoryUnread, unreadStatement, policyGuess } from "./model.js";
import { every, pageHidden, pollStamp, pollDue } from "./poll.js";
import { lockView, plansView, lockWords, plansWords } from "./authority.js";
import { refreshReviews } from "./reviews.js";
import { panelCache } from "./panels.js";
import { layoutScene, sceneId, pruneStats, statsReads, noteStatsRead, statsNotRead, pruneStatsReads, netFlows, jobFlows, statsSample, netMotion, STATS_AGED_MS, RATE_BANDS, flowBand, pulledLane, nicNote } from "./scene3d-layout.js";
import { createScene } from "./scene3d-gfx.js";
import { METRICS, METRIC_WORDS, MARKS as LOOK_MARKS, issueOf, issueStep, unchecked, unreadParts, lackWords, blockState, labelParts, blockSummary, placeLabels, seatFocused, PRESETS, nextPreset, tipParts, listEntry, listFilter, listSelected, rowSelection, RATE_SCOPE } from "./scene3d-look.js";
import { hostModel, plateParts, plateSentence, towerSig, hostUrgency } from "./scene3d-host.js";
// (Atlas phase 3 Task 5: the focus modes and the urgent disclosure; the fleet table's filter, read only)
import { focusSet, urgentOutside, lastKnownUrgent, knownFaults, dimDrawn, urgentWords, pointInView } from "./scene3d-focus.js";
import { currentFilterUuids, filterBlind } from "./fleet.js";
import { readLayers, layersRequest, acceptAnswer, pairEnded, isUuid, LAYERS_REFRESH_MS } from "./scene3d-layers-data.js";
// (Atlas phase 3 Task 7: the plates' words and traces, the panel and the text table)
import { plateModel, plateMode, paintPlateCanvas, ensurePanel, fillPanel, fillPick, pickOptions, PLATES, sameUuid } from "./scene3d-layers.js";
// (Atlas phase 3 Task 8, P3-5: the quality setting, and the add-ons its environment light needs, loaded only when a level draws it)
import { QUALITIES, QUALITY_LEVELS, parseQuality, qualityStep } from "./scene3d-quality.js";
import { loadAddons } from "./scene3d-addons.js";

// three.js, loaded on first use. The single-file mock-up hands in its inlined copy through __vmhLoadThree.
// The vendored files live under a VERSIONED folder: the agent lets browsers cache them for a day, so an upgrade (or a changed
// set of files) must change the path, or a browser could pair a cached old core with a new module. Upgrading three.js = new
// folder + this constant + the literal import below (build-mockup.mjs reads both and refuses a mismatch). Since Atlas phase 3
// Task 1 the folder is vendor/r185a/: the same r185 core, byte for byte, plus the add-ons the map needs (web-dev/vendor-addons.mjs
// writes it; scene3d-addons.js loads them with this constant, and only when the map is drawn). ui.ts serves the two core names
// and the nine add-on names under any vendor/r<digits>[letter]/ folder; vendor/r185/ stays served for pages cached before.
export const THREE_DIR = "vendor/r185a";
const loadThree = () => (globalThis.__vmhLoadThree ? globalThis.__vmhLoadThree() : import("./vendor/r185a/three.module.min.js"));

const POLL_MS = 10_000;
/** How often the scene's OWN sources are re-read (ms). The tick runs every POLL_MS; a source is fetched when its time is due. The
 *  fleet entry is the age past which the scene reads the fleet model itself (the scheduler's fleet job keeps it at 60 s). */
const RATE = { fleet: 150_000, backups: 60_000, patch: 60_000, hardware: 60_000 }; // (hardware: Atlas phase 3 Task 3, the tower host)
const FLEET_BACKOFF_MAX = 300_000; // a failing VM list is retried at 150 s, then doubling up to 5 min, not every tick
const STATS_PER_TICK = 1; // Atlas Task 4 (the idle budget): one guest's vm-stats per 10 s tick
/** A guest's figures are stale past this age while vm-stats reads fail, and never fresh for less (ms). */
const STATS_STALE_MIN = 180_000;
const S = {
	mounted: false, gfx: null, THREE: null, failed: null, loading: null,
	// stats: the per-guest vm-stats figures, keyed by the guest's identity (sceneId: its uuid; Atlas Task 16), never by name, so a
	// guest rebuilt under an old name shows no sample until its own read.
	data: {}, stats: new Map(), statsOff: 0, statsCursor: 0, statsBusy: false,
	// statsOkAt: the last successful read; statsOn: how many running guests were on screen at the last stats tick (the round robin's
	// length).
	statsOkAt: 0, statsOn: 0, staleSig: "",
	// (final fix wave item 3; re-review N5: per guest) the vm-stats read state (scene3d-layout.js statsReads): each guest whose LAST read
	// failed, since when, and the run of failures since the last read that worked. It decides "not read" per guest (statsOpts: another
	// guest's failure counts only once two different guests failed in a row, readsFailing). The drawing limit and "flow data stale" age
	// from the run's start (runSince: any failed read since the last that worked, as statsFailSince did before).
	reads: statsReads(),
	// (final fix wave re-review N1) the toolbar stack's bottom from the stage's top, px (syncUnder); null until first measured
	under: null,
	layout: null, prev: null, card: null, labels: new Map(), sweepTimer: 0, changes: [],
	labelMode: loadPref("vmh-3d-labels", "auto", (v) => ["auto", "all", "off"].includes(v)),
	// full height: the owner's choice once made (open or closed, remembered); null until then, when the stage's size decides (final fix
	// wave item 8, final review I1: open on a first visit only where the stage is roomy, legendOn)
	legend: loadPref("vmh-3d-legend", null, (v) => typeof v === "boolean"),
	// Atlas Task 3: in the band above the fleet the legend would cover about half the scene (and take the clicks meant for the
	// blocks under it), so there it is a preference of its own, closed until the owner opens it.
	legendBand: loadPref("vmh-3d-legend-band", false, (v) => typeof v === "boolean"),
	hoverKey: null, focusKey: null, desc: new Map(), lastSig: "",
	// Atlas phase 3 Task 2: the metric the blocks' fills show (one of METRICS), each guest's composed block state by scene id (the last
	// draw's), and the fold groups' buttons by their host label's key.
	metric: loadPref("atlas.scene.metric", "cpu", (v) => METRICS.includes(v)),
	// (Atlas phase 3 Task 8, P3-5) the quality level in force: the page's ?quality= first (headless test runs load at Low; the URL value
	// is never stored), else the owner's stored choice (atlas.scene.quality), else High. qualityNote: the automatic step-down's words
	// while that step stands (cleared by the owner's own choice; a step-down is never stored: the next load starts from the choice).
	// env: the environment light's add-on load, "none" | "loading" | "ready" | "failed".
	quality: parseQuality(new URLSearchParams(globalThis.location?.search ?? "").get("quality")) ?? loadPref("atlas.scene.quality", "high", (v) => parseQuality(v) !== null),
	qualityNote: null, env: "none",
	looks: new Map(), folds: new Map(), foldOpen: null,
	// (Atlas phase 3 Task 3, R9-E) the hardware view for the tower host, kept APART from S.data: a failed read flips `ok` to false and
	// keeps the last good answer only as "last read" words (never as current). data: the last good answer; at: when (ms); ok: null
	// never tried, true the latest read worked, false it failed; lastCtrl: { disks, at } of the last answer whose controller was read.
	// plateSig: the host plate's last rendered words (re-rendered only when they change).
	hw: { data: null, at: null, ok: null, lastCtrl: null }, plateSig: "",
	// (Atlas phase 3 Task 5) conn: the identity (sceneId) of the guest whose connections are shown, or null; focus: the last applied
	// focus (scene3d-focus.js focusSet, plus `outside`, the urgent guests outside it, and `drawn`, the keys drawn dimmed); focusSig: what
	// was last told to shell.js's chip.
	conn: null, focus: null, focusSig: "",
	// (Atlas phase 3 Task 10) lane: the key ("net:<uuid>") of the lane the owner pulled forward, or null. Only the owner sets it (key U,
	// the lane card's toggle); Esc, × or the toggle again puts it back; a SUCCESSFUL fleet read that no longer holds its network ends it.
	lane: null, laneName: null /* (R13-5: the pulled lane's name, kept for its release words) */, nic: new Map(), // (nic: each label's NIC note while its lane is pulled, by label key; read by vmAria)
	// (Atlas phase 3 Task 6, R9-B) Layers' reads: open; pair { a, b } (uuids: the primary and the comparison, or null); token: the
	// newest request's (scene3d-layers-data.js layersRequest), the only one whose reply is taken; data: the newest accepted reply
	// (good or failed), lastGood: the newest good one (a failed read keeps it, with its read time, for "not read · try again"); at:
	// when the newest accepted read was asked; reads: requests made; stale: replies refused because a newer request was made.
	// (Task 7 fix round 1, I2) pairTimer: the trailing read a pair change waits for (pair changes are coalesced: only the newest pair is
	// read, PAIR_SETTLE_MS after the last change, and pair-change reads at most one per PAIR_GAP_MS); pairReadAt: the last such read.
	// (Task 6 fix round 1) pending: Layers is open but has not read its pair yet, because the scene was not on show (M1: the job reads as
	// soon as it is); inflight: reads on their way (M4: the minute's job never starts one while another is in flight).
	layers: { open: false, pair: null, token: null, data: null, lastGood: null, at: null, reads: 0, stale: 0, pending: false, inflight: 0, pairTimer: null, pairReadAt: 0 },
	// (Task 6, builder ruling T6-B) statsYield: how many Layers reads have not yet displaced a vm-stats batch; each one skips the scene's
	// next vm-stats tick that would have read (pollStats), so every Layers read takes a tick's place in the idle budget instead of adding
	// to it (Task 7 fix round 1, I2: a COUNT, so several reads inside one tick displace as many batches, never only one; capped at
	// STATS_YIELD_MAX; Task 6 fix round 1, M2: cleared when Layers closes).
	statsYield: 0,
	// (Atlas phase 3 Task 7, R9-B and R9-F) Layers' view: pick (a "Compare with…" pick is pending), note (a comparison that ended
	// because a GOOD fleet read no longer holds its guest: { uuid, name }), names (the last name known per uuid, for a guest that left),
	// mode ("plates" or "table": the last applied), model (the last plateModel), canvases (one per plate, painted by
	// scene3d-layers.js paintPlateCanvas) and paintSig (what they were last painted from, so a texture is uploaded only on a change).
	lp: { selKey: "", pick: false, note: null, names: new Map(), mode: null, model: null, canvases: null, paintSig: "", traces: [] },
};
// Motion: the console's global switch (html[data-motion], core.js) OR the system's prefers-reduced-motion, read fresh on every
// call (Atlas phase 1 Task 1; the tab's own vmh-3d-motion switch migrated into it). `mq` is kept to relabel the button when
// the system preference changes.
const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
const reduced = reducedMotion;

/** Issue priority for the one marker a VM shows, with its legend glyph and the word that goes with it (Atlas phase 3 Task 2: the one
 *  table is scene3d-look.js's MARKS, whose level picks the colour role; a watched unit down is "service down"). */
const MARKS = LOOK_MARKS.map(([k, g, w, , why]) => [k, g, w, why]);
const GLYPH = Object.fromEntries(MARKS.map(([k, g]) => [k, g]));
const WORD = Object.fromEntries(MARKS.map(([k, , w]) => [k, w]));
/** The flows, their colour roles and what they mean (legend and cards). */
const FLOWS = {
	control: { role: "flow-control", title: "plans and jobs", what: "the agent asks the broker, the broker drives Xen Orchestra, Xen Orchestra drives the host" },
	inventory: { role: "flow-inventory", title: "inventory collection", what: "an inventory collection is going (the inventory read's running flag): the broker reads the guests over SSH (read-only), every 6 h or on a refresh; one flow for the whole job, the data does not say which guests it is reading" },
	backup: { role: "flow-backup", title: "backup run", what: "a backup run is going (the backups read): VM disks copied from the host to the backup target; one flow for the whole job, the data does not say which guests" },
	patch: { role: "flow-patch", title: "patch run", what: "a monthly patch run is going (patch-status or the ops lock): driven from the broker; one flow for the whole job, the data does not say which guest it is on" },
	net: { role: "net", title: "guest send / receive", what: "a guest's measured send and receive (vm-stats: all its network interfaces, to anywhere, not only to the outside), each direction on its own figure" },
};

// ---- palette from the page's tokens ----------------------------------------------------------------------------------
// Tokens can be plain colours or, since the Atlas theme (Atlas phase 1 Task 1), color-mix() expressions with the variables
// already substituted ("color-mix(in srgb, … 60%, …)"). Every value is resolved by the browser itself: set as the colour of
// a hidden probe element (through the CSSOM, which the CSP allows), read back as its computed colour (rgb()/rgba(), or
// color(srgb r g b / a) for a mix), and only a form neither pattern reads is painted on a 1x1 canvas and read as sRGB.
const px = document.createElement("canvas"); px.width = px.height = 1;
const pxc = px.getContext("2d", { willReadFrequently: true });
let probeEl = null;
const hex2 = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, "0");
/** A CSS colour → { css: "#rrggbb", a }, or null when the browser does not take it as a colour. */
function resolveColour(v) {
	v = (v || "").trim();
	if (!v || !CSS.supports("color", v)) return null;
	probeEl ??= document.body.appendChild(h("span", { class: "sr-only", "aria-hidden": "true" }));
	probeEl.style.color = v;
	const c = getComputedStyle(probeEl).color;
	let m = c.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/);
	if (m) return { css: `#${hex2(m[1])}${hex2(m[2])}${hex2(m[3])}`, a: m[4] === undefined ? 1 : Number(m[4]) };
	m = c.match(/^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.]+))?\)$/);
	if (m) return { css: `#${hex2(m[1] * 255)}${hex2(m[2] * 255)}${hex2(m[3] * 255)}`, a: m[4] === undefined ? 1 : Number(m[4]) };
	pxc.clearRect(0, 0, 1, 1); pxc.fillStyle = c; pxc.fillRect(0, 0, 1, 1);
	const d = pxc.getImageData(0, 0, 1, 1).data;
	return { css: `#${hex2(d[0])}${hex2(d[1])}${hex2(d[2])}`, a: d[3] / 255 };
}
/** A CSS colour (any form, custom properties already substituted) → { css: "#rrggbb", a }. `fallback` (a CSS colour,
 *  the muted token's value by default) stands in for an empty or unreadable value, and the token's name is recorded in
 *  `paletteMiss` (shown on the stage as data-palette-miss, so a theme whose token the scene cannot read is visible). */
let mutedCss = "";
let paletteMiss = [];
function cssColour(v, fallback = mutedCss, name = "") {
	const c = resolveColour(v);
	if (c) return c;
	if (name) paletteMiss.push(name);
	return resolveColour(fallback) ?? { css: "grey", a: 1 }; // (only when even --muted cannot be read)
}
function readPalette() {
	paletteMiss = [];
	const cs = getComputedStyle(document.documentElement), t = (n) => cssColour(cs.getPropertyValue(n), mutedCss, n);
	mutedCss = cs.getPropertyValue("--muted").trim(); // the fallback for a token that is missing
	const dark = document.documentElement.dataset.theme !== "light"; // atlas and dark are both dark scenes
	const withA = (c, a) => ({ css: c.css, a });
	const pal = {
		dark,
		canvas: t("--canvas"), floor: t("--inset"), grid: withA(t("--ink"), dark ? 0.07 : 0.09), sky: t("--grey-0"),
		node: t("--node-fill"), sandboxFill: t("--data-muted-1"), ghost: t("--muted"), chassis: dark ? t("--surface-strong") : t("--grey-200"),
		bezel: t("--data-muted-1"), bay: t("--inset"), plate: withA(t("--surface"), dark ? 0.85 : 0.7), bus: t("--ink-2"),
		edge: withA(t("--ink"), dark ? 0.42 : 0.5), edgeSoft: withA(t("--ink"), dark ? 0.16 : 0.2), link: withA(t("--ink-2"), dark ? 0.5 : 0.55),
		fence: withA(t("--ink-2"), 0.7), fencePanel: withA(t("--ink"), 0.045), post: t("--muted"), glass: withA(t("--ink"), dark ? 0.1 : 0.12), tank: t("--data-muted-3"),
		gauge: t("--ink-2"), success: t("--success"), warning: t("--warning"), error: t("--error"), info: t("--info"), muted: t("--muted"), ink: t("--ink"), accent: t("--accent"),
		"data-3": t("--data-3"), "data-4": t("--data-4"), "data-5": t("--data-5"), "data-6": t("--data-6"), live: t("--live"), net: t("--ink-2"),
		// The flow kinds' roles (app.css; Atlas maps them to its categorical palette, light and dark to the tokens above).
		// (Atlas phase 3 Task 2) the lanes' colour roles, one per lane kind (scene3d.css): trays, fills and the glass tint.
		"lane-management": t("--lane-management"), "lane-external": t("--lane-external"), "lane-private": t("--lane-private"), "lane-internal": t("--lane-internal"), "lane-sandbox": t("--lane-sandbox"), "lane-none": t("--lane-none"),
		"flow-control": t("--flow-control"), "flow-inventory": t("--flow-inventory"), "flow-backup": t("--flow-backup"), "flow-patch": t("--flow-patch"), "flow-egress": t("--flow-egress"),
	};
	// Which tokens fell back to muted ("" when none): a test hook and a visible sign of a theme the scene cannot read.
	const st = document.getElementById("s3-stage"); if (st) st.dataset.paletteMiss = [...new Set(paletteMiss)].join(",");
	return pal;
}

// ---- mount -------------------------------------------------------------------------------------------------------------
// (final fix wave item 13, Codex 010 §4) RATE_SCOPE ("guest total across all NICs", scene3d-look.js) goes with every measured rate shown
/** (Atlas phase 3 Task 10) A rate band's range in words, from scene3d-layout.js RATE_BANDS: "up to 1 MiB/s", "1 to 10 MiB/s", "over 10 MiB/s". */
function bandRange(i) {
	const b = RATE_BANDS[i], lo = i > 0 ? RATE_BANDS[i - 1].upTo : null;
	return b.upTo === Infinity ? `over ${lo} MiB/s` : lo === null ? `up to ${b.upTo} MiB/s` : `${lo} to ${b.upTo} MiB/s`;
}
function mount() {
	const body = $("#tab-3d"); // the Environment view's band (shell.js)
	const stage = h("div", { class: "s3-stage", id: "s3-stage", tabindex: "0", role: "group", "aria-roledescription": "3D scene", "aria-label": "The environment in 3D. Arrow keys orbit, Shift and arrows pan, plus and minus zoom, 0 resets the view, P cycles the camera presets (Front, Angle, Top), T opens the list of every guest, O shows the selected guest's connections (Esc ends it), U pulls the focused network's lane (or the selected guest's) forward (Esc puts it back); Tab walks the components.", "aria-describedby": "s3-summary" },
		// (Atlas phase 3 Task 3: the host's "schematic" plate floats in the labels' layer; it is not a button: the host's own label
		// button opens its card, and the plate's words are also in the text alternative)
		h("div", { class: "s3-labels", id: "s3-labels" }, h("div", { class: "s3-plate hid", id: "s3-host-plate", role: "group", "aria-roledescription": "schematic plate" })),
		h("div", { class: "s3-tip", id: "s3-tip", hidden: true, "aria-hidden": "true" }),
		h("section", { class: "s3-card", id: "s3-card", hidden: true, role: "dialog", "aria-modal": "false", "aria-labelledby": "s3-card-title" }),
		h("div", { class: "s3-msg hint", id: "s3-msg", text: "loading the 3D view…" }));
	const btn = (id, text, title, onclick) => h("button", { type: "button", class: "btn ghost s3-btn", id, title, onclick }, text);
	const bar = h("div", { class: "s3-bar" },
		h("span", { class: "label muted s3-caption", id: "s3-caption", text: "3d · environment" }),
		h("div", { class: "grow" }),
		// Atlas phase 3 Task 4 (design §14 P3-3): the camera presets, one segmented group; Angle is the framed default (the old "reset
		// view": key 0 still resets to it), P cycles them while focus is on the map (ruling P3-K). Each eases there over 620 ms.
		h("div", { class: "s3-seg", role: "group", "aria-label": "Camera preset (P cycles)" }, PRESETS.map((p) => h("button", { type: "button", class: "btn ghost s3-btn s3-seg-btn", id: `s3-preset-${p}`, "data-preset": p,
			"aria-pressed": p === "angle" ? "true" : "false", title: PRESET_TITLES[p], onclick: () => applyPreset(p, PRESET_MS) }, PRESET_WORDS[p]))),
		// The list: the scene's searchable text equivalent (T toggles it while focus is on the map).
		h("button", { type: "button", class: "btn ghost s3-btn", id: "s3-list-btn", "aria-expanded": "false", "aria-controls": "s3-list", title: "Every guest as a searchable list: name, power, reading and its age, issue (T)", onclick: () => toggleList() }, "list"),
		// (Atlas phase 3 Task 7, design §14 P3-4) Layers: the selected guest's four plates above the host (Y toggles it while focus is on
		// the map). A toggle; with nothing selected it says so in the live region instead.
		h("button", { type: "button", class: "btn ghost s3-btn", id: "s3-layers-btn", "aria-pressed": "false", "aria-controls": "s3-layers", title: "Layers: the selected guest's CPU, memory, network and disk over the last hour on four plates above the host; Compare with… adds a second guest (Y)", onclick: () => toggleLayers() }, "layers"),
		// Atlas Task 3: the band can take the whole workspace (the fleet steps aside) and give it back (shell.js keeps the state).
		btn("s3-full", "full height", "Give the scene the whole workspace; again to bring the fleet table back", () => hooks.setSceneBand(document.body.dataset.band === "full" ? "shown" : "full")),
		// Atlas phase 3 Task 2: the metric the fills show, cycling CPU, memory, net rx, disk write (remembered).
		btn("s3-metric", metricText(), metricTitle(), () => { S.metric = METRICS[(METRICS.indexOf(S.metric) + 1) % METRICS.length]; savePref("atlas.scene.metric", S.metric); const b = $("#s3-metric"); b.textContent = metricText(); b.title = metricTitle(); syncOverflow(); if (S.gfx && S.drawn) draw(false); }),
		// (Atlas phase 3 Task 8, P3-5) the quality: High, Balanced, Low in turn (the owner's choice, remembered); after an automatic
		// step-down the note hanging under it says why, until the owner chooses again (under the button itself: the host's plate holds
		// the stage's top-left corner and the focus row its top-right end).
		h("span", { class: "s3-quality-wrap" },
			btn("s3-quality", qualityText(), qualityTitle(), () => chooseQuality(QUALITIES[(QUALITIES.indexOf(S.quality) + 1) % QUALITIES.length])),
			h("span", { class: "hint s3-quality-note", id: "s3-quality-note", hidden: true })),
		btn("s3-labels-btn", `labels · ${S.labelMode}`, "Labels: auto (by zoom), all, or off", () => { S.labelMode = { auto: "all", all: "off", off: "auto" }[S.labelMode]; savePref("vmh-3d-labels", S.labelMode); $("#s3-labels-btn").textContent = `labels · ${S.labelMode}`; syncOverflow(); S.gfx?.kick(); }),
		btn("s3-motion", motionText(), "Particles and animation (also off when the system asks for reduced motion)", () => setMotion(!motionOn())), // the global switch; the observer below relabels and restarts
		btn("s3-legend-btn", "legend", "Show or hide the legend (while Layers is open: close Layers and show the legend)", () => legendPressed()),
		// (final fix wave item 8, final review I1, Codex 010-04) the toolbar's OVERFLOW: when the controls do not fit the bar's one row (the
		// dock open at 1280, a 1120 px window, 200 % zoom), the last ones move, in order, into this menu (syncOverflow), so every control
		// stays reachable by pointer and by keyboard (Tab walks into the open menu) and the bar stays one row high (the Layers box, the
		// labels and the list measure it). Esc in the menu or a click outside it closes it.
		h("span", { class: "s3-more-wrap", id: "s3-more-wrap", hidden: true },
			h("button", { type: "button", class: "btn ghost s3-btn s3-more", id: "s3-more", "aria-expanded": "false", "aria-controls": "s3-more-menu", title: "More map controls (the ones the toolbar has no room for)", onclick: () => setMore(!moreOpen()) }, "more ▾"),
			h("div", { class: "s3-more-menu", id: "s3-more-menu", role: "group", "aria-label": "More map controls", hidden: true })));
	// (final fix wave re-review N1, the lead's ruling: option 3) The freshness strip and the focus row HANG under the bar but are no longer
	// its children: siblings on the tab body, placed at the bar's bottom (--s3-bar, syncCover), in their own layer (scene3d.css: above the
	// Layers box, the legend and the labels, so the urgent chip stays above every analytical overlay, item 1; under the list, the card and
	// a fold list, so those panels need clear only the bar itself). Their Tab order is unchanged: right after the bar's controls.
	// (Atlas phase 3 Task 5) a second row of the band's header, shown only while a focus mode is on, so the toolbar's first row stays
	// as it was: the focus in force in words (what dims the map, how many guests are in focus) with × to end Show connections (as Esc
	// on the map does), and the slot where shell.js puts the urgent chip.
	// (Atlas phase 3 Task 8 fix round 1) the picture's freshness in words, hanging under the bar's left end whenever the caption is
	// cut short (a 960 px band leaves it a few pixels): "as of HH:MM:SS", "data from HH:MM (could not refresh)", "· flow data stale"
	const fresh = h("div", { class: "s3-fresh", id: "s3-fresh", hidden: true });
	const focusRow = h("div", { class: "s3-focusrow", id: "s3-focusrow", hidden: true },
		// (fix round 1, M2: not a live region; it changes on every fleet-search keystroke, and setConnections announces through #s3-live)
		h("span", { class: "s3-focus", id: "s3-focus" }, h("span", { class: "s3-focus-t" }),
			h("button", { type: "button", class: "btn ghost icon s3-focus-x", "aria-label": "Stop showing connections (Esc)", title: "Stop showing connections (Esc)", onclick: () => setConnections(null), text: "×" }),
			// (Atlas phase 3 Task 10) and one to put a pulled lane back (as Esc on the map does)
			h("button", { type: "button", class: "btn ghost icon s3-focus-x s3-lane-x", id: "s3-lane-x", hidden: true, "aria-label": "Put the lane back (Esc)", title: "Put the lane back (Esc)", onclick: () => setLane(null), text: "×" })),
		unreadNote("s3-unread"),
		h("span", { class: "s3-urgent-slot", id: "s3-urgent-slot" }));
	const legend = h("div", { class: "s3-legend", id: "s3-legend", hidden: true, role: "region", "aria-label": "Legend" },
		// (final fix wave item 8) the legend closes from itself too, by pointer and by keyboard, wherever the toolbar's control is
		h("div", { class: "s3-legend-head" }, h("div", { class: "label muted", text: "markers" }),
			h("button", { type: "button", class: "btn ghost icon s3-close s3-legend-x", "aria-label": "Close the legend", title: "Close the legend", onclick: () => { setLegend(false); refocusLegend(); }, text: "×" })),
		h("div", { class: "s3-leg-grid" }, LOOK_MARKS.map(([, g, w, level, why]) => h("div", { class: `s3-leg ${level === "muted" ? "muted" : level === "attention" ? "warn" : "bad"}`, title: why }, h("span", { class: "s3-glyph", "aria-hidden": "true", text: g }), h("span", { text: w })))),
		h("div", { class: "label muted", text: "flows" }),
		h("div", { class: "s3-leg-grid" }, Object.entries(FLOWS).map(([k, f]) => h("div", { class: `s3-leg flow f-${k}`, title: f.what }, h("span", { class: "s3-swatch", "aria-hidden": "true" }), h("span", { text: f.title })))),
		// (Atlas phase 3 Task 10, P3-7) a measured flow's speed: three rate bands, each a glyph and a word (never colour alone)
		h("div", { class: "label muted", text: `measured traffic speed · ${RATE_SCOPE}` }), // (final fix wave item 13)
		h("div", { class: "s3-leg-grid" }, RATE_BANDS.map((b, i) => h("div", { class: `s3-leg band b-${b.key}`, title: `A guest's measured send or receive (${RATE_SCOPE}) ${bandRange(i)}: particles at the ${b.word} speed` },
			h("span", { class: "s3-glyph", "aria-hidden": "true", text: b.glyph }), h("span", { text: `${b.word} · ${bandRange(i)}` })))),
		h("div", { class: "hint s3-leg-note", text: "glass block, fill = the chosen metric on a fixed domain (the toolbar's metric) · empty = a measured 0 · hatched = no sample · dashed wire = halted · coral = fault · bars = paused · ring = selected · corner brackets = under the pointer · tray = a network (sandbox: dashed fence) · +N = labels folded here · ring across the floor = a guard check (every 30 s) · dim, slow traffic = a guest's sample is over 3 min old (its age on hover and in its card; no speed band) · job flows (backups, patching, inventory, the control path) move at a fixed pace: they say THAT a run is going, not how fast" }));
	const changes = h("div", { class: "s3-changes", id: "s3-changes", "aria-hidden": "true" });
	// (Task 2 fix round 1: the leader lines of labels moved within their column, under the labels; drawn in one SVG path)
	{ const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"); svg.setAttribute("class", "s3-leaders"); svg.setAttribute("id", "s3-leaders"); svg.setAttribute("aria-hidden", "true"); svg.append(document.createElementNS(NS, "path"));
		// (final fix wave item 5, Codex 010 §4) the ties: a fault guest's label joined to its own block, in the fault colour (onFrame)
		const tie = document.createElementNS(NS, "path"); tie.setAttribute("class", "tie"); svg.append(tie);
		stage.insertBefore(svg, stage.querySelector("#s3-labels")); }
	// (Atlas phase 3 Task 2: the fold groups after the labels in the Tab order, and the one list a group opens)
	stage.insertBefore(h("div", { class: "s3-folds", id: "s3-folds" }), stage.querySelector("#s3-tip"));
	stage.insertBefore(h("section", { class: "s3-fold-list", id: "s3-fold-list", hidden: true, role: "dialog", "aria-modal": "false", "aria-label": "Labels folded here" }), stage.querySelector("#s3-card"));
	// (Atlas phase 3 Task 4) the list panel: a search field and a table with a row per guest (filled by fillList, never per frame)
	const list = h("section", { class: "s3-list", id: "s3-list", hidden: true, role: "region", "aria-label": "Every guest on the map, as a list" },
		h("div", { class: "s3-list-head" }, h("span", { class: "label muted", text: "list" }), h("span", { class: "s3-list-count", id: "s3-list-count", "aria-live": "polite" }),
			// (re-review N1, the lead's ruling) the urgent count, in the chip's style: the open list is drawn over the focus row, so it may
			// cover the urgent chip; the count stays on show here while the chip shows (syncUrgentReps)
			// (R13-1, Codex 013-01) and it is OPERABLE: a button that opens the chip's list (urgentRep)
			urgentRep("s3-list-urgent"), unreadNote("s3-list-unread"),
			h("button", { type: "button", class: "btn ghost icon s3-close", "aria-label": "Close the list (Esc)", onclick: () => toggleList(false, true), text: "×" })),
		h("input", { type: "search", class: "s3-list-q", id: "s3-list-q", placeholder: "filter: name, power, reading, issue", "aria-label": "Filter the guests", "aria-controls": "s3-list-table", autocomplete: "off", spellcheck: "false" }),
		h("div", { class: "s3-list-scroll" }, h("table", { class: "s3-list-table", id: "s3-list-table" },
			h("caption", { class: "sr-only", text: "Every guest on the map: name, power, the chosen metric's reading and its age, issue. Enter selects a guest." }),
			h("thead", {}, h("tr", {}, ["guest", "power", "reading", "issue"].map((t) => h("th", { scope: "col", text: t })))),
			h("tbody", { id: "s3-list-body" }))),
		h("p", { class: "hint s3-list-empty", id: "s3-list-empty", hidden: true, text: "no guest matches the filter" }));
	// (R13-1) the card's and the fold list's repeated counts: one element each, kept across refills (fillCard, fillFoldList)
	S.reps = { card: urgentRep("s3-card-urgent"), fold: urgentRep("s3-fold-urgent") };
	// (R14-1, Codex 014-01) each in a PINNED head: a strip that stays at the panel's top while the panel scrolls under it (scene3d.css
	// .s3-pin, sticky), so the count never scrolls away with the content; it takes no room while there is nothing urgent to count
	S.pins = Object.fromEntries(Object.entries(S.reps).map(([k, rep]) => [k, h("div", { class: "s3-pin", hidden: true }, rep, unreadNote(`s3-${k}-unread`))]));
	body.replaceChildren(stage, bar, fresh, focusRow, legend, changes, list,
		h("p", { class: "sr-only", id: "s3-summary" }), h("div", { class: "sr-only", id: "s3-live", "aria-live": "polite" }));
	bandChanged();
	// (Task 8 fix round 1) the band's width decides whether the caption is cut short: the freshness line follows it
	// (final fix wave item 1) and the panels docked under the toolbar keep clear of it and of the focus row (syncCover)
	// (final fix wave item 8) and the controls that do not fit move into the overflow menu; the legend's first-visit default follows the
	// stage's size (bandChanged)
	new ResizeObserver(() => { syncOverflow(); syncFresh(); syncCover(); bandChanged(); }).observe(bar);
	new ResizeObserver(() => bandChanged()).observe(stage);
	document.addEventListener("click", (ev) => { if (moreOpen() && !ev.target?.closest?.("#s3-more-wrap")) setMore(false); }, true);
	bar.querySelector("#s3-more-menu").addEventListener("click", moreChosen); // (R13-6: a choice closes the menu)
	bar.querySelector("#s3-more-menu").addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); setMore(false); $("#s3-more")?.focus({ preventScroll: true }); } });
	new ResizeObserver(() => { syncCover(); syncFresh(); }).observe(focusRow); // (R14-4: the freshness line makes room for the row)
	stage.addEventListener("keydown", stageKey);
	body.addEventListener("keydown", mapKey); // (Atlas phase 3 Task 4, ruling P3-K: P and T on the whole map region, toolbar included)
	list.addEventListener("keydown", listKey);
	list.querySelector("#s3-list-q").addEventListener("input", () => fillList(true));
	// (Atlas phase 3 Task 7) the Layers panel (absolutely placed inside the stage: the stage never changes size, so the camera never
	// refits), and what repaints it: a Layers read taken, a fleet read (good or failed: the endings, R9-B), the workspace selection
	// (selectionChanged). A pending "Compare with…" pick takes a click on the fleet table's rows in the capture phase (pickCapture,
	// listening only while a pick is pending: setPick).
	ensurePanel(stage, { compare: () => (S.lp.pick ? endPick(true) : startPick()), uncompare: () => setCompare(null), retry: () => { layersRetry(); renderLayers(); }, close: () => closeLayers(true),
		// (final fix wave item 11) the compare picker: its search, its keys and a choice by uuid
		pickInput: (q) => { S.lp.pickQ = q; S.lp.pickActive = 0; paintPick(); }, pickKey: pickPickerKey, pickChoose: (u) => { const r = fleet.byUuid.get(u); pickCompare(u, r?.name ?? null); } });
	document.addEventListener("vmh:layers", () => renderLayers());
	document.addEventListener("vmh:urgent-menu", urgentMenuChanged); // (R13-1: shell.js's urgent list opened or closed)
	for (const e of ["vmh:fleet", "vmh:fleet-failed"]) document.addEventListener(e, () => { layersFleetChanged(); });
	// (fw2 I1) a read by anyone that failed, or worked after one that failed: the caption's words change with it, not at the scene's next tick
	for (const e of ["vmh:fleet", "vmh:fleet-failed"]) document.addEventListener(e, () => { if (S.gfx && S.drawn && visible() && S.saidStale !== Boolean(fleet.vmsError)) refresh(false, "none").catch(() => {}); });
	S.mounted = true;
	// (fix round 1, I1) the focus row and the urgent chip do not wait for a draw: three.js may still be loading, or WebGL may have failed,
	// while the fleet filter already hides an urgent guest; the chip must be on show from the mount on
	applyFocus();
	// Theme: recolour in place when the console switches theme.
	// (Atlas phase 3 Task 7: and the Layers plates' faces are repainted in the new colours)
	new MutationObserver(() => { S.gfx?.setPalette(readPalette()); S.palV = (S.palV ?? 0) + 1; renderLayers(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
	// Motion: the global switch changed (the header's "." key or this tab's button): relabel, and drop or allow particles.
	new MutationObserver(motionChanged).observe(document.documentElement, { attributes: true, attributeFilter: ["data-motion"] });
	// Run only while the scene is on show (the Environment view, its band not collapsed) and the page is visible (battery).
	// (Atlas phase 3 Task 7: a pending "Compare with…" pick ends when the scene leaves the screen: its capture-phase listeners must not
	// outlive the map they serve)
	new MutationObserver(() => { bandChanged(); syncRunning(); if (S.lp.pick && !visible()) endPick(false); }).observe(document.body, { attributes: true, attributeFilter: ["data-tab", "data-band"] });
	// The workspace selection (a row click in the fleet table, a pick here, Esc): pressed label and accent block follow it.
	selection.on(selectionChanged);
	document.addEventListener("visibilitychange", syncRunning);
	// "vmh:refresh": any module (and the mock-up's simulation) can ask the 3D tab to re-read everything now, instead of
	// waiting for each source's next turn in RATE. Ignored while the tab is not on show.
	document.addEventListener("vmh:refresh", () => { if (S.gfx && S.drawn && visible()) refresh(false, "all").catch(() => {}); });
	// "vmh:shared" (Atlas Task 4): a shared read (runtime.js) or the fleet job (app.js) has new data: redraw from the copies, no request.
	document.addEventListener("vmh:shared", () => { if (S.gfx && S.drawn && visible()) refresh(false, "none").catch(() => {}); });
	// (Atlas phase 3 Task 5) the fleet table repainted (its filter or its rows may have changed): re-apply the focus, no request
	// (R14-5: in the capture phase, so before shell.js hides the chip on the same notice: the statement takes a focus the chip is about to drop)
	document.addEventListener("vmh:fleet-view", () => { if (S.mounted) syncUnread(true); }, true);
	document.addEventListener("vmh:fleet-view", () => { if (S.mounted) applyFocus(); }); // (fix round 1, I1: not only once drawn)
	// The scene's tick: a job of the console's one scheduler (poll.js). Its own sources when due and one guest's vm-stats; on
	// becoming visible ({ wake }) its own sources at once.
	every("scene", POLL_MS, (o) => refresh(false, o?.wake ? "own" : "due"), { when: () => Boolean(S.gfx) && visible(), defer: true });
	// (Atlas phase 3 Task 6) Layers' minute re-read: a job of the same scheduler, only while Layers is open and the scene on show.
	every("layers", LAYERS_REFRESH_MS, layersJob, { when: layersWhen, defer: true });
	// (fix round 2) Layers opened before this first mount marked itself pending, but pollDue found no job then: make it due now, so the
	// pending read comes at the first tick the scene is on show, not a minute after the mount.
	if (S.layers.pending) pollDue("layers");
	mq?.addEventListener?.("change", motionChanged);
}
const metricText = () => `metric · ${METRIC_WORDS[S.metric].name}`;
const metricTitle = () => `The blocks' fill: ${METRIC_WORDS[S.metric].name}, ${METRIC_WORDS[S.metric].domain}${S.metric === "netrx" ? ` (${RATE_SCOPE})` : ""}. Click for the next metric (CPU, memory, net rx, disk write).`;
// ---- Atlas phase 3 Task 8 (P3-5): the quality setting ---------------------------------------------------------------------------------
const QUALITY_WHAT = { high: "environment light, tone mapping, soft contact shadows and a glow on the selection ring and the flows", balanced: "environment light and tone mapping, no shadows", low: "plain lighting, no shadows, lighter glass: the cheapest" };
const qualityText = () => `quality · ${S.quality}`;
const qualityTitle = () => `Map quality: ${S.quality} (${QUALITY_WHAT[S.quality]}). Click for the next (high, balanced, low). The map lowers it by itself when frames stay slow; it never raises it.`;
/** The toolbar's words for the level and, after an automatic step-down, the note beside it. */
function paintQuality() {
	const b = $("#s3-quality"); if (b) { b.textContent = qualityText(); b.title = qualityTitle(); syncOverflow(); }
	const n = $("#s3-quality-note"); if (n) { n.hidden = !S.qualityNote; n.textContent = S.qualityNote ?? ""; }
}
/** The owner's choice (the toolbar's button): applied at once and remembered; it clears a step-down's note. */
function chooseQuality(q) {
	if (!parseQuality(q)) return;
	S.quality = q; S.qualityNote = null;
	savePref("atlas.scene.quality", q);
	applyQuality(); paintQuality();
}
/** Apply S.quality to the scene. A level with the environment light loads the add-ons the first time (scene3d-addons.js: only from
 *  here, so only when the map is drawn, never on another view or with the band collapsed); a load that fails leaves the scene lit as
 *  Low lights it and is tried again at the next level change (loadAddons forgets a failed load). A bake that arrives after the level
 *  changed is kept for later and applied only if the level in force wants it (scene3d-gfx.js setEnvironment). */
function applyQuality() {
	const g = S.gfx; if (!g) return;
	const spec = QUALITY_LEVELS[S.quality];
	g.setQuality(spec);
	if (spec.env && (S.env === "none" || S.env === "failed")) {
		const retry = S.env === "failed"; // (fix round 1: a load after a failure says so when it works)
		S.env = "loading";
		// (a failed load, or a bake that throws, leaves "failed": the next level change tries again; never an unhandled rejection)
		// (Atlas phase 3 Task 9) the same load hands the scene the bloom's classes; it builds the composer only at a level that wants it
		loadAddons(THREE_DIR).then((A) => {
			if (S.gfx !== g) return; g.setEnvironment(A.RoomEnvironment); g.setBloomKit(A); S.env = "ready"; envState();
			if (retry) { const live = $("#s3-live"); if (live) live.textContent = "Map lighting restored."; }
		}).catch(() => {
			S.env = "failed"; envState();
			// (fix round 1, review Minor 4) one line for the owner; the scene stays drawn with plain lighting (scene3d-gfx.js applyTone)
			// (a retry refetches: measured in Chrome, a second import() after an aborted fetch requested the file again and succeeded)
			const live = $("#s3-live"); if (live) live.textContent = "Map lighting unavailable: its add-ons could not be loaded, so the map is drawn with plain lighting. Choosing a quality tries again.";
		});
	}
	const st = $("#s3-stage"); if (st) st.dataset.quality = S.quality;
	envState();
}
/** The environment light's load state on the stage (data-env: none | loading | ready | failed), for the served dev test. */
function envState() { const st = $("#s3-stage"); if (st) st.dataset.env = S.env; }
/** After each drawn frame (scene3d-gfx.js onFrameTimed): step the quality down one level when the frames of the active periods stay
 *  slow (scene3d-quality.js qualityStep); never up. The step is not stored, and the frame log starts again at the new level. */
function qualityTimed(log) {
	const r = qualityStep(log, S.quality);
	if (r.next === S.quality) return;
	S.quality = r.next; S.qualityNote = r.reason;
	applyQuality(); paintQuality();
	const live = $("#s3-live"); if (live) live.textContent = `Map quality lowered to ${S.quality}: slow frames.`;
}
const motionText = () => (mq?.matches ? "motion · off (system)" : `motion · ${motionOn() ? "on" : "off"}`);
// statsAt = 0: the frame that reducedChanged() kicks writes the stage's stats at once (a frame with no particles), instead of
// leaving the last second's figures on the stage while the scene, now still, draws no further frames.
function motionChanged() { $("#s3-motion").textContent = motionText(); syncOverflow(); /* (item 8: "motion · off (system)" is longer) */ statsAt = 0; S.gfx?.reducedChanged(); syncRunning(); }
const visible = () => document.body.dataset.tab === "environment" && document.body.dataset.band !== "collapsed" && !pageHidden();
/** Does the scene have the whole workspace (the band "full")? */
const fullBand = () => document.body.dataset.band === "full";
/** (final fix wave item 8, final review I1) The smallest stage on which the legend opens by itself on a first visit at full height (no
 *  stored choice): a smaller stage (the dock open at 1280, 1120 x 768, 200 % zoom) starts with it closed, so it never covers the map
 *  before the owner asks for it. */
const LEGEND_ROOM = { w: 900, h: 560 };
const roomy = () => { const st = $("#s3-stage"); return Boolean(st && st.clientWidth >= LEGEND_ROOM.w && st.clientHeight >= LEGEND_ROOM.h); };
/** Is the legend open in the scene's current size (its own preference in the band and at full height; at full height with no stored
 *  choice yet, open only on a roomy stage)? */
const legendOn = () => (fullBand() ? S.legend ?? roomy() : S.legendBand);
/** (final fix wave item 8, Codex 010-04, limit 3) Is the legend ON SHOW: open, and Layers closed. The legend and the Layers box share the
 *  stage's lower right, so they never show together: opening Layers puts the legend away (its preference kept: it comes back when Layers
 *  closes), and the legend control while Layers is open closes Layers and shows the legend (legendPressed). */
const legendShown = () => legendOn() && !S.layers.open;
/** Open or close the legend in the current size (the owner's choice, remembered for that size). */
function setLegend(on) {
	if (fullBand()) { S.legend = Boolean(on); savePref("vmh-3d-legend", S.legend); } else { S.legendBand = Boolean(on); savePref("vmh-3d-legend-band", S.legendBand); }
	bandChanged();
}
/** The toolbar's legend control: while Layers is open it closes Layers and shows the legend (mutual exclusion); otherwise it toggles. */
function legendPressed() {
	if (S.layers.open) { setLegend(true); closeLayers(false); say("Layers closed: the legend is on show."); return; }
	setLegend(!legendShown());
}
/** After the legend's × closed it: the focus goes to the toolbar's legend control, or to "more" while that control is in the closed menu. */
function refocusLegend() {
	const b = $("#s3-legend-btn");
	(b && b.getClientRects().length ? b : $("#s3-more"))?.focus({ preventScroll: true });
}
/**
 * (final fix wave item 1, Codex 010-01) The height the toolbar covers at the stage's top, focus row included when it shows, as the CSS
 * variable --s3-top on the tab body (CSSOM, which the CSP allows): the Layers box and the legend bound their height by it, so their
 * headers (and the Layers box's ×) never sit under the toolbar, which is drawn above every panel (scene3d.css .s3-bar z-index).
 */
function syncCover() {
	const bar = $("#tab-3d .s3-bar"), row = $("#s3-focusrow"), host = bar?.parentElement; if (!bar || !host) return;
	const top = host.getBoundingClientRect().top, b = bar.getBoundingClientRect().bottom;
	// The focus row counts only where it lies over the Layers box's column (the box is docked right): while Layers is open the row moves
	// to the box's left (scene3d.css [data-layers]) when the stage is wide enough, and then the box may reach up to the toolbar itself
	// (a short band at 200 % needs every pixel: Task 7's rows must stay whole inside the box).
	const box = $("#s3-layers .s3-lbox"), rr = row && !row.hidden && row.offsetParent ? row.getBoundingClientRect() : null;
	const br = box && box.offsetParent ? box.getBoundingClientRect() : null;
	const over = rr && (!br || (rr.right > br.left && rr.left < br.right));
	const px = `${Math.ceil(Math.max(b, over ? rr.bottom : b) - top)}px`;
	if (host.style.getPropertyValue("--s3-top") !== px) host.style.setProperty("--s3-top", px);
	// (re-review N1, option 3) the bar's own bottom: where the freshness strip and the focus row hang (no longer its children)
	const bp = `${Math.ceil(b - top)}px`;
	if (host.style.getPropertyValue("--s3-bar") !== bp) host.style.setProperty("--s3-bar", bp);
	syncUnder(bar, host);
}
/**
 * (final fix wave re-review N1) The bound under which the map's list, the card and a fold list open: the bar's bottom, from the stage's
 * top. The bar is drawn above them (scene3d.css z-index), so they never start under it. (The lead's ruling, option 3: the freshness strip
 * and the focus row that hang under the bar are drawn BELOW these panels, so they do not count; a first version counted them and left the
 * list no room for a row at 200 %.) Kept as --s3-under on the tab body (the list's top and the panels' max-height, scene3d.css) and as
 * S.under in px (placeCard and fillFoldList clamp their y by it, every frame, without reading layout).
 * @param {Element} bar   the toolbar
 * @param {Element} host  the tab body (the variable's owner; the stage fills it)
 */
function syncUnder(bar, host) {
	const st = $("#s3-stage"), top = (st ?? host).getBoundingClientRect().top;
	const under = Math.ceil(bar.getBoundingClientRect().bottom - top);
	const px = `${under}px`, moved = S.under !== under;
	S.under = under;
	if (host.style.getPropertyValue("--s3-under") !== px) host.style.setProperty("--s3-under", px);
	if (moved) { if (S.card) placeCard(); if (S.foldOpen) fillFoldList(S.foldOpen); }
}
/** The band changed (or the legend control was pressed, Layers opened or closed, the stage resized): the "full height" button and the
 *  legend follow. */
function bandChanged() {
	$("#s3-full")?.setAttribute("aria-pressed", fullBand() ? "true" : "false");
	const on = legendShown();
	const lg = $("#s3-legend"); if (lg && lg.hidden !== !on) lg.hidden = !on;
	$("#s3-legend-btn")?.setAttribute("aria-pressed", String(on));
	syncFresh(); // (R14-4: the freshness line and the legend make room for each other)
}
// ---- the toolbar's overflow menu (final fix wave item 8, final review I1, Codex 010-04) -------------------------------------------------
/** The controls that may move into the overflow menu, in the toolbar's order: the last ones move first, the presets last. */
const OVERFLOW = ["#tab-3d .s3-bar .s3-seg", "#s3-list-btn", "#s3-layers-btn", "#s3-full", "#s3-metric", "#tab-3d .s3-quality-wrap", "#s3-labels-btn", "#s3-motion", "#s3-legend-btn"];
const moreOpen = () => !($("#s3-more-menu")?.hidden ?? true);
/** Open or close the overflow menu (its button's aria-expanded follows). */
function setMore(on) {
	const m = $("#s3-more-menu"), b = $("#s3-more"); if (!m || !b) return;
	m.hidden = !on; b.setAttribute("aria-expanded", String(Boolean(on)));
}
/**
 * (R13-6, Codex 013 section 3) A choice in the overflow menu closes it. Listens for clicks on the menu in the bubble phase, so it runs
 * AFTER the chosen control's own handler (which may already have called syncOverflow with the menu still open; that rule keeps a focus
 * that still shows). Enter and Space on a control arrive here as a click too. Then the keyboard's place: on the panel the choice opened
 * (the legend's ×, the list's filter, the Layers box's first control), else where the control's own handler put it (a list closing hands
 * the place to the map), else back on "more" (a toggle: metric, quality, labels, motion, full height, a preset). Before, the menu stayed
 * open over what the choice had just opened, the legend's × included.
 * @param {MouseEvent} ev  the click (its target inside #s3-more-menu)
 */
function moreChosen(ev) {
	const b = ev.target?.closest?.("button");
	if (!b || !moreOpen()) return;
	const menu = $("#s3-more-menu");
	setMore(false);
	const shown = (sel) => { const e = $(sel); return e && !e.hidden && e.getClientRects().length ? e : null; };
	const opened = b.id === "s3-legend-btn" && legendShown() ? shown("#s3-legend .s3-legend-x")
		: b.id === "s3-list-btn" && !($("#s3-list")?.hidden ?? true) ? shown("#s3-list-q")
		: b.id === "s3-layers-btn" && S.layers.open ? $("#s3-layers .s3-lbox")?.querySelector("button, [tabindex='0']") ?? null : null;
	const a = document.activeElement;
	if (opened) opened.focus({ preventScroll: true });
	// (the control's own handler moved the focus out of the menu to something on show: leave it there)
	else if (a && a !== document.body && !menu?.contains(a) && a.getClientRects().length) return;
	else $("#s3-more")?.focus({ preventScroll: true });
}
/**
 * Fit the toolbar's controls to its one row: every control back on the bar in its order, then, while the last one on the bar passes the
 * bar's inner right edge, the last one moves into the overflow menu (whose "more" button then shows). Runs when the bar's size changes
 * (a band, the dock, a zoom) and when a control's words change (metric, quality), never per frame. A control keeps its element (id,
 * handlers, state), and a focus on a moved control is put back on it.
 */
function syncOverflow() {
	const bar = $("#tab-3d .s3-bar"), wrap = $("#s3-more-wrap"), menu = $("#s3-more-menu"); if (!bar || !wrap || !menu) return;
	const els = OVERFLOW.map((q) => $(q)).filter(Boolean), had = document.activeElement;
	for (const e of els) if (e.parentElement !== bar) bar.insertBefore(e, wrap);
	wrap.hidden = true;
	const cs = getComputedStyle(bar), edge = bar.getBoundingClientRect().right - (parseFloat(cs.paddingRight) || 0) + 0.5;
	// the children in the row (the freshness line and the focus row hang under the bar: absolutely placed, not in the row)
	const lastRight = () => Math.max(...[...bar.children].filter((c) => !c.hidden && c.getClientRects().length && getComputedStyle(c).position !== "absolute").map((c) => c.getBoundingClientRect().right));
	if (lastRight() > edge) {
		wrap.hidden = false;
		for (let i = els.length - 1; i >= 0 && lastRight() > edge; i--) menu.prepend(els[i]);
	}
	if (wrap.hidden && moreOpen()) setMore(false);
	// (re-review N3) a focused control that moved into the CLOSED menu has no box to hold the focus (the browser drops it to the body):
	// the menu's button "more" takes it, so the keyboard keeps its place in the toolbar
	if (had && had !== document.activeElement && had.isConnected) {
		if (had.getClientRects().length) had.focus({ preventScroll: true });
		else if (menu.contains(had) && !moreOpen()) $("#s3-more")?.focus({ preventScroll: true });
	}
}
// ---- focus modes (Atlas phase 3 Task 5) ------------------------------------------------------------------------------------------
/**
 * The focus now, from the fleet model alone (so it holds while the band is collapsed and the scene is not even mounted): the table's
 * filter, Show connections and (Task 10) a pulled lane through scene3d-focus.js focusSet; each guest's urgency from its last drawn block
 * state, or composed now with no sample (a fault needs none). → focusSet's result plus `outside` (urgentOutside: the urgent guests
 * outside focus, each once) and `drawn` (the keys to draw dimmed: "vm:<id>" and lane keys, never an urgent guest).
 */
function focusNow() {
	const rows = fleet.rows;
	const base = { filter: currentFilterUuids(), connections: S.conn, lane: S.lane, rows, networks: fleet.networks ?? [] };
	// (final fix wave item 1, Codex 010-01) Layers open is a focus for the urgent accounting only: its pair is in focus, so the chip
	// counts every other urgent guest. It dims nothing (R9-F), so the drawn dim comes from the other modes alone (`fd`).
	const pair = S.layers.open && S.layers.pair ? [S.layers.pair.a, S.layers.pair.b].filter(Boolean) : null;
	const fd = focusSet(base);
	const f = pair ? focusSet({ ...base, layers: pair }) : fd;
	// Urgency from the ROW (blockState's fault needs no sample), never from the last drawn look: with the band collapsed nothing is
	// drawn, so a guest that turned urgent since would still read as its old look (review focus 3).
	const now = Date.now();
	const states = new Map(rows.map((r) => [sceneId(r), blockState(r, null, now)]));
	const outside = f.active ? urgentOutside(rows, states, f.inFocus) : [];
	const drawn = new Set([...dimDrawn(fd.dimmed, outside)].map((k) => (k.startsWith("net:") ? k : `vm:${k}`)));
	return { ...f, dimmed: fd.dimmed, outside, drawn };
}
/** Apply the focus: the dim on blocks and trays (scene3d-gfx.js setDim), on labels (class "dim"; an urgent guest's never), the
 *  connections toggle's pressed state and the toolbar's focus line; and tell shell.js's chip when the urgent list changed. */
function applyFocus() {
	// A guest whose connections are shown and that a fleet read no longer holds ends the mode (the model keeps its last good rows on a
	// failed read, so only a successful read removes it); a guest of the same name is never substituted (ruling T4-M4).
	if (S.conn && fleet.loadedAt && !fleet.rows.some((r) => sceneId(r) === S.conn)) S.conn = null;
	// (Atlas phase 3 Task 10) a pulled lane whose network a successful fleet read no longer holds is put back (the "no network" lane: once
	// no guest is on it); a failed read keeps it (the model keeps its last good rows and networks)
	// (final fix wave item 14, Codex 010-06, final review M5) and a pulled lane whose tray the map no longer draws (the layout drawn has no
	// such lane), or draws EMPTY (its last guest moved its NIC to another network while the network stays listed: the layout keeps every
	// listed network's tray, with no guest attached), is put back too, with words; before, every guest stayed dimmed and the focus line
	// read "0 of N" until Esc
	const laneDrawn = S.lane && S.layout ? S.layout.lanes.find((l) => l.key === S.lane) ?? null : null;
	// (R13-5, Codex 013 "Stale Pulled") the removal branch says so too, as the migrate branch does: before, the live region kept "Pulled
	// the network … forward". The name is the one remembered at the pull (S.laneName): the list no longer holds the network.
	if (S.lane && fleet.loadedAt && !laneHeld(S.lane)) {
		const was = S.laneName ?? laneNameOf(S.lane);
		S.lane = null; S.laneName = null; S.gfx?.setPull(null);
		const live = $("#s3-live"); if (live) live.textContent = `The network ${was} is no longer listed: its lane is back in its place.`;
	}
	else if (S.lane && S.layout && (!pullNow() || laneDrawn?.attached === 0)) {
		const was = laneNameOf(S.lane);
		S.lane = null; S.laneName = null; S.gfx?.setPull(null);
		const live = $("#s3-live"); if (live) live.textContent = `The network ${was} has no guest on the map any more: its lane is back in its place.`;
	}
	const f = focusNow();
	S.focus = f;
	S.gfx?.setDim(f.drawn);
	for (const [k, b] of S.labels) if (k.startsWith("vm:") || k.startsWith("net:")) b.classList.toggle("dim", f.drawn.has(k));
	// the open card's toggle and the toolbar's focus line
	const cb = $("#s3-conn-btn"); if (cb) cb.setAttribute("aria-pressed", String(Boolean(S.conn) && cb.dataset.id === S.conn));
	const line = $("#s3-focus");
	if (line) {
		const connRow = f.conn ? fleet.rows.find((r) => sceneId(r) === f.conn) : null;
		const nIn = [...f.inFocus].filter((k) => !k.startsWith("net:")).length;
		const laneName = f.modes.includes("lane") ? laneNameOf(S.lane) : null;
		// (final fix wave item 1) Layers in words: the guest it is open on (the row's name, else the last name Layers knew)
		const layersName = f.modes.includes("layers") ? (fleet.byUuid.get(S.layers.pair?.a)?.name ?? S.lp.names.get(S.layers.pair?.a) ?? "a guest") : null;
		// (R14-5 fix round 1) a filter part that asks an inventory that was not read dims nothing (fleet.js currentFilterUuids) and is said:
		// "0 of 29 guests" would claim that none matches. The count then only speaks for the parts and modes that could be judged.
		const blind = filterBlind(), un = inventoryUnread();
		const part = f.modes.includes("filter"), filterWords = part ? "fleet filter" : blind ? "fleet filter: cannot tell which guests match" : "";
		const words = [filterWords, connRow ? `connections of ${connRow.name}` : "", laneName !== null ? `lane ${laneName} pulled forward` : "", layersName !== null ? `layers on ${layersName}` : "", f.active ? `${nIn} of ${plural(fleet.rows.length, "guest")}${blind && part ? ", cannot tell which of them match the rest of the filter" : ""}` : ""].filter(Boolean);
		const show = f.active || Boolean(un); // (R14-5: the row also carries "inventory not read", with or without a focus mode)
		const row = $("#s3-focusrow"); if (row && row.hidden !== !show) { row.hidden = !show; S.gfx?.kick(); } // (the labels' top bound moves)
		const lineOn = f.active || Boolean(blind); if (line.hidden !== !lineOn) line.hidden = !lineOn;
		const lt = blind ? `${un.why}, so the fleet filter cannot tell which guests match: none is dimmed for it.` : ""; if (line.title !== lt) line.title = lt;
		const t = line.querySelector(".s3-focus-t"); if (t && t.textContent !== `focus · ${words.join(" · ")}`) t.textContent = `focus · ${words.join(" · ")}`;
		const x = line.querySelector("button"); if (x) x.hidden = !connRow;
		const lx = $("#s3-lane-x"); if (lx) lx.hidden = laneName === null;
	}
	syncNicNotes(f);
	const held = syncUnread(true);
	const sig = JSON.stringify([f.active, f.outside.map((u) => [u.id, u.issue, u.name]), lastKnown()?.items ?? null]);
	if (sig !== S.focusSig) { S.focusSig = sig; document.dispatchEvent(new Event("vmh:focus")); }
	syncUrgentReps(f);
	syncUnread(false, held);
	syncCovered();
}
/**
 * (final fix wave re-review N1, the lead's ruling; R13-1, Codex 013-01) The open panels repeat the urgent chip's count while the chip
 * shows (a focus mode on and an urgent guest outside it): the list (in its head), the card and a fold list (on their first line). Those
 * panels are drawn over the focus row and may cover the chip, and the urgent state must stay readable AND operable under them: each repeat
 * is a button that opens the chip's own list (shell.js hooks.openUrgentList), which then opens above every panel (body[data-urgent-open],
 * scene3d.css). Words as the chip's ("N urgent outside focus"), the guests' names in its title; text only. Shown whenever the chip shows
 * (a superset of "while the panel covers the chip": a repeat that came and went as a card follows its block would make the card jump).
 * @param {object} f  focusNow()'s result (active, outside)
 */
function syncUrgentReps(f = S.focus) {
	if (!f) return;
	const none = Boolean(inventoryUnread()); // (R14-5: the pinned head then holds the statement instead)
	const n = f.active ? f.outside.length : 0;
	const words = `${n} urgent outside focus`;
	const title = `Urgent guests the focus dims or filters out: ${f.outside.map((x) => x.name).join(", ")}. Press to list them, as the toolbar's urgent chip does.`;
	const label = `${n} urgent outside focus: list them, to show one on the map`;
	for (const el of [$("#s3-list-urgent"), S.reps?.card, S.reps?.fold]) {
		if (!el) continue;
		if (el.hidden !== (n === 0)) el.hidden = n === 0;
		const pin = el.closest(".s3-pin"); if (pin && pin.hidden !== (n === 0 && !none)) pin.hidden = n === 0 && !none; // (R14-1: its strip with it)
		if (!n) continue;
		if (el.textContent !== words) el.replaceChildren(h("span", { class: "n", text: String(n) }), h("span", { class: "w", text: " urgent outside focus" }));
		if (el.title !== title) el.title = title;
		if (el.getAttribute("aria-label") !== label) el.setAttribute("aria-label", label);
	}
}
/** (R14-5) One copy of the statement that the inventory was not read (syncUnread fills and shows it): words, and since R16 a control while it has last known guests to list. */
const unreadNote = (id) => unreadOpens(h("span", { class: "s3-unread", id, tabindex: "-1", hidden: true }, h("span", { class: "g", "aria-hidden": "true", text: "△" }), h("span", { class: "w" })));
/** (R16) The last known urgent guests while the inventory is not read, else null. For the statement here, shell.js's list and strip, netmap.js. */
export const lastKnown = () => (inventoryUnread() ? lastKnownUrgent(fleet.lastGood ?? null, fleet.rows, Date.now()) : null);
hooks.lastKnown = lastKnown;
hooks.knownFaults = knownFaults; // (set as this module loads, before app.js asks for the first read)
/**
 * (R16) Paint one copy of the statement (its words, and why in the title) and make it the button that opens the urgent list while there are last
 * known urgent guests to list; with none it is words only. The SAME element either way, so the focus on it is never lost to a swap.
 * @param {HTMLElement} el  a .s3-unread (scene3d.js unreadNote; shell.js's strip)
 */
export function paintUnread(el, u, lk) {
	const words = unreadStatement(u), w = el.querySelector(".w"), title = `${u.why}. ${lk.words[0].toUpperCase()}${lk.words.slice(1)}.`, on = lk.items.length > 0;
	if (w.textContent !== words) w.textContent = words;
	if (el.title !== title) el.title = title;
	if (on === (el.getAttribute("role") === "button")) return;
	const tab = on ? "0" : "-1";
	if (el.dataset.s3Covered !== undefined) el.dataset.s3Covered = tab; else el.setAttribute("tabindex", tab); // (syncCovered gives it back)
	const at = { role: "button", "aria-expanded": "false", "aria-controls": "env-urgent-list", "aria-label": `${words}. List the last known urgent guests, not current` };
	for (const [k, v] of Object.entries(at)) if (on) el.setAttribute(k, v); else el.removeAttribute(k);
}
/** (R16) The statement as a button: a click, Enter or Space opens the urgent list from it, or closes it again (as urgentRep's click). */
export function unreadOpens(el) {
	let wasOpen = false;
	const act = () => { const open = el.getAttribute("aria-expanded") === "true" || wasOpen; wasOpen = false; if (open) hooks.closeUrgentList?.(true); else hooks.openUrgentList?.(el); };
	el.addEventListener("pointerdown", () => { wasOpen = el.getAttribute("aria-expanded") === "true"; });
	el.addEventListener("click", () => { if (el.getAttribute("role") === "button") act(); });
	el.addEventListener("keydown", (ev) => { if ((ev.key !== "Enter" && ev.key !== " ") || el.getAttribute("role") !== "button") return; ev.preventDefault(); ev.stopPropagation(); act(); });
	return el;
}
/** The statement beside each place the urgent count can stand: the chip and the row's note, then the panels' repeats and theirs. */
const UNREAD_PAIRS = [["#env-urgent-wrap", "#s3-unread"], ["#s3-list-urgent", "#s3-list-unread"], ["#s3-card-urgent", "#s3-card-unread", "card"], ["#s3-fold-urgent", "#s3-fold-unread", "fold"]];
/** A statement's element: a closed card's or fold list's pinned head is not in the document, but is kept (S.pins). */
const unreadEl = (note, pin) => (pin ? S.pins?.[pin] : document)?.querySelector(note) ?? null;
/**
 * (R14-5) While the inventory is not read (model.js inventoryUnread, the table's own rule) every urgent guest is unknown: they all come from
 * it. So the count is not 0 and does not just vanish: this statement stands in its place, in the row and in each panel's head. Called twice
 * by applyFocus, round the chip's and the repeats' own update, so that the keyboard is never on something that has just gone: `before` shows
 * the statements and takes the focus from a count about to go; after it, they hide on a good read and give the focus back to the count,
 * else to the map.
 * @param {boolean} before  the first call
 * @param {string|null} held  what the first call returned: the count to give the focus back to
 */
function syncUnread(before, held = null) {
	if (before) hooks.settleUrgentList?.(); // (R16: an open list of the other kind closes first, its focus back on what opened it)
	const u = inventoryUnread(), lk = before && u ? lastKnown() : null, a = document.activeElement;
	if (before && u) for (const [count, note, pin] of UNREAD_PAIRS) {
		const el = unreadEl(note, pin); if (!el) continue;
		paintUnread(el, u, lk);
		el.hidden = false;
		if (pin) S.pins[pin].hidden = false;
		if (a?.closest?.(count) && !a.closest("#env-urgent-list:not([hidden])") /* (R16: a row of the open list keeps it) */) el.focus({ preventScroll: true });
	}
	if (before) return u ? null : UNREAD_PAIRS.find(([, note]) => a?.matches?.(note))?.[0] ?? null;
	if (u) return null;
	const to = held === "#env-urgent-wrap" ? $("#env-urgent") : held ? document.querySelector(held) : null;
	if (held) (to && !to.hidden ? to : $("#s3-stage"))?.focus({ preventScroll: true });
	for (const [, note, pin] of UNREAD_PAIRS) { const el = unreadEl(note, pin); if (el && !el.hidden) el.hidden = true; }
	return null;
}
/**
 * (R13-1) A repeated urgent count: a button in the chip's style that opens the chip's list. shell.js owns that list and its disclosure;
 * hooks.openUrgentList opens it with this button as its opener (the focus goes to its first entry, and Esc brings it back here). A
 * pointer press while the list is open closes it: the disclosure's outside-press rule closes it at the pointer's press, and the click then
 * leaves it closed instead of opening it again.
 * @param {string} id  the element's id
 * @returns {HTMLButtonElement}
 */
function urgentRep(id) {
	const b = h("button", { type: "button", class: "s3-list-urgent s3-urgent-rep", id, hidden: true, "aria-expanded": "false", "aria-controls": "env-urgent-list" });
	let wasOpen = false;
	b.addEventListener("pointerdown", () => { wasOpen = b.getAttribute("aria-expanded") === "true"; });
	b.addEventListener("click", () => {
		const open = b.getAttribute("aria-expanded") === "true" || wasOpen;
		wasOpen = false;
		if (open) hooks.closeUrgentList?.(true);
		else hooks.openUrgentList?.(b);
	});
	return b;
}
/** (R13-1) The chip's list opened or closed (shell.js "vmh:urgent-menu"): each repeat's aria-expanded says whether it opened it; and the
 *  focus row is lifted above the panels or put back, so the covered controls change. */
function urgentMenuChanged(ev) {
	const by = ev?.detail?.open ? ev.detail.opener ?? null : null;
	for (const el of [$("#s3-list-urgent"), S.reps?.card, S.reps?.fold]) el?.setAttribute("aria-expanded", String(Boolean(by) && by === el));
	syncCovered();
}
/** The panels drawn over the map (z-index 6, scene3d.css): the card, a fold list and the list, while each is open. */
const openPanels = () => ["#s3-card", "#s3-fold-list", "#s3-list"].map((q) => $(q)).filter((p) => p && !p.hidden && p.getClientRects().length);
/** (R14-2) Their rectangles on the stage (CSS px from its top left corner, as the labels' places are). */
const panelRects = (stage) => { const o = stage.getBoundingClientRect(); return openPanels().map((e) => { const r = e.getBoundingClientRect(); return { x0: r.left - o.left, x1: r.right - o.left, y0: r.top - o.top, y1: r.bottom - o.top }; }); };
/** What the keyboard can land on (the covered-control sync looks at these only). */
const COVER_SEL = "button, [tabindex], input, select, textarea, a[href], summary";
/**
 * (R13-1, Codex 013-01; FW-8 M1) While an open panel covers a control of the map (a label, a fold group, the urgent chip, the focus row's
 * ×, a Layers row), that control leaves the Tab order (tabindex -1), so the keyboard never lands behind the panel; it comes back as soon
 * as it is uncovered. Covered = its centre inside an open panel's rectangle (the stage itself, and anything holding a panel, never
 * counts: fix round 1, I2; a size rule was tried first and dropped: the chip is wider than a narrow fold list over it). The toolbar,
 * drawn over the panels, never counts; nor does the focus row while the chip's list is open (that lifts it above them). The element's own
 * tabindex is kept in data-s3-covered and put back exactly. Not `inert`: a control only partly covered stays usable by the pointer on its
 * visible part, and stays in the accessibility tree. (R14-2, Codex 014-02) A LABEL under a panel stays in the Tab order when the stage has
 * room to seat it beside the panel: taking the focus brings it out there (seatFocused), so an open card takes no guest from the keyboard;
 * only a label too wide for the room left leaves the order. Runs on every drawn frame while a panel is open (labels and the card move with the
 * camera), when a panel opens or closes, and when the focus or the chip's list changes; nothing at all with no panel open and nothing
 * marked.
 */
function syncCovered() {
	const tab = $("#tab-3d"); if (!tab) return;
	const panels = openPanels();
	if (!panels.length && !S.coverMarks) return;
	// (R13 fix round 1, review I1) a marked control that has left the map (the urgent chip moves into the collapsed band's strip) is
	// restored wherever it now is: the walk below sees only the map, so without this the chip kept tabindex -1 for good
	for (const el of document.querySelectorAll("[data-s3-covered]")) if (!tab.contains(el)) uncover(el);
	const rects = panels.map((p) => p.getBoundingClientRect());
	const lifted = document.body.dataset.urgentOpen === "1";
	// (R14-2) can a label of this size be seated clear of the panels? (one answer per size: many labels share one)
	const stage = $("#s3-stage"), room = S.seatRoom, onStage = rects.length && room && stage ? panelRects(stage) : null, fits = new Map();
	const seatable = (w, hh) => {
		if (!onStage) return false;
		const k = `${Math.ceil(w)}x${Math.ceil(hh)}`;
		if (!fits.has(k)) { const b = room.bounds; fits.set(k, seatFocused({ key: "", x0: b.x0, y0: b.y0, x1: b.x0 + Math.ceil(w), y1: b.y0 + Math.ceil(hh) }, null, [], room.hard, onStage, b).clear); }
		return fits.get(k);
	};
	let marks = 0;
	for (const el of tab.querySelectorAll(COVER_SEL)) {
		const was = el.dataset.s3Covered !== undefined;
		let cov = false;
		// (R13 fix round 1, review I2) the stage itself (the map's own keyboard target, larger than any panel) and anything that holds a
		// panel are never covered by it: a panel over the stage's centre hides only the controls under it, not the map
		if (rects.length && (was || el.tabIndex >= 0) && el.id !== "s3-stage" && !el.closest(".s3-bar, #env-urgent-list") && !panels.some((p) => p.contains(el) || el.contains(p)) && !(lifted && el.closest("#s3-focusrow"))) {
			const r = el.getBoundingClientRect();
			if (r.width || r.height) { const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2; cov = rects.some((q) => x >= q.left && x <= q.right && y >= q.top && y <= q.bottom); if (cov && el.classList.contains("s3-lbl") && seatable(r.width, r.height)) cov = false; }
		}
		if (cov && !was) { el.dataset.s3Covered = el.getAttribute("tabindex") ?? ""; el.tabIndex = -1; }
		else if (!cov && was) uncover(el);
		if (cov) marks++;
	}
	S.coverMarks = marks;
}
/** (R13 fix round 1, review I1) Put a covered control back into the Tab order: its own tabindex (or none) exactly as it was. Also called by
 *  shell.js before it moves the urgent chip out of the map, so the chip never arrives in the strip still marked. */
export function uncover(el) {
	if (!el || el.dataset.s3Covered === undefined) return;
	const v = el.dataset.s3Covered; delete el.dataset.s3Covered;
	if (v === "") el.removeAttribute("tabindex"); else el.setAttribute("tabindex", v);
}
/** Show connections on a guest (its identity), or turn it off (null). The selection, the camera and the fleet filter are left alone. */
function setConnections(id) {
	S.conn = id ?? null;
	applyFocus();
	// the open card's toggle: its words do not change, so refill it explicitly
	if (S.card) { delete $("#s3-card").dataset.sig; fillCard(S.card); }
	const r = S.conn ? fleet.rows.find((x) => sceneId(x) === S.conn) : null;
	const live = $("#s3-live"); if (live) live.textContent = r ? `Showing the connections of ${r.name}: other guests dimmed.` : "Connections no longer shown.";
}
/** A guest label's accessible name: its own words (S.desc), the figures' note (Task 21: statsNote) and, while its lane is pulled, its NIC
 *  note (Task 10). null for a label with no words yet. */
function vmAria(key) {
	if (!S.desc.has(key)) return null;
	const nic = S.nic.get(key);
	return `${S.desc.get(key)}${statsNote(S.rowBySid?.get(key.slice(3)))}${nic ? `; network cards: ${nic}` : ""}`;
}
/** Toggle Show connections on a guest (the card's button, key O). */
const toggleConnections = (id) => setConnections(S.conn === id ? null : id);
// ---- Atlas phase 3 Task 10: pull a lane forward ------------------------------------------------------------------------------------------
/** Does the fleet model still hold a lane's network (a "no network" lane: some guest without one)? */
function laneHeld(key) {
	if (key === "net:none") return fleet.rows.some((r) => !(r.networks ?? []).length);
	return (fleet.networks ?? []).some((n) => n?.uuid && `net:${n.uuid}` === key);
}
/** A lane's name from data (the networks list; "no network" for the guests on none). */
function laneNameOf(key) {
	if (key === "net:none") return "no network";
	const n = (fleet.networks ?? []).find((x) => `net:${x.uuid}` === key);
	return n ? String(n.name ?? "unnamed network") : "unnamed network";
}
/** The renderer's pull for the lane in force (scene3d-layout.js pulledLane over the layout drawn), or null. */
const pullNow = () => (S.lane && S.layout ? pulledLane(S.layout, S.lane) : null);
/**
 * Pull a lane forward (its key), or put it back (null). The OWNER's action only (key U, the lane card's toggle; Esc and × put it back):
 * its tray and the guests standing on it rise (scene3d-gfx.js setPull), and the lane becomes a focus mode (scene3d-focus.js lane: the
 * guests with a NIC on it stay in focus, everything else dims; urgent guests never dim, and the chip counts those outside it). The
 * selection, the camera and the fleet filter are left alone.
 */
function setLane(key) {
	// (final fix wave item 14) a lane drawn EMPTY (a listed network no guest is on) is not pulled at all: applyFocus would put it back at
	// once, and the words would say it had been moved
	if (typeof key === "string" && key && S.layout?.lanes.find((l) => l.key === key)?.attached === 0) {
		const live = $("#s3-live"); if (live) live.textContent = `The network ${laneNameOf(key)} has no guest on the map: nothing to pull forward.`;
		return;
	}
	S.lane = typeof key === "string" && key ? key : null;
	S.laneName = S.lane ? laneNameOf(S.lane) : null; // (R13-5) kept for the release words when the network itself leaves the list
	S.gfx?.setPull(pullNow());
	applyFocus();
	if (S.card) { delete $("#s3-card").dataset.sig; fillCard(S.card); } // (the lane card's toggle: its words change, refill it explicitly)
	const live = $("#s3-live"); if (live) live.textContent = S.lane ? `Pulled the network ${laneNameOf(S.lane)} forward: guests not on it dimmed.` : "The network is back in its place.";
}
const toggleLane = (key) => setLane(S.lane === key ? null : key);
/**
 * The NIC notes (Task 10): while a lane is pulled, each multi-NIC guest in its focus carries a third label line "NIC 1 · <net> / NIC 2 ·
 * <net>" (scene3d-layout.js nicNote, from data, set with textContent); no lane pulled, no note. Re-applied after every label rebuild
 * (applyFocus runs after syncLabels in draw).
 */
function syncNicNotes(f) {
	for (const [k, b] of S.labels) {
		if (!k.startsWith("vm:")) continue;
		const id = k.slice(3), r = S.lane && f?.modes?.includes("lane") && f.inFocus.has(id) ? S.rowBySid?.get(id) ?? fleet.rows.find((x) => sceneId(x) === id) : null;
		const note = r ? nicNote(r, fleet.networks ?? []) : "";
		let el = b.querySelector(":scope > .nic");
		// the accessible name (aria-label overrides the content, so the note goes there too: vmAria, which paintAges also writes)
		if (note) S.nic.set(k, note); else S.nic.delete(k);
		const aria = vmAria(k); if (aria !== null && b.getAttribute("aria-label") !== aria) b.setAttribute("aria-label", aria);
		if (!note) { if (el) { el.remove(); S.gfx?.kick(); } continue; }
		if (!el) { el = h("span", { class: "nic" }); b.append(el); S.gfx?.kick(); }
		if (el.textContent !== note) el.textContent = note;
	}
}
/**
 * The urgent disclosure for shell.js's chip (R9-C): whether a focus mode is on, and the urgent guests outside it (distinct identities,
 * each with its name and its fault words). Computed from the fleet model, so it is right while the band is collapsed.
 * @returns {{ active: boolean, items: { uuid: string|null, id: string, name: string, issue: string }[], words: string }}
 */
export function urgentFocus() {
	const f = focusNow(); // (fresh each time: the chip is painted on its own triggers, the band collapsed included)
	return { active: f.active, items: f.outside, words: urgentWords(f.outside.length) };
}
/**
 * Show an urgent guest from the chip's list (R9-C): the band is shown if it was collapsed, and the locate ring closes in on the guest's
 * block. Nothing else changes: not the focus, not the workspace selection (no Inspector, no Agent draft), not the camera.
 * @param {string} id  the guest's identity (model.js guestId)
 * @returns {Promise<boolean>} whether the guest was located on the map
 */
export async function showUrgentGuest(id) {
	// (fix round 1, M3) ONE render: showing the collapsed band starts it (shell.js setSceneBand returns that render's promise); with the
	// band already shown, only a scene that has not drawn yet is asked to
	if (document.body.dataset.band === "collapsed") await hooks.setSceneBand?.("shown");
	else if (!S.drawn) await renderScene3d();
	// (ruling T5-C a) the guest must be in view after the owner's click. When its block is off the stage (the owner orbited, panned or
	// zoomed away), the camera eases to the framed Angle preset, which holds every guest, as the Angle button does (the owner's own
	// action: data never moves the camera). A guest already on screen leaves the camera exactly where it is.
	// (fix round 1, M4) in view = the block's centre on the stage and under neither the toolbar nor the focus row, by their real rectangles
	// (the row hangs only under the toolbar's right end), as onFrame keeps labels from under them
	const k = `vm:${id}`, st = $("#s3-stage");
	const onStage = () => {
		const b = S.gfx?.blockRect(k); if (!b || !st) return false;
		const o = st.getBoundingClientRect(), rel = (e) => { if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); return { x0: r.left - o.left, x1: r.right - o.left, y0: r.top - o.top, y1: r.bottom - o.top }; };
		return pointInView({ x: b.cx, y: b.cy }, { W: st.clientWidth, H: st.clientHeight }, [rel($("#tab-3d .s3-bar")), rel($("#s3-focusrow")), rel($("#s3-fresh"))]);
	};
	if (S.gfx && S.rowBySid?.has(id) && !onStage()) { applyPreset("angle", PRESET_MS); await new Promise((r) => setTimeout(r, reduced() ? 60 : PRESET_MS + 80)); }
	const ok = Boolean(S.gfx?.locate(k));
	// the keyboard's place moves to the guest's label (it shows, with the hover outline, and a screen reader reads its state words)
	if (ok) S.labels.get(k)?.focus({ preventScroll: true });
	const r = fleet.rows.find((x) => sceneId(x) === id);
	const live = $("#s3-live"); if (live && r) live.textContent = ok ? `Located ${r.name} on the map.` : `${r.name} is not on the map.`;
	return ok;
}

/** The scene key (vm:<uuid>) of the selected guest when it is in the scene, else null. */
function selKey() {
	const s = selection.get(); if (!s || !S.rowBySid) return null;
	// (Task 16: a selection without a uuid marks a guest only when exactly one guest carries its name)
	const byName = s.uuid ? null : resolveName(s.name).row;
	for (const [sid, r] of S.rowBySid) if ((s.uuid && r.uuid === s.uuid) || (byName && sceneId(r) === sceneId(byName))) return `vm:${sid}`;
	return null;
}
/** Mark the selected guest: its label pressed (every other VM label not), its block in the accent unless a card is open. */
function selectionChanged() {
	const k = selKey();
	for (const [key, b] of S.labels) if (key.startsWith("vm:")) b.setAttribute("aria-pressed", key === k ? "true" : "false");
	if (!S.card) S.gfx?.setSelected(k);
	fillList(); // (Atlas phase 3 Task 4: the list's selected row follows the workspace selection)
	layersSelection(); // (Atlas phase 3 Task 7: Layers' primary follows the selection)
}
function syncRunning() {
	if (!S.gfx) return;
	if (visible()) {
		S.gfx.start();
		// One second clock, no requests: (a) the guard sweep, one calm ring across the floor per guard check, ONLY when the
		// watch feed says when the guard last ran (its checks are every 30 s; no data, no ring); (b) (Task 17: the backup and
		// patch flows no longer walk guests, so nothing redraws on a slot); (c) the stats ages (Atlas Task 4): the labels'
		// "N min old" and the caption follow the clock, and a guest whose figures turn stale loses its flow (a redraw only when
		// the set of stale guests changes).
		if (!S.sweepTimer) S.sweepTimer = setInterval(() => {
			if (!visible() || !S.drawn) return;
			paintAges();
			if (staleSig() !== S.staleSig) draw(false);
			const last = Date.parse(S.data.watch?.status?.guard?.last ?? ""), now = Date.now();
			if (Number.isFinite(last) && (now - last) % 30_000 < 1000 && now - (S.lastSweep ?? 0) > 5000) { S.lastSweep = now; S.gfx.sweep(); }
		}, 1000);
	} else {
		S.gfx.stop(); clearInterval(S.sweepTimer); S.sweepTimer = 0; // (the scene's job stops by its own condition, poll.js)
	}
}

// ---- data ---------------------------------------------------------------------------------------------------------------
const soft = (p) => p.catch(() => null);
const fetchedAt = {};
const due = (k) => Date.now() - (fetchedAt[k] ?? 0) >= RATE[k];
/**
 * Re-read the scene's own sources and take the shared copies. `mode`: "due" (the tick: what is due in RATE), "own" (becoming
 * visible: backups and patch status now), "first" (the first draw: own sources, and the fleet model only if there is none or it is
 * old), "all" (vmh:refresh: everything now, the fleet model and the shared reads included), "none" (a shared read changed: copies
 * only, no request). A failed source keeps its last value (never cleared to "no data" by one error).
 */
async function gather(mode = "due") {
	const jobs = [];
	const own = mode === "all" || mode === "own" || mode === "first";
	const get = (k, fn, field = k) => { if (mode !== "none" && (own || due(k))) { fetchedAt[k] = Date.now(); jobs.push(fn().then((v) => { if (v !== null && v !== undefined) S.data[field] = v; }, () => {})); } };
	// The fleet (VMs, inventory, networks) is the scheduler's fleet job's (app.js); the scene reads it only when it has none or it is
	// older than RATE.fleet (backing off while it fails), and on vmh:refresh. loadFleet shares a load already in flight.
	// (fw2 I1) Whether the list could be read is the model's to say (fleet.vmsError), whoever read it: once anyone's read worked the back-off is
	// over. The scene kept a failure of its own until its own next read, which the fleet job's reads then put off for good.
	if (!fleet.vmsError) S.fleetFails = 0;
	const fleetWait = S.fleetFails ? Math.min(FLEET_BACKOFF_MAX, RATE.fleet * 2 ** S.fleetFails) : RATE.fleet;
	const fleetDue = !fleet.loadedAt || Date.now() - Math.max(fleet.loadedAt, S.fleetTriedAt ?? 0) >= fleetWait;
	if (mode === "all" || (mode !== "none" && fleetDue)) {
		S.fleetTriedAt = Date.now();
		jobs.push(loadFleet().then(() => { S.fleetFails = 0; }, () => { S.fleetFails = Math.min(8, (S.fleetFails ?? 0) + 1); }));
	}
	get("backups", () => view("backups", "", { timeoutMs: READ_TIMEOUT_MS })); get("patch", () => view("patch-status", "", { timeoutMs: READ_TIMEOUT_MS })); // (C1/ST-5)
	// (Atlas phase 3 Task 3) the hardware view for the tower host: at most once a minute on the tick (and at once when the scene opens,
	// becomes visible or is asked to refresh). NOT through get(): a failure must be recorded, not swallowed (see readHardware).
	if (mode !== "none" && (own || due("hardware"))) { fetchedAt.hardware = Date.now(); jobs.push(readHardware()); }
	// vmh:refresh re-reads the shared sources too (the mock-up's simulation changes the lock and the plans), through their owners.
	if (mode === "all") jobs.push(Promise.resolve(hooks.refreshShared?.()).catch(() => {}), refreshReviews({ windows: false }).catch(() => {}));
	await Promise.all(jobs);
	takeShared();
	if (mode === "due" || mode === "own" || mode === "first" || mode === "all") pollStats(); // in the background: the scene is redrawn when stats arrive
}
/**
 * One read of the hardware view (Atlas phase 3 Task 3, R9-E). A good answer replaces the last one (and, when its controller was read,
 * the last disk list); a failure (an error, a timeout, an answer that is not a hardware status) only sets `ok` false, so the tower
 * shows "disks not read" with the last-read time, never the old disks as current.
 */
async function readHardware() {
	try {
		const v = await view("hardware", "", { timeoutMs: READ_TIMEOUT_MS });
		if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.error === "string") throw new Error("not a hardware status");
		const at = Date.now();
		S.hw.data = v; S.hw.at = at; S.hw.ok = true;
		const c = v.readings?.ctrl;
		// (Task 3 fix round 1: the list's time is its READING's, readings.at, no later than this fetch; the fetch time only without one)
		const rt = Date.parse(v.readings?.at ?? "");
		if (c && typeof c === "object" && Array.isArray(c.disks)) S.hw.lastCtrl = { disks: c.disks, at: Number.isFinite(rt) ? Math.min(rt, at) : at };
	} catch { S.hw.ok = false; }
}
/** The tower host's model now (scene3d-host.js hostModel over the kept hardware read). */
const hostNow = () => hostModel(S.hw.data, S.hw.ok === true, S.hw.at, Date.now(), S.hw.lastCtrl);

// ---- Layers' reads (Atlas phase 3 Task 6; design §14 P3-4, §15 R9-A and R9-B) ------------------------------------------------------
// One metrics read for the pair (the primary's and the comparison's six series, scene3d-layers-data.js) when Layers opens or the pair
// changes, then one a minute while Layers stays open and the scene is on show (the scheduler's "layers" job), none while the page is
// hidden: within the idle budget (at most 30 requests a minute; ui-test "budget: Layers open on Environment"). Every read carries
// the token of its pair and window; only the newest request's reply is taken, so a late reply for an older pair (or an older window)
// never replaces a newer one, its failure included. Task 7 draws the plates from layersNow() and repaints on "vmh:layers"; until then
// the mock-up's tests open Layers through hooks.sceneLayers. Identity is the uuid alone: a pair is refused unless both are uuids.
// (Atlas phase 3 Task 7: the scene mounted, not only drawn: on the WebGL-failure path the text table stands in for the plates and must
// refresh too; with no map there is no vm-stats read either, so the budget only shrinks)
const layersWhen = () => S.layers.open && S.mounted && visible();
// (Task 6 fix round 1, M4) the job (the minute's refresh, or a wake-up) starts no read while another is in flight: that read is the newest.
const layersJob = () => (S.layers.inflight > 0 ? Promise.resolve() : layersRead(false));
/**
 * Read the open pair now. `direct`: opening, a pair change (schedulePairRead's one trailing read: Task 7 fix round 1, I2) or a retry,
 * outside the scheduler (a pair change cannot wait behind an old pair's read in flight, which the scheduler would skip it for); the
 * replies are then told apart by their tokens.
 * - A direct read happens only while layersWhen() holds (Task 6 fix round 1, M1): with the scene not on show (band collapsed, another
 *   view, the scene not yet mounted; since Task 7 a mounted scene counts even while three.js loads or after it failed, so the
 *   text table refreshes) Layers is marked pending and the job made due, so it reads at the first tick the scene is on show;
 *   the state says pending meanwhile, never an old answer as if current.
 * - A direct read stamps the scheduler's job (M4, poll.js pollStamp): its minute restarts from here, so a pair change's read is not
 *   followed by the minute's read a moment later, and a real wake-up within the floor does not read again. A job run is stamped by
 *   the scheduler itself.
 * - Every read adds one to S.statsYield, capped at STATS_YIELD_MAX (ruling T6-B; Task 7 fix rounds 1 and 2): the scene's next
 *   vm-stats batch gives way to it.
 * - Any read is of the newest pair, so a trailing pair-change read still waiting is dropped.
 * Nothing while the page is hidden: a direct read then marks Layers pending and makes the job due, so the wake-up reads it (Task 6
 * fix round 2); before the scene's first mount there is no job yet, and mount() makes it due.
 * @param {boolean} direct
 */
function layersRead(direct = true) {
	const L = S.layers;
	if (!L.open || !L.pair) return Promise.resolve();
	// (fix round 2: hidden counts as not on show: pending, and the job is due, so the wake-up reads it; before the first mount there is no
	// job yet and mount() makes it due)
	if (direct && (pageHidden() || !layersWhen())) { L.pending = true; pollDue("layers"); return Promise.resolve(); }
	if (pageHidden()) return Promise.resolve();
	const to = Date.now(), pair = L.pair;
	let token;
	try { token = layersRequest(pair, to).token; } catch { return Promise.resolve(); }
	L.token = token; L.reads++; L.pending = false; L.inflight++;
	// (T6-B: one vm-stats tick gives way per Layers read; Task 7 fix round 1, I2: counted, so a second read displaces a second tick; fix
	// round 2: capped at STATS_YIELD_MAX, so a run of "try again" presses, or reads while pollStats is off or busy (it returns before
	// spending a yield), cannot build a debt that keeps the map's figures stale for minutes)
	S.statsYield = Math.min(STATS_YIELD_MAX, S.statsYield + 1);
	if (L.pairTimer) { clearTimeout(L.pairTimer); L.pairTimer = null; } // (this read is of the newest pair: a pending trailing read is not needed)
	if (direct) pollStamp("layers");
	return readLayers(view, pair, to).then((r) => {
		if (!acceptAnswer(S.layers.token, r.token)) { S.layers.stale++; return; }
		L.data = r; L.at = to;
		if (r.ok) L.lastGood = r;
		document.dispatchEvent(new Event("vmh:layers"));
	}, () => {}).finally(() => { L.inflight--; });
}
/**
 * Open Layers on a pair, or change its pair (Task 7: the Layers button, key Y and "Compare with…"). A changed pair (or opening)
 * drops the old pair's answers and reads at once; the same pair again changes nothing. → false (and nothing changes) unless `a` is a
 * uuid and `b` is null or another uuid (a guest known only by name has no series; it is never matched by name).
 * @param {{ a: string, b?: string | null }} pair
 */
export function layersOpen(pair) {
	// (fix round 1, M3: uuids lower-cased, so a pasted capital uuid is the same guest and the same pair)
	const low = (x) => (typeof x === "string" ? x.toLowerCase() : x), a = low(pair?.a), b = low(pair?.b ?? null);
	if (!isUuid(a) || (b !== null && (!isUuid(b) || b === a))) return false;
	const L = S.layers;
	if (L.open && L.pair?.a === a && L.pair?.b === b) return true;
	const change = L.open; // (opening reads at once; a change of an open pair is coalesced: Task 7 fix round 1, I2)
	Object.assign(L, { open: true, pair: { a, b }, token: null, data: null, lastGood: null, at: null, pending: false });
	if (change) schedulePairRead(); else layersRead();
	if (S.mounted) { applyFocus(); bandChanged(); } // (final fix wave item 1: the urgent chip counts guests outside the new pair; item 8: the legend steps aside)
	return true;
}
/** Pair changes while Layers is open (a pick, "stop comparing", the primary following the selection) within the T6-B budget (Task 7
 *  fix round 1, I2): the old pair's answers are dropped at once (its late reply is refused: the token is cleared), and ONE trailing
 *  read of the newest pair follows PAIR_SETTLE_MS after the last change, never sooner than PAIR_GAP_MS after the previous pair-change
 *  read. So a burst (pick, stop, pick, stop, pick) inside one tick costs one read, and that read displaces one vm-stats batch. */
const PAIR_SETTLE_MS = 400, PAIR_GAP_MS = 10_000;
/** The most vm-stats ticks that Layers reads may have waiting to give way (fix round 2, review Minor 3): 3 ticks = 30 s of figures. */
const STATS_YIELD_MAX = 3;
function schedulePairRead() {
	const L = S.layers;
	if (L.pairTimer) clearTimeout(L.pairTimer);
	const due = Math.max(Date.now() + PAIR_SETTLE_MS, L.pairReadAt + PAIR_GAP_MS);
	L.pairTimer = setTimeout(() => {
		L.pairTimer = null;
		if (!L.open || !L.pair) return;
		L.pairReadAt = Date.now();
		layersRead();
	}, due - Date.now());
}
/** Read the open pair again now (Task 7's "not read · try again"): the same pair, a new window and token; the last good answer is
 *  kept until the new reply is taken. → false when Layers is not open. */
export function layersRetry() {
	if (!S.layers.open || !S.layers.pair) return false;
	layersRead();
	return true;
}
/** Close Layers: no more reads, and any reply still on its way is refused (its token is no longer the active one). */
export function layersClose() {
	if (S.layers.pairTimer) { clearTimeout(S.layers.pairTimer); S.layers.pairTimer = null; }
	Object.assign(S.layers, { open: false, pair: null, token: null, data: null, lastGood: null, at: null, pending: false });
	S.statsYield = 0; // (Task 6 fix round 1, M2: a closed Layers takes no vm-stats tick)
	if (S.mounted) { applyFocus(); bandChanged(); } // (final fix wave item 1: Layers no longer counts in the urgent accounting; item 8: the legend comes back)
	document.dispatchEvent(new Event("vmh:layers"));
	return true;
}
/**
 * Layers' data now (read only, for Task 7's plates): open, pair, pending (open but not read yet: the scene was not on show), the newest
 * accepted reply (`data`, scene3d-layers-data.js readLayers'
 * shape; ok false = "not read · try again"), the newest good one (`lastGood`, kept across a failed read), when it was asked (`at`), and
 * `ended`: pairEnded over the fleet model ("gone" only when the newest fleet read succeeded without the uuid; "unverified" when it failed).
 */
export function layersNow() {
	const L = S.layers;
	const ended = L.pair ? pairEnded(L.pair, fleet.loadedAt > 0 && fleet.vmsError === null, new Set(fleet.byUuid.keys())) : null;
	return { open: L.open, pair: L.pair ? { ...L.pair } : null, data: L.data, lastGood: L.lastGood, at: L.at, pending: L.pending, ended };
}
// (the mock-up's window.__mock.layersOpen/layersClose/layersState: open, close and a small read-only summary of the state)
hooks.sceneLayers = {
	open: layersOpen, close: layersClose, retry: layersRetry,
	state: () => { const L = S.layers, n = layersNow(); return { open: L.open, pair: n.pair, token: L.token, ok: L.data ? L.data.ok : null, at: L.at, pending: L.pending, uuids: L.data ? Object.keys(L.data.guests) : [], lastGoodAt: L.lastGood?.to ?? null, ended: n.ended, reads: L.reads, stale: L.stale }; },
};
// ---- Layers' view (Atlas phase 3 Task 7; design §14 P3-4, §15 R9-A, R9-B and R9-F) ---------------------------------------------------
// The Layers button and key Y open Layers on the WORKSPACE SELECTION (the primary, by its uuid alone: a guest known only by name has no
// series and is never matched by name). While it is open the primary follows the selection (a new primary that is the comparison
// guest drops the comparison); clearing the selection closes it. "Compare with…" starts a PICK: the next guest chosen on the map, in
// the fleet table or in the list becomes the comparison, and that pick changes nothing else (not the selection, the Inspector, the
// camera, the table's scroll or the Agent draft: the pick takes the click before the table's own handler, and the map's card and the
// list's row choice divert to it). Esc cancels the pick (the first step of ESC_CHAIN; while a pick is pending the chain is also run
// from the document's capture phase, so Esc in the fleet table cancels the pick instead of clearing the selection). A comparison
// ends only when a GOOD fleet read no longer holds its uuid ("Guest no longer in current inventory"); a failed fleet read keeps the
// plates and says "inventory not read · comparison unverified". The words come from scene3d-layers.js plateModel; the plates show
// them under each plate, or the compact paired table stands in when a plate would be narrower than 140 CSS px (and always on the
// WebGL-failure path, which has no plates). Opening or closing Layers or Compare never moves a guest or the camera.
/** Say something in the scene's polite live region. */
const say = (t) => { const l = $("#s3-live"); if (l) l.textContent = t; };
/** Layers' primary: the workspace selection's uuid, or why there is none. */
function layersPrimary() {
	const s = selection.get();
	if (!s) return { why: "Select a guest first: Y opens its Layers." };
	if (!isUuid(s.uuid)) return { why: `${s.name} has no uuid: Layers reads a guest's history by its uuid only.` };
	return { uuid: s.uuid, name: s.name };
}
/** The Layers button and key Y: open Layers on the selected guest, or close it. */
function toggleLayers() { if (S.layers.open) closeLayers(true); else openLayersOnSelection(); }
function openLayersOnSelection() {
	const p = layersPrimary();
	if (!p.uuid) { say(p.why); return false; }
	S.lp.note = null; S.lp.mode = null;
	layersOpen({ a: p.uuid, b: null });
	renderLayers();
	say(`Layers open on ${p.name}: four plates above the host (an abstraction, not physical placement).`);
	return true;
}
/** Close Layers (the plates go at once; any reply on its way is refused by its token). */
function closeLayers(refocus = false) {
	if (S.lp.pick) setPick(false);
	S.lp.note = null;
	if (S.layers.open) layersClose(); // (it announces "vmh:layers", which repaints)
	renderLayers();
	if (refocus) $("#s3-layers-btn")?.focus({ preventScroll: true });
}
/** Compare with another guest (its uuid), or show the primary alone (null). */
/** Set (or with null clear) the comparison guest. → true only when the pair CHANGED (fix round 1, M4: the same guest again, by uuid
 *  in any case, changes nothing and the caller announces nothing). */
function setCompare(uuid) {
	const L = S.layers; if (!L.open || !L.pair) return false;
	const before = L.pair.b ?? null;
	if ((uuid ?? null) === null ? before === null : sameUuid(uuid, before)) return false;
	S.lp.note = null;
	layersOpen({ a: L.pair.a, b: uuid ?? null });
	renderLayers();
	return (L.pair?.b ?? null) !== before;
}
/**
 * The pick's one state change (ruling T7-E): S.lp.pick, the page's pick cursor (body[data-compare-pick]) and the document's two
 * capture-phase listeners (pickCapture, pickKeyCapture), which exist WHILE AND ONLY WHILE a pick is pending: added when it starts,
 * removed when it ends by any route (a choice, Esc, the button, Layers closing, the scene leaving view).
 */
function setPick(on) {
	S.lp.pick = Boolean(on);
	if (on) { document.body.dataset.comparePick = "1"; document.addEventListener("click", pickCapture, true); document.addEventListener("keydown", pickKeyCapture, true); }
	else { delete document.body.dataset.comparePick; document.removeEventListener("click", pickCapture, true); document.removeEventListener("keydown", pickKeyCapture, true); }
}
function startPick() {
	if (!S.layers.open) return;
	S.lp.pickQ = ""; S.lp.pickActive = 0;
	setPick(true);
	renderLayers();
	// (final fix wave item 11, Codex 010-05) the keyboard's place goes to the picker's search field: type, arrows, Enter
	$("#s3-layers-pick-q")?.focus({ preventScroll: true });
	say("Pick a guest to compare with: type to find it in the list, or choose it on the map or in the fleet table. Esc cancels.");
}
function endPick(announce) {
	if (!S.lp.pick) return;
	const inPicker = Boolean(document.activeElement?.closest?.("#s3-layers-pick"));
	setPick(false);
	renderLayers();
	pickerFocusBack(inPicker);
	if (announce) say("Compare pick cancelled.");
}
/** (final fix wave item 11) The picker closed while it held the keyboard's place: the place goes back to "Compare with…" (never to the
 *  page's body). */
function pickerFocusBack(inPicker) { if (inPicker) $("#s3-layers-compare")?.focus({ preventScroll: true }); }
/** (final fix wave item 11) The compare picker's options now (pickOptions over the fleet), and the active one kept in range. */
function pickNow() {
	const L = S.layers;
	if (!S.lp.pick || !L.open || !L.pair) return null;
	const opts = pickOptions(fleet.rows, L.pair.a, S.lp.pickQ ?? "", L.pair.b ?? null);
	S.lp.pickActive = Math.max(0, Math.min(S.lp.pickActive ?? 0, opts.length - 1));
	return opts;
}
/** Paint the picker alone (a keystroke in its search field: no plate or table repaint). */
function paintPick() { const p = $("#s3-layers"); if (p) fillPick(p, pickNow(), S.lp.pickActive ?? 0); }
/** The picker's search field keys: Up and Down (Home, End) move the active guest, Enter compares with it (by uuid). Esc is the chain's
 *  (the pick's capture-phase listener cancels the pick). */
function pickPickerKey(ev) {
	const opts = pickNow() ?? [];
	const mv = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
	if (mv) { ev.preventDefault(); S.lp.pickActive = Math.max(0, Math.min(opts.length - 1, (S.lp.pickActive ?? 0) + mv)); paintPick(); return; }
	if (ev.key === "Home" || ev.key === "End") { ev.preventDefault(); S.lp.pickActive = ev.key === "Home" ? 0 : Math.max(0, opts.length - 1); paintPick(); return; }
	if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); const o = opts[S.lp.pickActive ?? 0]; if (o) pickCompare(o.uuid, o.name); else say("No guest matches: change the search, or Esc to cancel."); }
}
/** The pick's choice (by uuid only). A guest with no uuid, or the primary itself, is refused with words, and the pick stays. → true
 *  when the pick took the choice (the caller then does nothing else with it). */
function pickCompare(uuid, name) {
	if (!S.lp.pick) return false;
	if (!isUuid(uuid)) { say(`${name ?? "This guest"} has no uuid: a guest is compared by its uuid only. Pick another guest.`); return true; }
	if (sameUuid(uuid, S.layers.pair?.a)) { say(`${name ?? "This guest"} is the primary guest already: pick another guest.`); return true; }
	const inPicker = Boolean(document.activeElement?.closest?.("#s3-layers-pick"));
	setPick(false);
	// (fix round 1, M4) announced only when the pair really changed: picking the comparison guest again changes nothing
	if (setCompare(uuid)) { pickerFocusBack(inPicker); say(`Comparing ${S.lp.names.get(S.layers.pair?.a) ?? "the primary guest"} with ${name ?? "the chosen guest"}.`); }
	else { renderLayers(); pickerFocusBack(inPicker); }
	return true;
}
/** While a pick is pending, a click on a fleet table row is the pick's (capture phase: the row's own handler, which selects, never runs). */
function pickCapture(ev) {
	if (!S.lp.pick) return;
	const tr = ev.target?.closest?.("#fleet-body tr.vrow"); if (!tr) return;
	ev.preventDefault(); ev.stopImmediatePropagation();
	pickCompare(tr.dataset.uuid || null, tr.dataset.vm ?? null);
}
/** While a pick is pending (setPick adds this listener then, and removes it when the pick ends): Esc runs the SAME ESC_CHAIN from
 *  anywhere (ruling T7-E; its first step, "compare pick", is the open one, so it consumes the key and only then stops it, and the
 *  shell's Esc never clears the selection), and Enter or Space on a fleet table row (or on the bare page or table: the cursor row)
 *  picks that row's guest. */
function pickKeyCapture(ev) {
	if (!S.lp.pick || ev.metaKey || ev.ctrlKey || ev.altKey) return;
	// (fix round 1, M2) a key inside the command palette, an open dialog or the composer is that surface's own: the chain does not run
	// and the key is not stopped (Esc closes the palette there; the pick stays pending)
	if (ev.target?.closest?.("#palette, dialog[open], [role='dialog'], [aria-modal='true'], #prompt, #composer, .composer")) return;
	if (ev.key === "Escape") { escChain(ev); return; }
	if (ev.key !== "Enter" && ev.key !== " ") return;
	// the row the key is on, or (as the shell's Enter acts on the fleet's cursor row from the table or the bare page) the cursor row,
	// the latter only while the fleet table is on show (fix round 1, M3: at full height, or on another view, there is no row to pick)
	const t = ev.target, bare = t === document.body || t === document.documentElement || Boolean(t?.closest?.("#fleet-body"));
	const tableShown = document.body.dataset.tab === "environment" && document.body.dataset.band !== "full" && Boolean(document.querySelector("#fleet-body")?.getClientRects().length);
	const tr = t?.closest?.("#fleet-body tr.vrow") ?? (bare && tableShown ? document.querySelector("#fleet-body tr.vrow.is-cursor") : null);
	if (tr) { ev.preventDefault(); ev.stopImmediatePropagation(); pickCompare(tr.dataset.uuid || null, tr.dataset.vm ?? null); }
}
/** The workspace selection changed while Layers is open: the primary follows it (by uuid); no selection, or one with no uuid, closes. */
function layersSelection() {
	// Only a real CHANGE of the selection moves the primary: selectionChanged also runs on every redraw, and Layers may have been
	// opened on a uuid while nothing (or something else) was selected (the mock-up's hook; Task 6's checks)
	const cur = selection.get(), key = cur ? `${cur.uuid ?? ""}|${cur.name}` : "";
	const changed = key !== S.lp.selKey;
	S.lp.selKey = key;
	if (!changed || !S.layers.open || !S.layers.pair) return;
	const p = layersPrimary();
	if (!p.uuid) { closeLayers(false); say(`Layers closed: ${p.why}`); return; }
	if (p.uuid === S.layers.pair.a) return;
	const b = S.layers.pair.b === p.uuid ? null : S.layers.pair.b;
	S.lp.note = null;
	layersOpen({ a: p.uuid, b });
	renderLayers();
}
/** A fleet read came (good or failed): the endings (R9-B). Only a GOOD read that no longer holds a uuid ends: the primary closes
 *  Layers, the comparison is dropped with "Guest no longer in current inventory"; a failed read changes nothing but the words. */
function layersFleetChanged() {
	const L = S.layers;
	if (L.open && L.pair) {
		const ok = fleet.loadedAt > 0 && fleet.vmsError === null, have = new Set(fleet.byUuid.keys());
		const nameOf = (u) => fleet.byUuid.get(u)?.name ?? S.lp.names.get(u) ?? u.slice(0, 8);
		if (pairEnded({ a: L.pair.a, b: null }, ok, have) === "gone") { const n = nameOf(L.pair.a); closeLayers(false); say(`Layers closed: ${n}: Guest no longer in current inventory.`); return; }
		const b = L.pair.b;
		if (b && pairEnded({ a: b, b: null }, ok, have) === "gone") {
			const n = nameOf(b);
			layersOpen({ a: L.pair.a, b: null });
			S.lp.note = { uuid: b, name: n };
			say(`Comparison ended: ${n}: Guest no longer in current inventory.`);
		}
	}
	renderLayers();
}
/** The plates' words now (scene3d-layers.js plateModel over the controller's state and the fleet model). */
function layersModelNow() {
	const L = S.layers;
	return plateModel({
		pair: L.open ? L.pair : null, data: L.data, lastGood: L.lastGood,
		rowOf: (u) => fleet.byUuid.get(u) ?? null,
		nameOf: (u) => fleet.byUuid.get(u)?.name ?? S.lp.names.get(u) ?? u.slice(0, 8),
		shared: (u) => { const r = fleet.byUuid.get(u); return r ? resolveName(r.name).count > 1 : false; },
		mapSampleOf: (u) => S.stats.get(u) ?? null,
		fleetOk: fleet.loadedAt > 0 && fleet.vmsError === null, note: S.lp.note, pick: S.lp.pick, now: Date.now(),
	});
}
/** Plates or the table now: the table unless the map is drawn and every plate's face (where the separation puts it) is wide enough
 *  and inside the stage under the toolbar, leaving room under it for its reading. */
function layersMode() {
	if (!S.gfx || !S.drawn || !S.layers.open) return "table";
	const st = $("#s3-stage"), top = $("#tab-3d .s3-bar")?.offsetHeight ?? 40;
	// (fix round 1, M1: with the mode on show as `prev`, plateMode's hysteresis keeps it from flapping around 140 px)
	return plateMode(S.gfx.plateRects(), { x0: 0, y0: top, x1: st.clientWidth, y1: st.clientHeight - LAYER_READ_ROOM }, undefined, S.lp.mode === "plates" || S.lp.mode === "table" ? S.lp.mode : null);
}
/** Room (px) kept under a plate's face for its reading. */
const LAYER_READ_ROOM = 96;
/** The plates' CSS colours for the canvas (resolved by the browser, so color-mix() tokens work): the plate, its frame, the domain's
 *  quarter lines, the primary's trace (ink) and the comparison's (--compare: its own fixed magenta, at least 20 from every role and lane colour). */
function plateColours() {
	const cs = getComputedStyle(document.documentElement), c = (n, a = 1) => { const x = cssColour(cs.getPropertyValue(n), mutedCss, n); return `${x.css}${hex2(255 * a * x.a)}`; };
	return { plate: c("--surface"), edge: c("--ink-2", 0.7), grid: c("--ink", 0.12), primary: c("--ink"), compare: c("--compare") };
}
/** Paint the plates' canvases and hand them to the scene (a new plate set opens with the 620 ms separation; a repaint only marks the
 *  textures for upload). Only when the traces or the palette changed: the 1 s clock repaints nothing. */
function paintLayers(m) {
	if (!S.gfx) return;
	if (!m.open) { if (S.lp.canvases) { S.gfx.setLayers(null); S.lp.canvases = null; S.lp.paintSig = ""; S.lp.traces = []; } return; }
	const sig = JSON.stringify([S.palV ?? 0, m.plates.map((p) => p.readings.map((r) => [r.role, r.frac]))]);
	const fresh = !S.lp.canvases;
	if (fresh) S.lp.canvases = PLATES.map((p) => { const c = document.createElement("canvas"); c.width = 512; c.height = 305; return { key: p.key, canvas: c }; });
	if (!fresh && sig === S.lp.paintSig) return;
	const col = plateColours();
	S.lp.traces = m.plates.map((p, i) => paintPlateCanvas(S.lp.canvases[i].canvas.getContext("2d"), 512, 305, p, col));
	S.lp.paintSig = sig;
	S.gfx.setLayers({ plates: S.lp.canvases });
}
/** Repaint Layers: its words (panel, plate readings, table), the toolbar's pressed state and the plates' faces. No request. */
function renderLayers() {
	if (!S.mounted) return;
	const p = $("#s3-layers"); if (!p) return;
	const L = S.layers;
	if (L.open && L.pair) for (const u of [L.pair.a, L.pair.b]) { const r = u ? fleet.byUuid.get(u) : null; if (r) S.lp.names.set(u, r.name); }
	const m = layersModelNow();
	S.lp.model = m;
	// (final fix wave item 1) Layers open or closed: the focus row moves beside the box or back (scene3d.css), and the box's bound follows
	const host = p.closest(".tab-body"); if (host && (host.dataset.layers === "open") !== m.open) { if (m.open) host.dataset.layers = "open"; else delete host.dataset.layers; syncCover(); }
	paintLayers(m);
	const was = S.lp.mode;
	S.lp.mode = m.open ? layersMode() : null;
	S.gfx?.setLayersShown(S.lp.mode === "plates");
	fillPanelKeepFocus(p, m, S.lp.mode ?? "table", was);
	fillPick(p, pickNow(), S.lp.pickActive ?? 0); // (final fix wave item 11: the compare picker while a pick is armed)
	$("#s3-layers-btn")?.setAttribute("aria-pressed", String(m.open));
	// With no map drawn (three.js loading, WebGL failed) the scene's 1 s clock does not run, so the table's ages are kept honest by a
	// clock of their own (words only, no request), while Layers is open and only then.
	const ownClock = m.open && !(S.gfx && S.drawn);
	if (ownClock && !S.lp.ageTimer) S.lp.ageTimer = setInterval(() => { if (visible()) renderLayers(); }, 5000);
	else if (!ownClock && S.lp.ageTimer) { clearInterval(S.lp.ageTimer); S.lp.ageTimer = 0; }
	// (no kick here: the 1 s clock calls this, and Layers at rest must draw no frame; opening or a new face kicks in setLayers, a mode
	// change in setLayersShown, and the readings are placed by the frame those draw)
}
/**
 * Each drawn frame while Layers is open (onFrame): the plates or the table by the plates' size and place now (the camera may have
 * moved), the plate readings under their faces, and the panel's box and the readings as hard obstacles for the labels (so no label
 * hides under them; an urgent guest's label is pinned and still shows, R9-C).
 */
function placeLayers(g, obstacles) {
	const p = $("#s3-layers"); if (!p || p.hidden) return;
	const mode = layersMode();
	if (mode !== S.lp.mode) { const was = S.lp.mode; S.lp.mode = mode; g.setLayersShown(mode === "plates"); if (S.lp.model) fillPanelKeepFocus(p, S.lp.model, mode, was); }
	const o = $("#s3-stage").getBoundingClientRect();
	const rel = (e) => { const r = e.getBoundingClientRect(); return { x0: r.left - o.left, x1: r.right - o.left, y0: r.top - o.top, y1: r.bottom - o.top }; };
	const box = p.querySelector(".s3-lbox"); if (box) obstacles.push({ key: "layers-box", ...rel(box), hard: true });
	if (mode !== "plates") return;
	const rects = new Map((g.plateRects() ?? []).filter(Boolean).map((r) => [r.key, r]));
	// the plates' faces are SOFT obstacles (as other guests' blocks are): a label takes a slot clear of them when one is free
	for (const r of rects.values()) obstacles.push({ key: `layers-face-${r.key}`, x0: r.x0, x1: r.x1, y0: r.y0, y1: r.y1, hard: false });
	for (const el of p.querySelectorAll(".s3-lp")) {
		const r = rects.get(el.dataset.plate); if (!r) continue;
		const w = Math.max(r.x1 - r.x0, 140), t = `translate(${Math.round(r.x0)}px, ${Math.round(r.y1 + 4)}px)`;
		if (el.style.transform !== t) el.style.transform = t;
		if (el.style.width !== `${Math.round(w)}px`) el.style.width = `${Math.round(w)}px`;
		obstacles.push({ key: `layers-${el.dataset.plate}`, x0: r.x0, x1: r.x0 + w, y0: r.y1 + 4, y1: r.y1 + 4 + (el.offsetHeight || 60), hard: true });
	}
}
/**
 * fillPanel, keeping the keyboard's place when the mode flips (fix round 1, M1; R9-F "the same keyboard access"): if the focus was on
 * a plate's reading (or its table row) and that view is now hidden, it moves to the same plate in the view now on show, never to the
 * page. A repaint in the same mode moves nothing.
 */
function fillPanelKeepFocus(p, model, mode, was) {
	const key = was && was !== mode ? document.activeElement?.closest?.("#s3-layers [data-plate]")?.dataset.plate ?? null : null;
	fillPanel(p, model, mode);
	if (!key) return;
	const to = mode === "plates" ? p.querySelector(`#s3-layers-plates .s3-lp[data-plate="${key}"]`) : p.querySelector(`#s3-layers-table tr[data-plate="${key}"]`);
	to?.focus({ preventScroll: mode === "plates" });
}
/** A click on a plate (its face on the map): the keyboard's place moves to that plate's reading. */
function focusPlate(key) { $(`#s3-layers .s3-lp[data-plate="${key}"]`)?.focus({ preventScroll: true }); }
/** The shared reads' copies (runtime.js keeps them in panelCache). The ops lock and the plans waiting are NOT copied (Atlas Task
 *  19, Codex 004-01): every reader here asks authority.js's model (lockView, plansView), which says unknown after a failed or a
 *  first-load-failed read instead of keeping the last answer as if current. */
function takeShared() {
	for (const k of ["host", "srs", "health", "status", "watch"]) if (panelCache[k] !== undefined) S.data[k] = panelCache[k];
}
/** The ops lock's card text: "held · <holder>[ · patch run]", "free", or lockWords' unknown forms ("unknown (last good: …, HH:MM)",
 *  "unknown (never read)"). */
const lockRow = (lv) => (lv.state === "held" ? `held${lv.rawHolder ? ` · ${lv.rawHolder}` : ""}${lv.patchRun ? " · patch run" : ""}` : lockWords(lv));
/** vm-stats for at most STATS_PER_TICK running VMs per tick, round robin over the VMs ON SCREEN (inside the stage at the
 *  current camera); switched off for 10 min when the route is missing. Never while the tab is hidden (the tick stops). */
async function pollStats() {
	if (S.statsBusy || Date.now() < S.statsOff || !S.gfx) return;
	const stage = $("#s3-stage"), W = stage.clientWidth, H = stage.clientHeight;
	const onScreen = (r) => { const p = S.gfx.project(`vm:${sceneId(r)}`); return p && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H; };
	const running = statsCandidates(onScreen);
	pruneStats(S.stats, fleet.rows); // (figures of guests that left the fleet: Task 16; by sceneId over the rows, the cache's own key: Task 17)
	pruneStatsReads(S.reads, fleet.rows); // (re-review N5: and their read state)
	S.statsOn = running.length;
	if (!running.length) return;
	// (Atlas phase 3 Task 6, ruling T6-B) a Layers read was just made: this tick's vm-stats read gives way to it, so Layers open costs
	// the idle minute nothing (the console already reaches 30 in some 60 s windows without it). Taken only by a tick that would have
	// read (fix round 1, M2: a tick with no candidate leaves the yield for the next one that has). The figures on show age by one more
	// tick (10 s); their staleness limit (statsLimit) is minutes.
	if (S.statsYield > 0) { S.statsYield--; return; } // (Task 7 fix round 1, I2: a count, one tick per read)
	S.statsBusy = true;
	const batch = [];
	for (let i = 0; i < Math.min(STATS_PER_TICK, running.length); i++) batch.push(running[(S.statsCursor + i) % running.length]);
	S.statsCursor = (S.statsCursor + batch.length) % running.length;
	try {
		{
			// Asked by the row's name (the broker's key), kept under the row's identity (Task 16).
			const got = await Promise.all(batch.map((r) => view("vm-stats", nameQ(r.name), { timeoutMs: READ_TIMEOUT_MS }).then((s) => [sceneId(r), s], (e) => [sceneId(r), e])));
			for (const [n, s] of got) {
				if (s instanceof Error) {
					if (s.status === 404 && /view/.test(s.message)) { S.statsOff = Date.now() + 600_000; return; }
					// a failing read (502, a timeout): this guest says "not read" until one of its reads works (final fix wave item 3; per guest:
					// re-review N5), and the figures on show age from the run's start (S.reads.runSince)
					noteStatsRead(S.reads, n, false, Date.now());
					continue;
				}
				noteStatsRead(S.reads, n, true, Date.now()); S.statsOkAt = Date.now();
				// A missing reading stays null ("no sample", A2): never 0, and it drives no motion (flowDefs checks each figure).
				// Atlas Task 21 (Codex 004-04): EVERY successful answer replaces the guest's figures, an empty one too (the broker's
				// "not running: no stats"): it is kept as `none` at this time, so the old figures stop driving motion at once.
				S.stats.set(n, statsSample(s, Date.now()));
			}
		}
	} finally { S.statsBusy = false; }
	if (S.gfx && visible()) draw(false);
}

// ---- stats ages (Atlas Task 4) ---------------------------------------------------------------------------------------------------
/** The running guests the vm-stats round robin asks for (Task 16): those `onScreen` (all, when not given), each once, and never one
 *  whose name another guest shares: vm-stats is asked BY NAME (the broker's key; it answers 409 for a shared name), so such a guest
 *  shows "no sample" rather than figures that may be the other guest's. */
function statsCandidates(onScreen = () => true) {
	return fleet.rows.filter((r) => r.running && resolveName(r.name).count === 1 && onScreen(r));
}
// Test view (Task 16): the candidates and the cache keys, read by the browser checks through the mock-up's window.__mock.sceneStats.
// Read only: it changes nothing and asks nothing.
// Task 17: also the flows of the last draw (key, kind, guest name, direction, moving or not), for the same checks.
hooks.sceneStats = () => ({ candidates: statsCandidates().map((r) => ({ id: sceneId(r), name: r.name })), cached: [...S.stats.keys()], rows: [...(S.rowBySid?.keys() ?? [])],
	flows: [...(S.flows?.values() ?? [])].map((f) => ({ key: f.key, kind: f.kind, vm: f.vm ?? null, dir: f.dir ?? null, active: Boolean(f.active), route: f.route, rows: flowRows(f),
		mib: f.mib ?? null, rate: f.rate, aged: Boolean(f.aged), age: f.age ?? "", title: flowTitle(f), band: f.band ?? null })), // (rows: Task 19; mib … title: Task 21; band: phase 3 Task 10)
	// (Atlas phase 3 Task 10: the last particle step's heads per flow, R13-4: no trail points any more; and the pulled lane as built; read only)
	heads: S.gfx?.headLook?.() ?? null, pull: S.gfx?.pullLook?.() ?? null,
	brokerLock: S.gfx?.look?.("c:broker") ?? null, // (Task 21: the padlock's look as built, from scene3d-gfx.js)
	// (Task 22: each guest's memory strip as drawn, null = no strip, by guest name; read only)
	mem: [...(S.vmStates?.entries() ?? [])].map(([k, v]) => ({ vm: S.rowBySid?.get(k)?.name ?? null, mem: v.memFrac })),
	// (Atlas phase 3 Task 2: the chosen metric, and each guest's block: its composed state (scene3d-look.js), its look as built
	// (scene3d-gfx.js look("vm:<key>")) and its centre on the stage (pixels), so the dev tests aim at blocks, not labels; read only)
	metric: S.metric,
	// (Atlas phase 3 Task 4: the camera's pose and matrix, the preset in force and the last preset's record, the hover outline and the
	// selection ring as built (scene3d-gfx.js); read only)
	camera: S.gfx?.cameraPose?.() ?? null,
	preset: S.gfx ? { current: S.gfx.presetNow(), last: S.gfx.presetInfo() } : null,
	hover: S.gfx?.hoverLook?.() ?? null,
	ring: S.gfx?.ringLook?.() ?? null,
	// (Atlas phase 3 Task 5: the focus as last applied (modes, the connections guest, how many keys are drawn dimmed, the urgent guests
	// outside it) and the locate ring's record; read only)
	focus: S.focus ? { active: S.focus.active, modes: S.focus.modes, conn: S.focus.conn, dimmed: S.focus.drawn.size, outside: S.focus.outside.map((u) => u.name) } : null,
	locate: S.gfx?.locateLook?.() ?? null,
	// (Atlas phase 3 Task 7: Layers as built: open, the pair, a pending pick, plates or table, the plates' look (separation, plays, last
	// duration), each plate's face on screen, each trace's dash and segments as painted, the status lines and an ended comparison)
	layers: { open: S.layers.open, pair: S.layers.pair ? { ...S.layers.pair } : null, pick: S.lp.pick, yield: S.statsYield, mode: S.layers.open ? S.lp.mode : null, look: S.gfx?.layersLook?.() ?? null,
		rects: (S.gfx?.plateRects?.() ?? null)?.map((r) => (r ? { key: r.key, x0: Math.round(r.x0), y0: Math.round(r.y0), x1: Math.round(r.x1), y1: Math.round(r.y1) } : null)) ?? null,
		traces: S.lp.traces, status: S.layers.open ? S.lp.model?.status ?? [] : [], note: S.lp.note },
	drawn: S.gfx?.drawn?.() ?? null, // (frames drawn since the scene started: the tooltip-age check proves a window drew none)
	// (Atlas phase 3 Task 3: the tower host: its model (scene3d-host.js hostModel) and its look as built (scene3d-gfx.js look("c:host"):
	// kind, cage, hatched, slabs, slots, fans, zones), and the plate's words as rendered; read only)
	host: (() => { const m = hostNow(); return { cage: m.cage, disks: m.disks, fans: m.fans, tint: m.tint, readAtWords: m.readAtWords, read: S.hw.ok, look: S.gfx?.look?.("c:host") ?? null, plate: $("#s3-host-plate")?.textContent ?? null }; })(),
	blocks: [...(S.rowBySid?.entries() ?? [])].map(([sid, r]) => {
		const lk = S.looks.get(sid), br = S.gfx?.blockRect?.(`vm:${sid}`) ?? null;
		return { name: r.name, uuid: r.uuid ?? null, key: sid, metric: lk?.metric ?? null, fill: lk?.fill ?? null, missing: Boolean(lk?.missing), halted: Boolean(lk?.halted), fault: lk?.fault?.word ?? null,
			ageWords: lk?.ageWords ?? null, look: S.gfx?.look?.(`vm:${sid}`) ?? null, pose: S.gfx?.blockPose?.(`vm:${sid}`) ?? null, at: br ? { x: Math.round(br.cx), y: Math.round(br.cy) } : null,
			rect: br ? { x0: Math.round(br.x0), y0: Math.round(br.y0), x1: Math.round(br.x1), y1: Math.round(br.y1) } : null,
			corners: S.gfx?.blockCorners?.(`vm:${sid}`) ?? null }; // (Atlas phase 3 Task 9 fix round 2: the block's silhouette, for the dev test)
	}) });
// (Atlas phase 3 Task 2; Task 4) A camera preset applied at once (front | angle | top), for the dev tests through the mock-up's
// window.__mock: the same path as the toolbar's buttons and key P (applyPreset, so the buttons' pressed state follows), with 0 ms.
hooks.scenePreset = (name) => applyPreset(name, 0);
// (Atlas phase 3 Task 7) What a canvas click at page coordinates (x, y) would pick, for the dev tests through the mock-up's window.__mock:
// read only (no pick happens); null with no map
hooks.scenePickAt = (x, y) => S.gfx?.pickKey?.(x, y) ?? null;
// (Atlas phase 3 Task 8) The quality setting for the dev tests through the mock-up's window.__mock.sceneQuality: its record (read only),
// slow frame times injected through the render loop's own recorder (each replaces the measured time of one coming drawn frame), and
// one frame asked for. Nothing here changes the level directly: a step comes only from qualityStep over the recorded frames.
hooks.sceneQuality = {
	look: () => {
		const log = S.gfx?.frameLog() ?? [];
		let saved = null; try { saved = localStorage.getItem("atlas.scene.quality"); } catch {}
		return { level: S.quality, note: S.qualityNote, env: QUALITY_LEVELS[S.quality].env ? (S.env === "none" ? "loading" : S.env) : "off", button: $("#s3-quality")?.textContent ?? null, saved,
			gfx: S.gfx?.qualityLook() ?? null, drawn: S.gfx?.drawn() ?? null,
			frames: S.gfx ? { n: log.length, last: log.slice(-5).map((f) => Math.round(f.ms * 100) / 100), injectLeft: S.gfx.injectLeft() } : null };
	},
	inject: (list) => { if (!S.gfx) return false; S.gfx.injectFrames(list); return true; },
	hold: (ms) => { if (!S.gfx) return false; S.gfx.holdFrames(ms); return true; }, // (every drawn frame's time, until hold(null))
	reset: () => { if (!S.gfx) return false; S.gfx.resetFrames(); return true; },
	log: () => (S.gfx?.frameLog() ?? []).map((f) => ({ ms: Math.round(f.ms * 100) / 100, at: Math.round(f.at) })),
	kick: () => { if (!S.gfx) return false; S.gfx.kick(); return true; },
	partsCap: (k) => (S.gfx?.partsCap ? S.gfx.partsCap(k) : null), // (final fix wave item 13: a test seam, the drawn-point cap)
};
/** How old a guest's figures may be and still count: max(3 min, 2 x the round robin) while reads work, 3 min while they fail. */
const statsLimit = () => (S.reads.runSince !== null ? STATS_STALE_MIN : Math.max(STATS_STALE_MIN, 2 * Math.max(1, S.statsOn) * POLL_MS));
/** (final fix wave item 3, final review I3; re-review N5) blockState's options for a guest (its scene identity): the drawing limit, and
 *  notRead per guest (scene3d-layout.js statsNotRead): its own last read failed, or the reads are failing as such (two different guests in
 *  a row: a guest the round has not reached since then cannot be read either), never for a guest whose last read worked with no figures.
 *  blockState sets notRead only when no sample is in force, so a guest read before the failure keeps its figure. */
const statsOpts = (sid) => ({ limitMs: statsLimit(), notRead: statsNotRead(S.reads, sid, S.stats.get(sid) ?? null, S.statsOn) });
/** A guest's figures if they are fresh enough to draw from, else null. */
const freshStats = (r) => { const st = S.stats.get(sceneId(r)); return st && Date.now() - st.at <= statsLimit() ? st : null; };
/** A sample's age in words once it is older than 3 minutes (ruling T-fresh), else "" (A2). */
const ageWords = (st) => (st && Date.now() - st.at > STATS_STALE_MIN ? `${Math.floor((Date.now() - st.at) / 60_000)} min old` : "");
/** The vm-stats round: one guest per tick over the running guests on screen (s), for the caption. */
const statsRound = () => Math.max(1, S.statsOn) * POLL_MS / 1000;
/** The running guests whose figures are stale (their labels say how old; their flows stop). A "no sample" record (Task 21) is not
 *  counted: it carries no figure to age and moves nothing already. */
const staleNames = () => fleet.rows.filter((r) => r.running && S.stats.has(sceneId(r)) && !S.stats.get(sceneId(r)).none && !freshStats(r)).map((r) => sceneId(r));
/** The guests whose fresh figures are past 3 minutes old (Task 21: their motion is drawn aged), each with its age in whole minutes,
 *  so the 1 s clock redraws when a guest turns aged and once a minute after (the flows' age words follow). */
const agedNames = () => fleet.rows.filter((r) => { const st = r.running ? freshStats(r) : null; return st && !st.none && Date.now() - st.at > STATS_AGED_MS; }).map((r) => `${sceneId(r)}:${Math.floor((Date.now() - S.stats.get(sceneId(r)).at) / 60_000)}`);
const staleSig = () => `${staleNames().join("|")}/${agedNames().join("|")}`;
/** What a VM's hover tooltip and accessible name add about its figures (Task 21, builder question 4): the age of an aged sample
 *  (its motion dimmed), a stale one (nothing moves), or "no sample HH:MM". Computed live: a hidden label (labels off, auto by
 *  zoom, collisions) never leaves undated motion, because the block's own tooltip says it. "" when there is nothing to add. */
function statsNote(r) {
	const st = r?.running ? S.stats.get(sceneId(r)) : null;
	if (!st) return "";
	if (st.none) return ` · ${noSampleWords(st)}: nothing moves`;
	if (!freshStats(r)) return ` · traffic sample ${ageWords(st) || "too old"}: nothing moves`;
	// (Task 22, carried from Task 21's review: "motion dimmed and slowed" only while motion is really drawn for this guest)
	return ageWords(st) ? ` · traffic sample ${ageWords(st)}${motionDrawn(r) ? ": motion dimmed and slowed" : ""}` : "";
}
/** Is a guest's traffic drawn MOVING now (Task 22, carried from Task 21's review)? Only with a fresh sample that carries a send
 *  or receive figure over the motion threshold (netFlows: a CPU-only or sub-threshold sample draws no flow) and with motion on
 *  (not the console's motion switch, not reduced motion). The aged wording ("motion dimmed and slowed") is said only then. */
function motionDrawn(r) {
	const st = r?.running ? freshStats(r) : null;
	return Boolean(st && !st.none && netFlows(st).length && !reduced());
}
/** "no sample HH:MM": the time of the successful answer that carried no CPU, send or receive figure (Task 21). */
const noSampleWords = (st) => `no sample ${new Date(st.at).toLocaleTimeString("en-GB").slice(0, 5)}`;
/** Reads failing, and the newest figures past the limit: the caption's "flow data stale". */
const flowDataStale = () => S.reads.runSince !== null && Date.now() - (S.statsOkAt || S.reads.runSince) > STATS_STALE_MIN;
/**
 * The host's schematic plate (Atlas phase 3 Task 3, R9-E): scene3d-host.js plateParts in rows (the word "schematic", the cage and its
 * disks, the three zones, the fans by name), every part a span with textContent only (bay ids, statuses and fan names are broker
 * text). Re-rendered only when its words change; the placement (onFrame) re-measures it then.
 */
function paintPlate() {
	const el = $("#s3-host-plate"); if (!el) return;
	const m = hostNow(), parts = plateParts(m), sig = JSON.stringify(parts);
	if (sig === S.plateSig) return;
	S.plateSig = sig;
	S.hostUrg = hostUrgency(m); // (final fix wave item 2: what keeps the host's label and plate on the map under "labels off")
	const ROWS = [["head", null], ["disks", "disks"], ["zones", "zones"], ["fans", "fans"]];
	el.replaceChildren(...ROWS.map(([row, head]) => {
		const ps = parts.filter((p) => p.row === row);
		const spans = ps.map((p) => h("span", { class: `pp ${p.kind}`, text: p.text }));
		return head ? h("div", { class: `pr ${row}` }, h("span", { class: "ph", text: head }), h("span", { class: "pw" }, ...spans)) : h("div", { class: `pr ${row}` }, ...spans);
	}));
	el.dataset.cage = m.cage;
	el.setAttribute("aria-label", plateSentence(m));
	el._w = 0; // (measured again by the next frame)
}
/** Each VM label's "N min old" (empty while its figures are fresh) and the caption's stale note. No request, no redraw. */
function paintAges() {
	paintPlate(); // (Atlas phase 3 Task 3: the host plate's words, its last-read time included)
	fillList(); // (Atlas phase 3 Task 4: the open list's ages follow the clock; cells change only when their words do)
	paintTip(); // (and a guest's tooltip, whose reading carries its age)
	if (S.layers.open) renderLayers(); // (Atlas phase 3 Task 7: the plates' ages; words change in place, the faces only on new data)
	for (const [key, b] of S.labels) {
		if (!key.startsWith("vm:")) continue;
		const r = S.rowBySid?.get(key.slice(3)), st = r ? S.stats.get(sceneId(r)) : null;
		// (A2: past 3 min, whatever the round; the flow may still move, dimmed: Task 21. Atlas phase 3 Task 2: a halted guest whose last
		// sample exists keeps its age too, as its block state does)
		const word = st && !st.none ? ageWords(st) : "";
		// (Task 21: the accessible name carries the same note as the hover tooltip, live)
		const aria = vmAria(key);
		if (aria !== null && b.getAttribute("aria-label") !== aria) b.setAttribute("aria-label", aria);
		const a = b.querySelector(".m > .age"), sep = b.querySelector(".m > .sep-age");
		if (a && a.textContent !== word) a.textContent = word;
		if (sep && sep.textContent !== (word ? " · " : "")) sep.textContent = word ? " · " : "";
	}
	// (Atlas phase 3 Task 2: the fold groups' names and an open fold list follow the labels' live words)
	for (const gb of S.folds.values()) { const a = foldAria(gb.dataset.keys); if (gb.getAttribute("aria-label") !== a) { gb.setAttribute("aria-label", a); gb.title = a; } }
	if (S.foldOpen) fillFoldList(S.foldOpen);
	const cap = $("#s3-caption");
	if (cap) {
		const base = cap.textContent.replace(/ · flow data stale$/, "");
		const want = flowDataStale() ? `${base} · flow data stale` : base;
		if (cap.textContent !== want) cap.textContent = want;
		cap.classList.toggle("stale", Boolean(fleet.vmsError) || flowDataStale());
	}
	syncFresh();
}
/** (Atlas phase 3 Task 8 fix round 1) The freshness words must be on screen (design: ages in words). The caption holds them, but in a
 *  960 px band the toolbar's one row leaves it a few pixels; then the same words hang under the bar's left end (#s3-fresh), a hard
 *  obstacle for the labels and a panel for the host's plate. Shown only while the caption is cut short; a change of shown or hidden
 *  asks for a frame, so the labels make room. No request. */
function syncFresh() {
	const cap = $("#s3-caption"), el = $("#s3-fresh");
	if (!cap || !el) return;
	// (final fix wave item 10: the sampling round on its own line, white-space pre-line in scene3d.css)
	// (R14-4, Codex 014-04) The line shares the stage's top with the focus row (from the right) and the legend (whose heading it covered). Where
	// either would meet it, it keeps the evidence's age alone (the round stays in the caption's title), and it hangs under the focus row when
	// even that does not fit beside it; the legend keeps to its right (--s3-fresh-w). Placed through CSS variables on the tab body.
	const core = S.freshCore ? `${S.freshCore}${flowDataStale() ? " · flow data stale" : ""}` : "", full = core && S.freshRound ? `${core}\n${S.freshRound}` : core;
	const host = el.parentElement, left = host.getBoundingClientRect().left, row = $("#s3-focusrow"), rr = row && !row.hidden && row.getClientRects().length ? row.getBoundingClientRect() : null;
	const meets = (w) => Boolean(rr) && rr.left - left < w + 8;
	// (the full line's width is kept from when it was last drawn in full, so a crowded line is not redrawn each second to measure it)
	const put = (t) => { if (el.textContent !== t) el.textContent = t; };
	if (!S.freshFullW && !el.hidden) { put(full); S.freshFullW = el.offsetWidth; }
	const words = legendShown() || meets(S.freshFullW ?? 0) ? core : full;
	put(words);
	if (!el.hidden && words === full) S.freshFullW = el.offsetWidth;
	el.classList.toggle("stale", Boolean(fleet.vmsError) || flowDataStale());
	const cut = Boolean(words) && cap.scrollWidth > cap.clientWidth + 1;
	if (el.hidden === cut) { el.hidden = !cut; S.gfx?.kick(); if (cut && !S.freshFullW) { syncFresh(); return; } } // (just shown: now it can be measured)
	const w = el.hidden ? 0 : el.offsetWidth, under = w && meets(w) ? `${Math.ceil(rr.bottom - host.getBoundingClientRect().top)}px` : "";
	if (host.style.getPropertyValue("--s3-fresh-top") !== under) { if (under) host.style.setProperty("--s3-fresh-top", under); else host.style.removeProperty("--s3-fresh-top"); S.gfx?.kick(); }
	if (host.style.getPropertyValue("--s3-fresh-w") !== `${w}px`) host.style.setProperty("--s3-fresh-w", `${w}px`);
}

// ---- derive the scene state from the data ---------------------------------------------------------------------------------
/** The one issue a guest's block shows (scene3d-look.js issueOf: the one table, Atlas phase 3 Task 2). */
const primaryIssue = issueOf;
function vmIssues(r) { // every issue word for the card and the label's accessible name
	const out = [];
	for (const k of ["unreachable", "watched", "security", "reboot", "kernel", "stale"]) if (r.issues.includes(k)) out.push(k === "kernel" ? "kernel behind" : WORD[k] ?? ISSUES[k]?.label ?? k);
	if (r.monthly?.result === "failed") out.push("monthly patch failed");
	if (r.failedUnits.length) out.push(plural(r.failedUnits.length, "failed unit"));
	return out;
}
/**
 * A guest's state for the scene. Atlas phase 3 Task 2: `look` is its block (scene3d-look.js blockState on the chosen metric: fill,
 * missing, halted, fault level), composed from its cached sample, which counts only within the freshness limit (statsLimit; past
 * it the block is "no sample" while its label still says the sample's age). `laneRole` is its lane's colour role. memFrac stays for
 * the test view (Task 22: a "no sample" guest has none).
 */
function vmState(r, laneKind) {
	const fresh = freshStats(r);
	const mem = r.eff?.memory;
	const st = S.stats.get(sceneId(r)) ?? null;
	const none = r.running && st?.none;
	const memFrac = none ? null : fresh?.free !== null && fresh?.free !== undefined && r.memGib ? Math.max(0, 1 - fresh.free / (r.memGib * 1024)) : mem?.total_mib ? 1 - mem.available_mib / mem.total_mib : null;
	const issue = primaryIssue(r);
	const look = blockState(r, st, Date.now(), S.metric, statsOpts(sceneId(r)));
	S.looks.set(sceneId(r), look);
	const laneRole = `lane-${laneKind ?? "none"}`;
	const s = { power: r.power, unread: Boolean(issue ? unchecked(r) : lackWords(r)) /* (its issue is not known now, so losing or regaining one is no change: 015-01) */, sandbox: r.sandbox, xo: S.layout?.xo?.vm === sceneId(r), issue, memFrac, vcpus: r.vcpus, laneRole,
		look: { fill: look.fill, missing: look.missing, halted: look.halted, faultLevel: issue ? look.fault?.level ?? null : null } };
	s.sig = JSON.stringify([s.power, s.unread, s.sandbox, s.xo, issue, laneRole, look.fill === null ? null : Math.round(look.fill * 200), look.missing, look.halted, s.look.faultLevel, memFrac === null ? null : Math.round(memFrac * 50)]);
	return s;
}
function compState() {
	const d = S.data, host = d.host, sr = srOf(), checks = d.health?.checks?.filter((c) => c.result !== "INFO") ?? null;
	const runs = d.backups?.recent_runs ?? [];
	return {
		health: !checks ? "unknown" : checks.some((c) => c.result === "FAIL") ? "fail" : "ok",
		memFrac: host?.memory_gib ? host.memory_gib.used / host.memory_gib.total : null,
		srPct: sr?.physical_used_pct ?? null,
		// (Atlas phase 3 Task 3) the tower's geometry inputs only (cage, reported disks, zone levels): no ticking words, so the static
		// components are rebuilt only when what is drawn changes
		tower: towerSig(hostNow()),
		backup: backupRunning() ? "running" : !runs.length ? null : runs[0].status === "success" ? "ok" : "fail",
		// (Task 19: from authority.js. lock: held now; lockState: held / free / unknown; plans: the count, null while unknown. The
		// agent box's light shows the OPS LOCK, so its state says so: lock-held / lock-free / lock-unknown, never "busy".)
		...(() => { const lv = lockView(), pv = plansView(); return { lock: lv.state === "held", lockState: lv.state, plans: pv.state === "known" ? pv.count : null, agent: `lock-${lv.state}` }; })(),
	};
}
const srOf = () => { const s = S.data.srs; return Array.isArray(s) ? s.find((x) => x.name === "Local storage") ?? s[0] ?? null : null; };
// A backup run counts as running when its status says so (XO's run states; "pending"/"started" taken as running: set, not
// tested against a live run) and it has no duration yet.
const backupRunning = () => (S.data.backups?.recent_runs ?? []).some((r) => /^(running|started|pending)$/i.test(r.status ?? "") && !r.minutes);
const patchRunning = () => { const lv = lockView(); return Boolean(S.data.patch?.patch_run_in_progress || (lv.state === "held" && lv.patchRun)); };

/** The flows to draw now. Particles only where data says something is happening (Task 17: the rules are scene3d-layout.js's
 *  netFlows and jobFlows, checked in Node); a path with no evidence of activity is a faint line or nothing. */
function flowDefs() {
	const out = [], d = S.data;
	const running = fleet.rows.filter((r) => r.running);
	// The control path is always drawn (a faint line: it exists), but particles run only while the ops lock is KNOWN to be held:
	// an unknown lock (a failed read, or none yet) moves nothing (Task 19, Codex 004-01).
	const busy = lockView().state === "held";
	out.push({ key: "flow:control", kind: "control", role: FLOWS.control.role, route: ["agent", "broker", "xo", "host"], rate: busy ? 5 : 0, active: busy, speed: 5.5 });
	// Backups, patching and inventory collection: the data says THAT a run is going, never which guests it touches, so each is ONE
	// job-level flow between components (host → backups; broker → host; broker → the guests as a whole) that names no guest (Task 17;
	// inventory since Task 21, Codex 004 hypothesis 3: before, a flow went to every running guest while the one `running` flag was
	// set, which a one-guest refresh, skipped guests and guests already read all made wrong). The card says where the data is from.
	// (Inventory particles run from the guests to the broker: reverse, the direction the read data travels.)
	const job = { backup: { rate: 4 }, patch: { rate: 3 }, inventory: { rate: 2.5, reverse: true, speed: 6 } };
	for (const f of jobFlows({ backup: backupRunning(), patch: patchRunning(), inventory: Boolean(fleet.inventory?.running) })) out.push({ ...f, role: FLOWS[f.kind].role, ...job[f.kind], active: true });
	// A guest's measured traffic: its own send and receive on its link (all its interfaces, so never "egress"), each direction
	// only on its OWN fresh figure over the threshold; a missing figure (A2 "no sample"), a zero or a stale sample moves nothing.
	// Task 21 (builder question 4): a sample past 3 minutes (still inside the adaptive limit) moves aged: dimmed and slowed, and its
	// flow carries the age for the tooltip and the card.
	for (const r of running) {
		const st = freshStats(r), age = st ? ageWords(st) : "", m = netMotion(st ? Date.now() - st.at : 0);
		for (const n of netFlows(st)) {
			const send = n.dir === "send";
			// (Atlas phase 3 Task 10, P3-7) a fresh measured flow moves at its rate band's speed; an aged one (past 3 min) has no band and
			// keeps Task 21's slowed speed (ruling T10-Q1). (R13-4: no trail any more)
			const band = flowBand({ kind: "net", mib: n.mib, aged: m.aged });
			out.push({ key: `flow:net-${send ? "tx" : "rx"}:${sceneId(r)}`, kind: "net", vm: r.name, role: "net", route: [`vm:${sceneId(r)}`, `bus:${sceneId(r)}`], rate: n.rate * m.rateK, active: true, showLine: false,
				speed: band ? band.speed : 2.4 * m.speedK, band: band?.key ?? null, fade: m.fade, aged: m.aged, reverse: !send, mib: n.mib, dir: n.dir, age });
		}
	}
	return out;
}

// ---- draw (diff) ----------------------------------------------------------------------------------------------------------
function draw(initial) {
	const layout = layoutScene({ rows: fleet.rows, networks: fleet.networks ?? [] });
	S.layout = layout;
	S.rowBySid = new Map(fleet.rows.map((r) => [sceneId(r), r]));
	// (Atlas phase 3 Task 2: each guest's primary lane kind gives its fill's colour role)
	const laneKindOf = new Map(layout.vms.map((p) => [p.key, layout.lanes.find((l) => l.key === p.lane)?.kind ?? "none"]));
	S.looks = new Map();
	const states = new Map(fleet.rows.map((r) => [sceneId(r), vmState(r, laneKindOf.get(sceneId(r)))]));
	S.vmStates = states; // (Task 22: read only by the test view below)
	const flows = flowDefs();
	S.flows = new Map(flows.map((f) => [f.key, f]));
	S.gfx.setModel(layout, { vms: states, comps: compState() }, flows, { initial });
	S.gfx.setPull(pullNow()); // (Atlas phase 3 Task 10: the same lane stays pulled; a new layout's guests on it stand raised)
	// Atlas Task 4: how many measured-traffic flows move now (the tests read it: a stale guest's flow stops), and the stale set
	// this draw used (the 1 s clock redraws when it changes).
	$("#s3-stage").dataset.netFlows = String(flows.filter((f) => f.kind === "net" && f.active).length);
	S.staleSig = staleSig();
	announce(states);
	syncLabels(layout, states);
	applyFocus(); // (Atlas phase 3 Task 5: the dim on the rebuilt labels and the blocks' new states; the chip's count)
	selectionChanged(); // a new or rebuilt label, or the selected guest's block after a redraw
	describe(layout);
	// The caption says how fresh the picture is; when the VM list could not be re-read, it says so with the time of the
	// data on show (warning colour, and the reason in its tooltip).
	const cap = $("#s3-caption"), hhmm = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 5);
	const stale = Boolean(fleet.vmsError); // the latest attempt to re-read the VM list failed: say how old the picture is
	const when = stale ? (fleet.loadedAt ? `data from ${hhmm(fleet.loadedAt)} (could not refresh)` : "no VM list yet (could not load)") : new Date(fleet.loadedAt || Date.now()).toLocaleTimeString("en-GB");
	S.saidStale = stale;
	S.freshCore = stale ? when : `as of ${when}`; // (Task 8 fix round 1: the hanging freshness line's words, syncFresh)
	// (final fix wave item 10, final review M3) the sampling round, the one figure that says why most blocks read "no sample": the caption
	// ends with it, the hanging freshness line repeats it on a line of its own whenever the caption is cut short (even at 1440 px full
	// width the caption is), and the caption's title always holds the whole caption for a pointer that hovers it
	S.freshRound = `vm-stats: one guest every ${POLL_MS / 1000} s, ${statsRound()} s a round`;
	cap.textContent = `3d · ${plural(fleet.rows.length, "vm")} · ${plural(layout.lanes.filter((l) => l.kind !== "none").length, "network")} · ${when}`
		+ ` · ${S.freshRound}`; // (A2: the sampling round, ruling T-fresh)
	cap.classList.toggle("stale", Boolean(stale));
	cap.title = stale ? `${cap.textContent}. The VM list could not be re-read: ${fleet.vmsError}` : cap.textContent;
	paintAges(); // the labels' ages and the caption's "flow data stale"
	if (S.card) fillCard(S.card); // the open card shows the new figures
	fillList(); // (Atlas phase 3 Task 4: the open list shows the new readings)
	reseat(); // (R14-2: the card may have grown, or the focused label's words changed)
}
/** Changes since the last draw: announced to screen readers and listed briefly in the corner. */
function announce(states) {
	// States are keyed by scene id (uuid); messages name the VM (a removed VM's name comes from the previous round).
	// (R14-5, 015-01) What is announced of a guest's issue is issueStep's to say, from the guest's own new entry: without one (the inventory not
	// read, no entry, a skipped guest) the last KNOWN issue is kept, so nothing is called cleared and no old fault is called new; what really
	// changed is said at the next evidence. The failure and the recovery of the read itself are one line each.
	const prev = S.prev, u = inventoryUnread(), wasUnread = S.prevUnread ?? null; S.prevUnread = u?.words ?? null;
	// (R14-5 fix round 1) "read again" only after a good read this map has seen: not for the first collection ever, nor after a load in a gap
	const seen = Boolean(S.invSeen); if (!u) S.invSeen = true; else if (u.words === "not collected yet") S.invSeen = false;
	const step = new Map([...states.keys()].map((k) => { const r = S.rowBySid.get(k); return [k, r ? issueStep(prev?.get(k)?.known, r) : { known: prev?.get(k)?.known, say: [] }]; }));
	S.prev = new Map([...states].map(([k, s]) => [k, { power: s.power, known: step.get(k).known, name: S.rowBySid.get(k)?.name ?? k }]));
	if (!prev) return;
	const msgs = [], nm = (k) => S.rowBySid.get(k)?.name ?? prev.get(k)?.name ?? k;
	for (const [k, s] of states) {
		const p = prev.get(k);
		if (!p) msgs.push([nm(k), "appeared", "info"]);
		else {
			if (p.power !== s.power) msgs.push([nm(k), s.power.toLowerCase(), s.power === "Running" ? "ok" : "warn"]);
			const { say } = step.get(k);
			for (const w of say) msgs.push([nm(k), w === "cleared" ? "issue cleared" : WORD[w], w === "cleared" ? "ok" : "bad"]);
		}
	}
	for (const k of prev.keys()) if (!states.has(k)) msgs.push([nm(k), "removed", "muted"]);
	if ((u?.words ?? null) !== wasUnread) msgs.unshift(u ? ["inventory", u.words, "warn"] : ["inventory", seen ? "read again" : "read", "ok"]);
	if (!msgs.length) return;
	const t = new Date().toLocaleTimeString("en-GB").slice(0, 5);
	$("#s3-live").textContent = msgs.map(([k, w]) => `${k} ${w}`).join("; ");
	S.changes = [...msgs.map(([k, w, c]) => ({ t, k, w, c })), ...S.changes].slice(0, 4);
	$("#s3-changes").replaceChildren(...S.changes.map((c) => h("div", { class: `s3-chg ${c.c}` }, h("span", { class: "muted", text: c.t }), " ", h("span", { text: c.k }), " ", h("span", { class: "w", text: c.w }))));
}
/** (R14-5 fix round 1) Only the inventory's own answer says whether a collection is running (flowDefs). While there is none, the words for
 *  that, else null: an answer that nothing was collected yet still carries the flag, so a first collection shows as running. */
const collectionUnknown = () => { const u = fleet.inventory ? null : inventoryUnread(); return u ? `Whether a collection is running is unknown: the inventory is ${u.words}` : null; };
/** The reason in unchecked's words, without "faults unknown". */
const shortLack = (r) => /\((.*)\)$/.exec(unchecked(r)?.words ?? "")?.[1] ?? "not read";
/** The text alternative: what the scene shows, in a few sentences. */
function describe(L) {
	const rows = fleet.rows, run = rows.filter((r) => r.running).length, halted = rows.filter((r) => r.power === "Halted").length, other = rows.length - run - halted;
	const attn = rows.filter((r) => primaryIssue(r) && primaryIssue(r) !== "stale"), lacking = rows.filter((r) => !primaryIssue(r) && unchecked(r) && !unchecked(r).design), partly = rows.filter((r) => unreadParts(r).length), left = rows.filter((r) => unchecked(r)?.design);
	const some = (xs, f) => `${xs.slice(0, 12).map(f).join(", ")}${xs.length > 12 ? ` and ${xs.length - 12} more` : ""}`;
	const lanes = L.lanes.map((l) => `${l.name} (${l.kind}, ${plural(l.attached, "VM")})`).join(", ");
	const fl = [...S.flows.values()].filter((f) => f.active && f.kind !== "net");
	const kinds = [...new Set(fl.map((f) => FLOWS[f.kind].title))];
	const host = S.data.host;
	$("#s3-summary").textContent = [
		`Host ${host?.name ?? "(not read)"}${host?.product ? `, ${host.product}` : ""}; health ${compState().health}.`,
		plateSentence(hostNow()), // (Atlas phase 3 Task 3: the schematic plate's words)
		`${plural(rows.length, "VM")}: ${run} running, ${halted} halted${other ? `, ${other} paused or suspended` : ""}.`,
		`Networks: ${lanes || "none"}.`,
		L.fence ? `Sandbox networks are fenced off; ${L.gateways.length ? `the sandbox gateway is ${L.gatewayNames.join(", ")}` : "no guest has the sandbox gateway's address"}.` : "",
		`Xen Orchestra: ${L.xo.derived ? L.xo.name : "not identified among the VMs"}.`,
		attn.length ? `Needing attention: ${attn.map((r) => `${r.name} (${vmIssues(r).join(", ")})`).join("; ")}.` : inventoryUnread() ? `Guest faults unknown: the inventory is ${inventoryUnread().words}; ${lastKnown().words}.` : lacking.length || partly.length ? "" : "No VM needs attention.",
		// (015-01) no entry, a skipped one or a part not read is not "no fault": those guests are named with the reason, and only then the rest
		...(inventoryUnread() ? [] : [lacking.length ? `Faults unknown for ${some(lacking, (r) => `${r.name} (${shortLack(r)})`)}.` : "", partly.length ? `Not fully read: ${some(partly, (r) => `${r.name} (${unreadParts(r).join(", ")})`)}.` : "",
			!attn.length && (lacking.length || partly.length) ? "No other VM needs attention." : "", left.length ? `Not inventoried by design (sandboxes): ${some(left, (r) => r.name)}.` : ""]),
		// (Atlas phase 3 Task 2: what the blocks show, every state named: the metric and its domain, lowest and highest, no sample,
		// halted, the issues' glyphs and words, the ages)
		blockSummary(rows.filter((r) => S.looks.has(sceneId(r))).map((r) => ({ name: r.name, row: r, state: S.looks.get(sceneId(r)) })), S.metric),
		kinds.length ? `Active now: ${kinds.join(", ")}.` : collectionUnknown() ? "No plan, backup or patch run is running." : "No plan, backup, patch run or collection is running.",
		collectionUnknown() ? `${collectionUnknown()}.` : "",
		S.data.watch?.status?.guard ? `The guard checks every 30 s (last ${ago(S.data.watch.status.guard.last)}: ${S.data.watch.status.guard.summary ?? (S.data.watch.status.guard.ok ? "ok" : "attention")}).` : "",
	].filter(Boolean).join(" ");
}

// ---- labels (the components' buttons) -----------------------------------------------------------------------------------
/** A component's label button (made once, kept by key). */
function labelButton(key) {
	let b = S.labels.get(key);
	if (!b) {
		b = h("button", { type: "button", class: "s3-lbl", "data-key": key });
		b.addEventListener("click", () => openCard(key));
		// (R14-2) with a panel open over the map the label is seated clear of it AT ONCE, not at the next frame (onFrame only places the DOM); never
		// from inside a placement or a label rebuild, which places everything itself
		b.addEventListener("focus", () => { S.focusKey = key; S.gfx?.setHover(key); reseat(); S.gfx?.kick(); });
		b.addEventListener("blur", () => { if (S.focusKey === key) { S.focusKey = null; S.gfx?.setHover(null); } });
		b.addEventListener("pointerenter", () => S.gfx?.setHover(key));
		// (Atlas phase 3 Task 4) leaving a label hands the hover back: to the focused label if any, else to nothing (the canvas re-picks
		// what lies under the pointer on its next move); before, the label's hover outline stayed after the pointer had left it
		b.addEventListener("pointerleave", () => { if (S.focusKey !== key) S.gfx?.setHover(S.focusKey ?? null); });
		S.labels.set(key, b);
	}
	return b;
}
/**
 * A guest's label (Atlas phase 3 Task 2): line 1 its name (.n), line 2 (.m) its parts (scene3d-look.js labelParts) as spans, text
 * only: the reading or "halted" (.p), then the age (.age, kept live by paintAges with its own separator .sep-age), then the fault
 * (.p.fault). Rebuilt only when the name or the parts change.
 */
/** Set a label's class list from its state, keeping the placement's own classes ("hid", "on": onFrame's, per frame). (Atlas phase 3
 *  Task 4, C-3) A plain className write dropped them, so every data draw showed every hidden label until the next frame put "hid" back:
 *  a flicker of hidden labels on each draw, which Task 21's labels-off check once read as the label being shown. */
function setLabelClass(b, cls) {
	const keep = ["hid", "on"].filter((c) => b.classList.contains(c));
	const next = `s3-lbl ${cls.replace(/\s+/g, " ").trim()}${keep.length ? ` ${keep.join(" ")}` : ""}`;
	b.className = next;
}
function vmLabelFor(key, name, parts, cls, aria) {
	const b = labelButton(key);
	setLabelClass(b, cls);
	const sig = JSON.stringify([name, parts.filter((p) => p.kind !== "age")]);
	if (b.dataset.text !== sig) {
		const age = parts.find((p) => p.kind === "age")?.text ?? "";
		const kids = [];
		const quiet = parts.filter((p) => p.quiet).map((p) => p.text).join(" · "); if (quiet) b.dataset.quiet = quiet; else delete b.dataset.quiet; // (015-02)
		parts.forEach((p, i) => {
			if (p.kind === "age" || p.quiet) return;
			if (i > 0 && kids.length) kids.push(h("span", { class: "sep", text: " · " }));
			kids.push(h("span", { class: `p ${p.kind}`, text: p.text }));
			// the age goes right after the reading: its separator and text are kept live by paintAges
			if (kids.length === 1) kids.push(h("span", { class: "sep-age", text: age ? " · " : "" }), h("span", { class: "age", text: age }));
		});
		b.replaceChildren(h("span", { class: "n", text: name }), h("span", { class: "m" }, kids));
		b.dataset.text = sig;
	}
	b.setAttribute("aria-label", aria);
	S.desc.set(key, aria);
	return b;
}
function labelFor(key, text, cls, aria) {
	const b = labelButton(key);
	setLabelClass(b, cls);
	// Text: "name" or "name\0sub"; a sub starting with a marker glyph is split so the compact form can keep the glyph only.
	if (b.dataset.text !== text) {
		const [name, sub] = text.split("\u0000");
		const m = sub?.match(/^([✕▼◆○■◦]) (.*)$/);
		// (filter(Boolean): replaceChildren would print a null as the text "null")
		b.replaceChildren(...[h("span", { class: "n", text: name }), sub === undefined ? null : m ? h("span", { class: "g" }, h("span", { class: "gg", text: m[1] }), h("span", { class: "gw", text: ` ${m[2]}` })) : h("span", { class: "g", text: sub })].filter(Boolean));
		b.dataset.text = text;
	}
	b.setAttribute("aria-label", aria);
	S.desc.set(key, aria);
	return b;
}
function syncLabels(L, states) { S.placing = true; try { buildLabels(L, states); } finally { S.placing = false; } } // (R14-2: a refocus in here places nothing)
function buildLabels(L, states) {
	const want = [];
	const host = S.data.host, sr = srOf(), cs = compState();
	// (final fix wave item 2, Task 3 review M2) a failed disk makes the host urgent: its label is lvl-fault (pinned, kept under labels off)
	{ const hu = hostUrgency(hostNow()); S.hostUrg = hu;
		want.push(labelFor("c:host", host?.name ?? "host", `comp${hu.fault ? " lvl-fault" : ""}`, `Host ${host?.name ?? ""}: health ${cs.health}${cs.memFrac !== null ? `, memory ${Math.round(cs.memFrac * 100)} % used` : ""}${hu.fault ? `; failed disk ${hu.failed.join(", ")}` : ""}`)); }
	want.push(labelFor("c:agent", "agent", "comp small", "Agent container on this Mac"));
	{ const lv = lockView(), pv = plansView(); // (Task 19: the label says unknown as the cards and the header do)
		want.push(labelFor("c:broker", `broker${lv.state === "held" ? " · lock" : lv.state === "unknown" ? " · lock ?" : ""}`, "comp small", `Broker on this Mac: ops lock ${lockWords(lv)}; plans waiting for your approval: ${plansWords(pv)}`)); }
	want.push(labelFor("c:llm", "local model", "comp small", "Local language model on this Mac"));
	if (!L.xo.derived) want.push(labelFor("c:xo", "xen orchestra", "comp small", "Xen Orchestra (not identified among the VMs)"));
	want.push(labelFor("c:sr", `storage${sr ? ` · ${Math.round(sr.physical_used_pct)} %` : ""}`, "comp small", `Storage repository ${sr?.name ?? ""}${sr ? `: ${sr.physical_used_pct} % physically used` : ""}`));
	want.push(labelFor("c:backups", `backups${cs.backup === "running" ? " · running" : cs.backup === "fail" ? " · failed" : ""}`, `comp small ${cs.backup === "fail" ? "bad" : ""}`, `Backups: last run ${cs.backup ?? "unknown"}`));
	for (const l of L.lanes) {
		want.push(labelFor(l.key, `${l.name}\u0000${l.kind}${l.bridge ? ` · ${l.bridge}` : ""}`, `lane ${l.sandbox ? "sbx" : ""}`, `Network ${l.name}, ${l.kind}${l.bridge ? `, bridge ${l.bridge}` : ""}, ${plural(l.attached, "VM")}`));
		for (const p of L.vms.filter((v) => v.lane === l.key)) { // a gateway counts under its primary lane
			const r = S.rowBySid.get(p.key), s = states.get(p.key);
			if (!r || want.includes(S.labels.get(`vm:${p.key}`))) continue;
			const role = p.gateway ? "sandbox gateway, " : L.xo.vm === p.key ? "Xen Orchestra, " : r.sandbox ? "sandbox, " : "";
			// (Atlas phase 3 Task 2: two lines, the name and line 2, the block's reading or state, its age and its fault, all as words)
			const look = S.looks.get(p.key), parts = labelParts(r, look, S.metric), lvl = look?.fault?.level;
			want.push(vmLabelFor(`vm:${p.key}`, p.name, parts, `vm ${s.issue ? `has-issue ${s.issue} lvl-${lvl}` : lvl ? `lvl-${lvl}` : ""} ${r.running ? "" : "off"} ${look?.missing ? "missing" : ""} ${look?.halted ? "halted" : ""} ${r.unread ? "unread" : ""}`,
				`VM ${p.name}: ${role}${r.power.toLowerCase()}${vmIssues(r).length ? `, ${vmIssues(r).join(", ")}` : ""}; ${parts.filter((x) => x.kind !== "age").map((x) => x.text).join(" · ")}`));
		}
	}
	// Any VM not placed yet goes at the end.
	for (const p of L.vms) if (!want.includes(S.labels.get(`vm:${p.key}`))) { const r = S.rowBySid.get(p.key); if (r) { const parts = labelParts(r, S.looks.get(p.key), S.metric); want.push(vmLabelFor(`vm:${p.key}`, p.name, parts, "vm", `VM ${p.name}: ${r.power.toLowerCase()}; ${parts.filter((x) => x.kind !== "age").map((x) => x.text).join(" · ")}`)); } }
	// (015-02) what a failed read keeps of each guest's label: its rank and its text at the last good read, shown or not (labels off, a fold)
	for (const p of L.vms) { const b = S.labels.get(`vm:${p.key}`), r = S.rowBySid.get(p.key); if (b && r && !r.unread) { b._rank = { fault: b.classList.contains("lvl-fault"), attention: b.classList.contains("lvl-attention") }; b._readText = b.dataset.text; } }
	const box = $("#s3-labels");
	for (const [k, b] of S.labels) if (!want.includes(b)) { b.remove(); S.labels.delete(k); S.desc.delete(k); }
	// Re-append in order only when the order changed (appending a focused button would blur it).
	const order = want.map((b) => b.dataset.key).join("|");
	if (order !== S.lastSig) { const f = document.activeElement; want.forEach((b) => box.append(b)); if (f && box.contains(f)) f.focus({ preventScroll: true }); S.lastSig = order; }
}
/** Each frame: place the labels (level of detail by zoom), the tooltip and the open card. */
let statsAt = 0;
function onFrame(g) {
	S.placing = true; S.again = false;
	try { placeAll(g); if (S.again && S.focusKey) placeAll(g); } finally { S.placing = false; } // (once more at most: the fold list moved after the seat was taken)
}
/**
 * (R14-2) Seat the focused label again NOW, because a panel opened, moved or was refilled, or the label itself was rebuilt: until the next
 * frame it would lie under the panel. Only places the DOM (as every frame does); nothing with no label focused or no panel open. Inside a
 * placement it asks for one more pass instead.
 */
function reseat() {
	if (S.placing) { S.again = true; return; }
	if (S.focusKey && S.gfx && S.drawn && openPanels().length) onFrame(S.gfx);
}
function placeAll(g) {
	const stage = $("#s3-stage"), W = stage.clientWidth, H = stage.clientHeight;
	// Frame statistics on the stage, once a second (read by the browser checks; harmless otherwise).
	if (performance.now() - statsAt > 1000) { statsAt = performance.now(); stage.dataset.stats = JSON.stringify(g.stats()); }
	syncPresetButtons(); // (Atlas phase 3 Task 4: a hand move clears the pressed preset)
	const spacing = g.ppu() * 1.75; // pixels between neighbouring VMs at the target distance
	// Pass 1: what each label WANTS (level of detail by zoom and mode), where it is and its screen rectangle. Atlas phase 3 Task 2: a
	// guest's label always wants to show (except with labels off): it sits in the label column right of its block (CSS translate 0
	// -50%), and where it cannot, it folds into a group (pass 2) instead of shrinking or dropping its words (R9-D).
	// (R14-2, Codex 014-02) The label with the KEYBOARD FOCUS always shows, but takes no part in this placement ahead of its turn: it is laid
	// out as it would be without the focus (`rest`), so moving the focus moves no label, and is seated apart afterwards (seatFocused).
	const items = [], cand = [], obstacles = [];
	let focused = null;
	for (const [k, b] of S.labels) {
		const p = g.project(k);
		const isVm = b.classList.contains("vm"), isLane = b.classList.contains("lane");
		const special = k === S.hoverKey || k === S.card?.key, hasFocus = k === S.focusKey;
		let want = Boolean(p && p.x > -40 && p.x < W + 40 && p.y > -20 && p.y < H + 20);
		// (final fix wave item 2, final review I4, R9-C: urgent labels are exempt from every label-suppression rule, "labels off" included:
		// an urgent guest's, and the host's while a disk has failed)
		if (want && S.labelMode === "off") want = special || b.classList.contains("lvl-fault");
		else if (want && S.labelMode === "auto" && !isVm && b.classList.contains("small")) want = special || spacing > 36;
		const rest = want; // (does it want to show without the focus?)
		if (hasFocus && p) want = true; // (a block off the stage too: the label is then seated at the stage's edge)
		b.classList.toggle("on", special || hasFocus);
		if (p) b.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
		if (want) {
			if (!b._w || b.dataset.mt !== b.dataset.text) { b._w = b.offsetWidth; b._h = b.offsetHeight; b.dataset.mt = b.dataset.text; b._alts = null; }
			// (015-02) while the inventory is not read a guest's label keeps the ROOM and the RANK its last known fault gave it (nothing is drawn or
			// said of that fault), so the labels' own state folds no guest and closes no open list (a guest beside the wider statement may still give way)
			const blind = b.classList.contains("unread"); // (the label's own state: a frame between the read and the labels' rebuild changes nothing)
			// (the rank is kept when the labels are built, buildLabels; the room when one is measured, for the metric it then showed)
			if (isVm && !blind) b._room = { w: b._w, text: b.dataset.text, metric: S.metric };
			const was = isVm && blind ? b._rank : null, room = isVm && blind && b._room?.metric === S.metric && b._room.text === b._readText ? b._room.w : 0;
			if (room > b._w) b._w = room;
			const isFault = was?.fault || b.classList.contains("lvl-fault"), isAttn = was?.attention || b.classList.contains("lvl-attention");
			const r = isLane ? { x0: p.x - b._w - 6, x1: p.x - 6, y0: p.y - b._h / 2, y1: p.y + b._h / 2 } : isVm ? { x0: p.x, x1: p.x + b._w, y0: p.y - b._h / 2, y1: p.y + b._h / 2 } : { x0: p.x - b._w / 2, x1: p.x + b._w / 2, y0: p.y - b._h, y1: p.y };
			// Priority when labels collide: the hovered/focused/open one, components, lanes, guests with a fault, with attention, others.
			// (Atlas phase 3 Task 5: a dimmed guest's label gives way to every other; an urgent one is never dimmed)
			const prio = special ? 0 : b.classList.contains("comp") ? 1 : isLane ? 2 : isFault ? 3 : b.classList.contains("dim") ? 4.5 : isAttn ? 3.5 : 4;
			// A guest's label may also take another slot in its column, always to the RIGHT of its block: above or below its middle (up to
			// five label heights) and further right (up to 270 px), nearest first; a moved label gets a hairline leader to its block
			// (Task 2 fix round 1: at the home zoom a label is several blocks wide, so the column needs room to stagger).
			if (isVm && !b._alts) { const hh = b._h * 1.05; b._alts = [0, 36, 80, 140, 200, 270].flatMap((dx) => [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5].filter((k) => dx || k).map((k) => ({ dx, dy: k * hh }))).sort((a, c) => Math.hypot(a.dx, 1.4 * a.dy) - Math.hypot(c.dx, 1.4 * c.dy)); }
			// (final fix wave item 8, final review M9) a lane's label may step a label height or two up or down when its place is taken (the
			// host's plate now goes before the lanes): in a short band the plate and the lanes' names otherwise lay over each other
			if (isLane && !b._alts) { const hh = b._h * 1.05; b._alts = [-1, 1, -2, 2].map((k) => ({ dx: 0, dy: k * hh })); }
			const item = { key: k, ...r, prio, special, pin: (isVm || k === "c:host") && isFault /* (R9-C: an urgent guest's label is never folded; fix round 1; the host's with a failed disk: final fix wave item 2) */, fold: isVm && S.labelMode !== "off", alts: isVm || isLane ? b._alts : undefined };
			if (rest) items.push(item);
			// (its size as it now stands: a pulled lane's NIC note adds a line that the measured size above does not know of; grown from its anchor)
			if (hasFocus) { const dw = b.offsetWidth - b._w, dh = b.offsetHeight - b._h; focused = { item, grown: (q) => (isLane ? { ...q, x0: q.x0 - dw, y0: q.y0 - dh / 2, y1: q.y1 + dh / 2 } : isVm ? { ...q, x1: q.x1 + dw, y0: q.y0 - dh / 2, y1: q.y1 + dh / 2 } : { ...q, x0: q.x0 - dw / 2, x1: q.x1 + dw / 2, y0: q.y0 - dh }) }; }
		}
		cand.push({ b, k, want, p });
		// Another guest's block is a soft obstacle (the middle of its projected box): a label takes a slot of its column clear of it when
		// one is free, else lies over it; only a collision with another label folds it (Task 2 fix round 1).
		// (Atlas phase 3 Task 3: the block under the POINTER is a hard obstacle, its whole rectangle: no other label may land on it, or the
		// pointer would leave the canvas for that label and the hover, its tooltip and the label it made special would all drop)
		if (isVm) { const br = g.blockRect(k); if (br) { const hard = k === S.hoverKey && Boolean(S.hoverAt), ix = hard ? 0 : (br.x1 - br.x0) * 0.18, iy = hard ? 0 : (br.y1 - br.y0) * 0.18; obstacles.push({ key: k, x0: br.x0 + ix, x1: br.x1 - ix, y0: br.y0 + iy, y1: br.y1 - iy, hard }); } }
	}
	// (Atlas phase 3 Task 4, known flake C-3) The pointer's own spot is a hard obstacle that belongs to no label, so NO label may take a slot
	// over it: not even the hovered guest's own label, which its block's hard obstacle exempts. A label appearing under a still pointer
	// took the pointer off the canvas, which ended the hover that had shown the label, and the tooltip with it.
	if (S.hoverKey && S.hoverAt) obstacles.push({ key: "pointer", x0: S.hoverAt.x - 8, x1: S.hoverAt.x + 8, y0: S.hoverAt.y - 8, y1: S.hoverAt.y + 8, hard: true });
	// Pass 2: place in priority order; a label that would cover a placed LABEL in each of its slots is hidden, and a guest's joins a
	// counted group (scene3d-look.js placeLabels). The hovered, focused or open label, and an urgent (fault) guest's (R9-C), always show.
	const top = $("#tab-3d .s3-bar")?.offsetHeight ?? 40; // (the toolbar floats over the stage's top edge)
	// (Atlas phase 3 Task 5) the focus row hangs under the toolbar's right end while a focus mode is on: a hard obstacle, as the pointer's
	// spot, so no label (the host's plate included) lands under it, and the rest of the stage's top keeps its labels where they were
	{ const fr = $("#s3-focusrow"); if (fr && !fr.hidden) { const a = fr.getBoundingClientRect(), o = stage.getBoundingClientRect(); obstacles.push({ key: "focusrow", x0: a.left - o.left, x1: a.right - o.left, y0: a.top - o.top, y1: a.bottom - o.top, hard: true }); } }
	// (Task 8 fix round 1) the freshness line hangs under the bar's left end while the caption is cut short: a hard obstacle too
	{ const fl = $("#s3-fresh"); if (fl && !fl.hidden) { const a = fl.getBoundingClientRect(), o = stage.getBoundingClientRect(); obstacles.push({ key: "fresh", x0: a.left - o.left, x1: a.right - o.left, y0: a.top - o.top, y1: a.bottom - o.top, hard: true }); } }
	if (S.layers.open) placeLayers(g, obstacles); // (Atlas phase 3 Task 7: the plates' readings and the Layers box)
	const bounds = { x0: 4, y0: top + 2, x1: W - 4, y1: H - 4 };
	const plate = placePlateItem(g, items, bounds);
	const { shown, groups, offset, placed } = placeLabels(items, obstacles, bounds);
	if (S.card) placeCard(); // (before the focused label's seat, which must clear the card where this frame puts it)
	S.seatRoom = { hard: obstacles.filter((q) => q.hard), bounds }; // (for syncCovered: is there room to seat a covered label?)
	if (focused) {
		// (R14-2) the open panels' rectangles are reserved for this label alone: laying every label out round a panel would move the whole map
		// each time one opened. `placed` and `groups` stay as they are: the fold buttons keep their places and an open group its guests
		const { item, grown } = focused, at = placed.find((q) => q.key === item.key);
		const { dx, dy } = seatFocused(grown(item), at ? grown(at) : null, placed, obstacles, panelRects(stage), bounds);
		shown.add(item.key);
		if (dx || dy) offset.set(item.key, { dx, dy }); else offset.delete(item.key);
	}
	let leaders = "";
	if (plate) {
		const on = shown.has(plate.key), o = offset.get(plate.key) ?? { dx: 0, dy: 0 }, x = plate.x0 + o.dx, y = plate.y0 + o.dy;
		plate.el.classList.toggle("hid", !on);
		if (on) {
			plate.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
			// Away from its place over the host's label, a hairline leader joins the plate's nearest edge point to the label's anchor.
			if (Math.hypot(x - plate.home.x0, y - plate.home.y0) > 2) {
				const lx = Math.max(x, Math.min(plate.hp.x, x + plate.w)), ly = Math.max(y, Math.min(plate.hp.y, y + plate.h));
				leaders += `M${Math.round(plate.hp.x)} ${Math.round(plate.hp.y)}L${Math.round(lx)} ${Math.round(ly)}`;
			}
		}
	} else $("#s3-host-plate")?.classList.add("hid");
	let ties = "";
	for (const c of cand) {
		const on = c.want && shown.has(c.k);
		c.b.classList.toggle("hid", !on);
		const o = offset.get(c.k);
		// (final fix wave item 5, Codex 010 §4) a fault guest's label is TIED to its own block: a coral line from the label's left end to
		// the block's projected centre, with a small ring there, so the fault never reads as a neighbour's (a selected, glowing guest
		// beside it, or one overlapping it in projection). Drawn over the canvas, in its own path (the leaders' path is unchanged).
		const tieIt = on && c.p && c.k.startsWith("vm:") && c.b.classList.contains("lvl-fault");
		if (tieIt) {
			const br = g.blockRect(c.k);
			if (br) {
				const bx = Math.round(br.cx), by = Math.round(br.cy), lx = Math.round(c.p.x + (o?.dx ?? 0)), ly = Math.round(c.p.y + (o?.dy ?? 0));
				ties += `M${bx} ${by}L${lx} ${ly}M${bx - 3} ${by}a3 3 0 1 0 6 0a3 3 0 1 0 -6 0`;
			}
		}
		if (o && c.p) {
			c.b.style.transform = `translate(${Math.round(c.p.x + o.dx)}px, ${Math.round(c.p.y + o.dy)}px)`;
			// a hairline from the block's label anchor to the moved label's left edge (a fault label keeps it beside its tie)
			if (on) leaders += `M${Math.round(c.p.x)} ${Math.round(c.p.y)}L${Math.round(c.p.x + o.dx)} ${Math.round(c.p.y + o.dy)}`;
		}
	}
	const lp = $("#s3-leaders path"); if (lp && lp.getAttribute("d") !== leaders) lp.setAttribute("d", leaders);
	const tp = $("#s3-leaders path.tie"); if (tp && tp.getAttribute("d") !== ties) tp.setAttribute("d", ties);
	syncFolds(groups, items, placed, obstacles);
	syncCovered(); // (R13-1: labels and the card move with the camera; nothing to do with no panel open and nothing marked)
	paintTip();
}
/** The tooltip under the pointer (each drawn frame, and from the 1 s clock: Atlas phase 3 Task 4, so a still tooltip's age follows the
 *  clock while no frame is drawn, as under reduced motion; it draws no frame itself, so true idle holds). */
function paintTip() {
	const tip = $("#s3-tip");
	// Tooltip under the pointer: a flow's title, or a component's one-line status (the same words as its button's name).
	// (Task 21: a VM's tooltip adds its sample's age or "no sample", live: see statsNote)
	const tipBase = (k) => { const d = S.desc.get(k); return d === undefined ? null : k.startsWith("vm:") ? `${d}${statsNote(S.rowBySid?.get(k.slice(3)))}` : d; };
	const on = S.hoverKey && S.hoverAt && S.hoverKey !== S.card?.key;
	// (Atlas phase 3 Task 4, design §14 P3-3) A guest's tooltip is a compact card: its name, then its power and the chosen metric's reading
	// with the sample's age, then its issue (glyph and word, or "no issue"), then the traffic note (statsNote: an aged or stale sample's
	// age, "no sample HH:MM"). Every part is text in its own element (textContent only); rebuilt only when a word changes.
	const vr = on && S.hoverKey.startsWith("vm:") ? S.rowBySid?.get(S.hoverKey.slice(3)) ?? null : null;
	if (vr) {
		const sid = S.hoverKey.slice(3), smp = S.stats.get(sid) ?? null, lk = S.looks.get(sid) ?? blockState(vr, smp, Date.now(), S.metric, statsOpts(sid));
		const t = tipParts(vr, lk, smp, Date.now(), S.metric), note = statsNote(vr).replace(/^ · /, "");
		const sig = JSON.stringify([t, note]);
		if (tip.dataset.sig !== sig) {
			tip.className = "s3-tip vm";
			tip.replaceChildren(h("div", { class: "tn", text: t.name }),
				h("div", { class: "tl" }, h("span", { class: `tp ${t.power}`, text: t.power }), h("span", { class: "sep", text: " · " }), h("span", { class: "tm", text: t.metric })),
				h("div", { class: `ti ${t.level ? `lvl-${t.level}` : "none"}`, text: t.issue }),
				...(note ? [h("div", { class: "tx", text: note })] : []));
			tip.dataset.sig = sig;
		}
		tip.hidden = false;
		tip.style.transform = `translate(${Math.round(S.hoverAt.x)}px, ${Math.round(S.hoverAt.y)}px)`;
		return;
	}
	const tipText = on ? (S.hoverKey.startsWith("flow:") ? (S.flows.get(S.hoverKey) ? flowTitle(S.flows.get(S.hoverKey)) : null) : tipBase(S.hoverKey)) : null;
	tip.hidden = !tipText;
	if (tipText) {
		if (tip.dataset.sig !== tipText) { tip.className = "s3-tip"; tip.textContent = tipText; tip.dataset.sig = tipText; }
		tip.style.transform = `translate(${Math.round(S.hoverAt.x)}px, ${Math.round(S.hoverAt.y)}px)`;
	}
}

/**
 * The host plate's placement item (Atlas phase 3 Task 3). The plate takes part in the label placement (scene3d-look.js placeLabels) as a
 * PINNED item: it carries R9-E's honesty words ("disks not read", a failed disk, "no reading"), so like an urgent guest's label (R9-C)
 * it is never folded or hidden by another label. Priority 5: placed LAST, after every component, lane and guest label, so it never
 * displaces one (the guests' label column and its fold groups are exactly what they would be without it); it takes the first of its
 * places clear of the placed labels and of the blocks, else the first clear of the labels, else its own place. Its places,
 * nearest first: stacked above the host's label (the floor behind the host is empty), beside the host's label on either side, higher
 * up, then docked in the stage's top-left, top-right or bottom-right corner (a leader line joins it to the host then), and last beside
 * the tower's body lower down. It takes the first place clear of labels and blocks, else the first clear of labels. Only
 * places wholly inside the stage and clear of its panels are offered (the first of them is the item's own place); with none, it
 * stays above the label.
 * @returns { key, el, x0, y0 } (the chosen base corner; placeLabels' offset moves it) or null when the plate is not shown
 */
/** (Task 8 fix round 1) The bottom of the hanging freshness line on the stage (CSS px), or `y0` when it is hidden or higher. */
function freshBottom(y0) {
	const fl = $("#s3-fresh"), st = $("#s3-stage");
	if (!fl || fl.hidden || !st) return y0;
	return Math.max(y0, fl.getBoundingClientRect().bottom - st.getBoundingClientRect().top);
}
function placePlateItem(g, items, bounds) {
	const el = $("#s3-host-plate"), hp = g.project("c:host");
	// (final fix wave item 2, Task 3 review M2) under "labels off" the plate stays while it carries an urgent or not-read word: a failed
	// disk, or "disks not read"
	if (!el || !hp || !S.plateSig || (S.labelMode === "off" && !(S.hostUrg?.fault || S.hostUrg?.notRead))) return null;
	if (!el._w) { el._w = el.offsetWidth; el._h = el.offsetHeight; }
	const hl = S.labels.get("c:host"), lh = hl?._h || hl?.offsetHeight || 18, lw = hl?._w || hl?.offsetWidth || 60;
	const pw = el._w, ph = el._h, side = pw / 2 + lw / 2 + 10;
	// Candidate top-left corners (a short stage, such as the band above the fleet, has no room above the host: the docks then).
	const rel = (list) => list.map(([dx, dy]) => ({ x0: hp.x - pw / 2 + dx, y0: hp.y + dy }));
	const corners = [
		...rel([[0, -lh - 4 - ph], [side, -ph], [-side, -ph], [side, -ph - ph / 2], [-side, -ph - ph / 2], [0, -lh - 4 - 2 * ph], [side, -2 * ph], [-side, -2 * ph]]),
		// the docks: the stage's top-left, top-right and bottom-right corners (the Mac's corner and the far corners are where guests'
		// labels are least likely; bottom-left holds the changes list)
		// (Task 8 fix round 1: the top-left dock starts under the freshness line while it hangs there, so the plate keeps its corner)
		{ x0: bounds.x0 + 4, y0: freshBottom(bounds.y0) + 4 }, { x0: bounds.x1 - pw - 4, y0: bounds.y0 + 4 }, { x0: bounds.x1 - pw - 4, y0: bounds.y1 - ph - 4 },
		// last, beside the tower's body lower down, where the first lanes' guests stand
		...rel([6, 30, 60, 90, 120, 160, 200].flatMap((dy) => [[-side, dy], [side, dy]])),
	];
	// The stage's own panels (the legend, the card, a fold list, the changes list) are not labels, so placeLabels cannot see them: a
	// place under one of them is never offered (the plate would be hidden behind it).
	// (Their rectangles are read at most every 400 ms: reading layout in every frame would force a style pass after the labels moved.)
	const now = performance.now();
	if (!el._panels || now - el._panelsAt > 400) {
		const sr = $("#s3-stage").getBoundingClientRect();
		el._panels = ["#s3-legend", "#s3-card", "#s3-fold-list", "#s3-changes", "#s3-layers .s3-lbox", "#s3-fresh"].map((q) => $(q)).filter((e) => e && !e.hidden && e.offsetWidth) // (#s3-fresh: Task 8 fix round 1)
			.map((e) => { const r = e.getBoundingClientRect(); return { x0: r.left - sr.left, y0: r.top - sr.top, x1: r.right - sr.left, y1: r.bottom - sr.top }; });
		el._panelsAt = now;
	}
	// (Atlas phase 3 Task 7) the Layers plates' faces count as panels too while they show: the host's plate never covers one
	const panels = S.layers.open && S.lp.mode === "plates" ? [...el._panels, ...(g.plateRects() ?? []).filter(Boolean)] : el._panels;
	const clearOfPanels = (c) => !panels.some((q) => c.x0 < q.x1 && c.x0 + pw > q.x0 && c.y0 < q.y1 && c.y0 + ph > q.y0);
	const inside = (c) => c.x0 >= bounds.x0 && c.x0 + pw <= bounds.x1 && c.y0 >= bounds.y0 && c.y0 + ph <= bounds.y1 && clearOfPanels(c);
	const ok = corners.filter(inside), base = ok[0] ?? corners[0];
	// (final fix wave item 8, final review M9) placed BEFORE the lanes' labels (prio 1.5: after the components, whose labels it sits beside):
	// at prio 5 it came last, found every slot taken in a short band (1280 px with the dock open) and, pinned, lay over the lanes' names
	items.push({ key: "c:hostplate", x0: base.x0, x1: base.x0 + pw, y0: base.y0, y1: base.y0 + ph, prio: 1.5, pin: true, fold: false,
		alts: ok.slice(1).map((c) => ({ dx: c.x0 - base.x0, dy: c.y0 - base.y0 })) });
	return { key: "c:hostplate", el, x0: base.x0, y0: base.y0, w: pw, h: ph, hp, home: corners[0] };
}

// ---- fold groups (Atlas phase 3 Task 2, R9-D label space) -------------------------------------------------------------------------
/** A guest's line 2 in words, with what its label does not draw (labelParts `quiet`): for a fold group's name and its open list. */
const lineOf = (b) => [b?.querySelector(".m")?.textContent, b?.dataset.quiet].filter(Boolean).join(" · ");
/** A fold group's accessible name: how many guests are folded here, and each one's name with its line 2 (every state word and age). */
function foldAria(keys) {
	const ks = String(keys ?? "").split(" ").filter(Boolean);
	const each = ks.map((k) => { const b = S.labels.get(k); return b ? `${b.querySelector(".n")?.textContent ?? ""}: ${lineOf(b)}` : null; }).filter(Boolean);
	return `${plural(ks.length, "more guest")} here (labels folded): ${each.join("; ")}`;
}
/**
 * Show the fold groups this frame's placement made: one "+N" button per group (kept by its host label's key, so focus and the open
 * list survive frames), just under its host label (a group of its own sits at its first guest's place). Buttons whose group is gone
 * are removed. The DOM changes only when a group's members change; positions follow the camera.
 */
function syncFolds(groups, items, placed = [], obstacles = []) {
	const box = $("#s3-folds"); if (!box) return;
	const rect = new Map(items.map((it) => [it.key, it]));
	for (const q of placed) rect.set(q.key, q); // (a label placed in another slot: its final rectangle)
	const taken = [...placed, ...obstacles];
	const clear = (x, y, w, hh) => !taken.some((q) => x < q.x1 && x + w > q.x0 && y < q.y1 && y + hh > q.y0);
	for (const [host, keys] of groups) {
		let gb = S.folds.get(host);
		if (!gb) {
			gb = h("button", { type: "button", class: "s3-fold", "aria-haspopup": "dialog", "aria-expanded": "false", "aria-controls": "s3-fold-list" });
			gb.addEventListener("click", () => toggleFold(host));
			box.append(gb); S.folds.set(host, gb);
		}
		const sig = keys.join(" ");
		if (gb.dataset.keys !== sig) { gb.dataset.keys = sig; gb.textContent = `+${keys.length}`; const a = foldAria(sig); gb.setAttribute("aria-label", a); gb.title = a; if (S.foldOpen === host) fillFoldList(host); }
		// Beside its host label (a shown guest label): at its right end, else under it, else above it, whichever covers no label and no
		// block; a group of its own (its host is one of its folded guests) sits at that guest's place.
		const standalone = keys.includes(host), r = rect.get(standalone ? keys[0] : host);
		if (r) {
			const w = gb.offsetWidth || 24, hh = gb.offsetHeight || 16;
			// (fix round 1: more places beside the host label, so a group never covers another label's name when any place is free)
			const at = standalone ? [[r.x0, r.y0], [r.x0 - w - 3, r.y0], [r.x0, r.y0 - hh - 1]] : [[r.x1 + 3, (r.y0 + r.y1 - hh) / 2], [r.x0, r.y1 + 1], [r.x0, r.y0 - hh - 1], [r.x1 - w, r.y1 + 1], [r.x1 - w, r.y0 - hh - 1], [r.x1 + w + 6, (r.y0 + r.y1 - hh) / 2], [r.x0 - w - 3, (r.y0 + r.y1 - hh) / 2]];
			let [x, y] = at.find(([ax, ay]) => clear(ax, ay, w, hh)) ?? at[0];
			// (R14-2) the button that holds the keyboard never slides under an open panel when a fleet read lays the labels out again (the open
			// group's own list is placed beside its button, so that pair is left alone)
			if (gb === document.activeElement && S.foldOpen !== host && S.seatRoom) {
				const d = seatFocused({ key: host, x0: x, y0: y, x1: x + w, y1: y + hh }, { x0: x, y0: y, x1: x + w, y1: y + hh }, placed, S.seatRoom.hard, panelRects($("#s3-stage")), S.seatRoom.bounds);
				x += d.dx; y += d.dy;
			}
			gb.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
		}
		gb.hidden = false;
	}
	for (const [host, gb] of S.folds) if (!groups.has(host)) {
		// (R14-2) A group that is gone (a fleet read, a camera move) may hold the keyboard, on its button or in its open list: the focus goes to
		// the guest it was on, else to the group's first guest, else to the map, never to the page's body.
		const a = document.activeElement, inList = S.foldOpen === host && Boolean(a?.closest?.("#s3-fold-list")), held = inList || a === gb;
		const heir = held ? S.labels.get((inList && a.dataset.key) || (gb.dataset.keys ?? "").split(" ")[0]) ?? $("#s3-stage") : null;
		if (S.foldOpen === host) closeFold(false);
		gb.remove(); S.folds.delete(host);
		heir?.focus({ preventScroll: true });
	}
}
/** Open (or close) the list of a fold group: each folded guest as a button with its name and line 2; choosing one opens its card. */
function toggleFold(host) { if (S.foldOpen === host) { closeFold(true); return; } S.foldOpen = host; fillFoldList(host); const l = $("#s3-fold-list"); l.hidden = false; S.folds.get(host)?.setAttribute("aria-expanded", "true"); syncCovered(); l.querySelector(".s3-fold-item")?.focus({ preventScroll: true }); } // (R13-1: the first GUEST takes the focus, not the repeated urgent count above it)
function fillFoldList(host) {
	const l = $("#s3-fold-list"), gb = S.folds.get(host);
	if (!l || !gb) return;
	const keys = (gb.dataset.keys ?? "").split(" ").filter(Boolean);
	const sig = keys.map((k) => { const b = S.labels.get(k); return b ? `${b.textContent} ${b.dataset.quiet ?? ""}` : k; }).join("\u0001");
	const refilled = l.dataset.sig !== `${host}|${sig}`;
	if (refilled) {
		const HELD = "button, .s3-unread", fi = [...l.querySelectorAll(HELD)].indexOf(document.activeElement); // (R14-5 fix round 1: the statement too can hold the focus)
		// (R13-1: the repeated urgent count first, above the head; it counts among the buttons on both sides of the refill)
		l.replaceChildren(...(S.pins?.fold ? [S.pins.fold] : []), h("div", { class: "label muted", text: `${plural(keys.length, "guest")} folded here` }),
			...keys.map((k) => { const b = S.labels.get(k); return h("button", { type: "button", class: "s3-fold-item", "data-key": k, onclick: () => { closeFold(false); openCard(k); } },
				h("span", { class: "n", text: b?.querySelector(".n")?.textContent ?? k }), " ", h("span", { class: "m", text: lineOf(b) })); }));
		l.dataset.sig = `${host}|${sig}`;
		if (fi >= 0) l.querySelectorAll(HELD)[fi]?.focus({ preventScroll: true });
	}
	// beside the group's button, clamped inside the stage
	const stage = $("#s3-stage"), m = /translate\((-?\d+)px, (-?\d+)px\)/.exec(gb.style.transform ?? "");
	// (re-review N1: never above the toolbar stack's bottom, S.under, which the toolbar paints over)
	const top = (S.under ?? 0) + 8;
	const x = Math.max(8, Math.min(stage.clientWidth - l.offsetWidth - 8, (m ? Number(m[1]) : 8) + gb.offsetWidth + 6)), y = Math.max(top, Math.min(stage.clientHeight - l.offsetHeight - 8, m ? Number(m[2]) : 8));
	const to = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
	const moved = l.style.transform !== to; if (moved) l.style.transform = to;
	if (moved || refilled) { reseat(); S.gfx?.kick(); } // (R14-2: a focused label under its new place moves out at once)
	syncCovered(); // (R13-1: the fold list placed, what it covers leaves the Tab order)
}
function closeFold(refocus) {
	const host = S.foldOpen; if (!host) return;
	S.foldOpen = null; const l = $("#s3-fold-list"); l.hidden = true; l.replaceChildren(); delete l.dataset.sig;
	syncCovered(); // (R13-1)
	const gb = S.folds.get(host); gb?.setAttribute("aria-expanded", "false");
	if (refocus) gb?.focus({ preventScroll: true });
}

// ---- the unfurled card ------------------------------------------------------------------------------------------------------
const dl = (rows) => h("dl", { class: "s3-dl" }, rows.filter(Boolean).map(([k, v, cls]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { class: cls ?? null, text: v === null || v === undefined || v === "" ? "—" : String(v) }))));
const flowTitle = (f) => `${FLOWS[f.kind].title}${f.vm ? ` · ${f.vm}` : ""}${f.dir ? ` · ${f.dir}` : ""}${typeof f.mib === "number" ? ` · ${f.mib.toFixed(2)} MiB/s${f.kind === "net" ? ` (${RATE_SCOPE})` : ""}` : ""}${f.aged ? ` · sample ${f.age}${reduced() ? "" : ": dimmed and slowed"}` : ""}`; // (aged: Task 21; Task 22: the motion words only while motion is on)
function openCard(key) {
	if (!key) { closeCard(); return; }
	// (Atlas phase 3 Task 7, R9-B) a pending "Compare with…" pick takes a guest chosen on the map (its block, its label, a fold list's
	// entry, a lane card's chip): the comparison, and nothing else (no card, no selection)
	if (S.lp.pick && key.startsWith("vm:")) { const r = S.rowBySid?.get(key.slice(3)); pickCompare(r?.uuid ?? null, r?.name ?? null); return; }
	// (final fix wave item 11, Codex 010-05) and while it is armed, anything else on the map (a lane, the host, a component, a flow) opens
	// no card: a click that missed a guest must not open an unrelated one; the words say how to pick instead
	if (S.lp.pick) { say("That is not a guest: pick a guest to compare with in the Layers list, on the map or in the fleet table. Esc cancels."); return; }
	// Atlas Task 2: picking a VM (its label, a click on its block, a chip in a lane's card) SELECTS it: the Inspector follows in
	// the dock's background and the dock never switches; the card's "open in inspector" is the explicit open. Components,
	// lanes and flows leave the selection alone.
	const picked = key.startsWith("vm:") ? S.rowBySid?.get(key.slice(3)) : null;
	if (picked) selection.set({ uuid: picked.uuid, name: picked.name }, "scene");
	S.card = { key, from: document.activeElement };
	S.gfx?.setSelected(key);
	fillCard(S.card);
	const c = $("#s3-card"); c.hidden = false;
	placeCard();
	syncCovered(); // (R13-1)
	$("#s3-card-title")?.focus({ preventScroll: true });
	S.gfx?.kick();
}
function closeCard() {
	if (!S.card) return;
	const key = S.card.key;
	S.card = null; $("#s3-card").hidden = true; $("#s3-card").replaceChildren(); delete $("#s3-card").dataset.sig;
	syncCovered(); // (R13-1: what the card covered comes back into the Tab order)
	S.gfx?.setSelected(selKey()); // back to the workspace selection (none: nothing in the accent)
	(S.labels.get(key) ?? $("#s3-stage"))?.focus({ preventScroll: true });
}
function fillCard(card) {
	const k = card.key, c = $("#s3-card");
	const head = (kind, title, ...extra) => h("header", { class: "s3-card-head" }, h("span", { class: "label muted", text: kind }),
		h("h3", { class: "s3-card-title", id: "s3-card-title", tabindex: "-1", text: title }), ...extra,
		h("button", { type: "button", class: "btn ghost icon s3-close", "aria-label": "Close the card (Esc)", onclick: closeCard, text: "×" }));
	const acts = (...b) => h("div", { class: "row tight s3-acts" }, b.filter(Boolean));
	const go = (text, fn) => h("button", { type: "button", class: "btn ghost", onclick: fn, text });
	const r = k.startsWith("vm:") ? S.rowBySid?.get(k.slice(3)) ?? null : null; // keys: vm:<uuid>, c:<component>, net:<uuid>, flow:…
	let kids;
	if (r) kids = vmCard(r, head, acts, go);
	else if (k.startsWith("vm:")) { kids = [head("vm", "no longer present"), h("p", { class: "s3-p", text: "This VM is not in the list any more (destroyed or renamed)." })]; S.gfx?.setSelected(null); }
	else if (k.startsWith("net:")) kids = laneCard(k, head);
	else if (k.startsWith("flow:")) { const f = S.flows.get(k); kids = f ? [head("flow", flowTitle(f)), h("p", { class: "s3-p", text: `${FLOWS[f.kind].what}.` }), dl(flowRows(f))]
		: k === "flow:inventory" && collectionUnknown() ? [head("flow", "inventory collection: unknown"), h("p", { class: "s3-p", text: `${collectionUnknown()}.` })] // (no answer: not "it has ended")
		: [head("flow", "no longer running")]; }
	else kids = compCard(k, head, acts, go);
	// Refill in place: nothing at all when the content is unchanged (most refreshes); otherwise keep the scroll position
	// and the focused control (by its index), so a refresh never jumps the card or steals the owner's place.
	const fresh = kids.filter(Boolean), sig = `${k}|${fresh.map((n) => n.textContent).join("\u0001")}`;
	if (c.dataset.sig === sig && c.childElementCount) return;
	c.dataset.sig = sig;
	const HELD = "button, h3, .s3-unread", fi = [...c.querySelectorAll(HELD)].indexOf(document.activeElement), top = c.scrollTop; // (R14-5 fix round 1: the statement too can hold the focus)
	c.replaceChildren(...(S.pins?.card ? [S.pins.card] : []), ...fresh); // (R13-1: the repeated urgent count first, above the head; R14-1: pinned)
	c.scrollTop = top;
	if (fi >= 0) [...c.querySelectorAll(HELD)][fi]?.focus({ preventScroll: true });
}
function flowRows(f) {
	const rows = [["state", f.active ? "running now" : "idle: nothing measured, so nothing moves"]];
	if (f.kind === "control") {
		const lv = lockView();
		if (lv.state === "unknown") rows[0] = ["state", `${lv.last ? "unknown: the ops lock could not be read" : "unknown: the ops lock has not been read"}, so nothing moves`];
		rows.push(["ops lock", lockRow(lv)], ["plans waiting", plansWords(plansView())]);
	}
	if (f.kind === "backup") rows.push(["from", "the backups read: a run with a running status and no duration yet"], ["note", "one flow for the whole job: the data does not say which guests it copies"]);
	if (f.kind === "patch") rows.push(["from", S.data.patch?.patch_run_in_progress ? "patch-status: a run in progress" : "the ops lock: held for the patch run"], ["note", "one flow for the whole job: the data does not say which guest it is on"]);
	if (f.kind === "net") rows.push(["measures", "vm-stats: all of this guest's network interfaces (other guests, the jump host, anywhere), not only traffic to the outside"]);
	if (f.kind === "inventory") rows.push(["from", "the inventory read: a collection (or a one-guest refresh) is running"], ["note", "one flow for the whole job: the data does not say which guests it is reading"], ["next run", fmtDate(fleet.inventory?.next_run)]);
	if (typeof f.mib === "number") rows.push(["rate", `${f.mib.toFixed(2)} MiB/s (${f.kind === "net" ? `${RATE_SCOPE}; ` : ""}vm-stats, last minute${f.age ? `; sample ${f.age}` : ""})`]);
	if (f.aged) rows.push(["age", reduced() ? `sample ${f.age} (older than 3 min; motion is off, so nothing moves)` : `sample ${f.age}: drawn dimmed and slowed (older than 3 min; it stops at the round's limit or on "no sample")`]); // (Task 21; Task 22: motion words only while motion is on)
	return rows;
}
function vmCard(r, head, acts, go) {
	const p = S.layout?.vms.find((v) => v.key === sceneId(r)), st = S.stats.get(sceneId(r)), e = r.eff;
	const role = p?.gateway ? "sandbox gateway" : S.layout?.xo.vm === sceneId(r) ? "xen orchestra" : r.sandbox ? "sandbox" : "vm";
	const iss = vmIssues(r);
	// (015-01) `lack`: no current answer about this guest, so a figure it has not got is not "no" or "none"
	const none = r.unread ?? null, lack = lackWords(r), gone = unchecked(r)?.short ?? null, watched = !r.watched.length && gone ? gone : r.watched.length ? [`${r.watched.length - r.watchedDown.length - r.watchedUnread.length}/${r.watched.length} active`, r.watchedDown.length ? `down: ${r.watchedDown.map((u) => u.unit).join(", ")}` : "", r.watchedUnread.length ? `not read: ${r.watchedUnread.map((u) => u.unit).join(", ")}` : ""].filter(Boolean).join(" · ") : "none listed";
	const memPct = e?.memory?.total_mib ? Math.round(100 * (1 - e.memory.available_mib / e.memory.total_mib)) : null;
	// Task 17 (Task 16 review minor 1): a guest whose name another guest shares is never asked for vm-stats (asked by name; the
	// broker answers 409); its card says why instead of "no stats yet", in the inspector's words.
	const shared = resolveName(r.name);
	const noStats = shared.count > 1 ? `${shared.why}: vm-stats is read by name, so no figures are asked for` : "no stats yet";
	const fmt = (x) => (x === null ? "no sample" : x.toFixed(2));
	// A sandbox's traffic row (Task 17): what vm-stats measures, said plainly (all its interfaces, not egress through the gateway).
	const traffic = !r.sandbox ? null : st?.none ? ["traffic", `${noSampleWords(st)}: nothing is drawn moving`] : st ? ["traffic", `send ${fmt(st.tx)} · receive ${fmt(st.rx)} MiB/s (vm-stats: ${RATE_SCOPE}, not only through the gateway)`] : ["traffic", `${noStats}: nothing is drawn moving`];
	return [
		head(role, r.name, h("span", { class: `pstate ${String(r.power).toLowerCase()}`, text: r.power.toLowerCase() })),
		iss.length ? h("div", { class: "s3-issues" }, iss.map((w) => h("span", { class: "tag warn", text: w }))) : h("div", { class: "hint", title: r.inv?.skipped_why ?? r.inv?.detail ?? null, text: none ? `inventory ${none}: faults unknown` : lack ?? "no open issues" }),
		iss.length && unreadParts(r).length ? h("div", { class: "hint", title: r.inv.detail ?? null, text: lack }) : null,
		dl([["os", r.os], ["address", r.ip], ["networks", r.networks.map((n) => n.network).join(", ")], ["policy", policyGuess(r) ? none : r.policy],
			["updates", r.pending === null ? gone : `${r.pending} pending${r.security ? ` · ${r.security} security` : ""}`, r.security ? "bad" : null],
			["reboot", r.rebootNeeded ? "needed" : gone ?? (unreadParts(r).includes("reboot") ? "not read" : "no"), r.rebootNeeded ? "warn" : null], ["kernel", r.kernelBehind ? "behind the installed one" : e?.os?.kernel_running ?? null],
			["watched units", watched, r.watchedDown.length ? "bad" : null], ["uptime", r.running ? fmtDur(r.upS) : "—"],
			// (Task 22: the memory row is the inventory's figure: it says so, with the collection's age, never as if current)
			["load", e?.load ? e.load.join(" · ") : null], ["memory", memPct === null ? null : `${memPct} % used of ${gib(r.memGib)} · memory from the inventory, ${ago(e?.collected_at ?? r.inv?.collected_at)}`],
			// (A2: each figure "no sample" when the answer did not carry it, never 0; the sample's age always, in words past 3 min)
			// (Task 21: an answer with no CPU, send or receive figure is "no sample HH:MM": the earlier figures are cleared; an aged
			// sample says its motion is dimmed)
			st?.none ? ["cpu (1 min)", `${noSampleWords(st)}: the last vm-stats answer carried no cpu, send or receive figure (the earlier figures are cleared), so nothing moves`]
				: st ? ["cpu (1 min)", `${st.cpu === null ? "no sample" : `${st.cpu.toFixed(1)} %`} over ${r.vcpus} vCPU · net ↑${fmt(st.tx)} ↓${fmt(st.rx)} MiB/s (send / receive, ${RATE_SCOPE}) · sample ${ageWords(st) || `${Math.max(0, Math.round((Date.now() - st.at) / 1000))} s old`}${ageWords(st) ? (!freshStats(r) ? ": too old, nothing moves" : motionDrawn(r) ? ": motion dimmed and slowed" : "") : ""}`, ageWords(st) ? "warn" : null] : ["cpu", r.vcpus ? `${r.vcpus} vCPU (${noStats})` : noStats],
			traffic,
			["monthly patch", r.monthly?.result ? `${r.monthly.result}${r.monthly.detail ? ` · ${r.monthly.detail}` : ""}` : null],
			["inventory", r.inv ? `${r.inv.status} · ${ago(e?.collected_at ?? r.inv.collected_at)}` : none ?? "not collected"]]),
		acts(go("open in inspector", () => { const n = { uuid: r.uuid, name: r.name }; closeCard(); hooks.openInspector(n); }), go("ask the agent", () => hooks.askAbout([{ uuid: r.uuid, name: r.name }])) /* (Task 20: the chip is keyed by uuid) */,
			// (Atlas phase 3 Task 5) Show connections: a toggle (aria-pressed), the same as key O on the selected guest; Esc on the map ends it
			h("button", { type: "button", class: "btn ghost", id: "s3-conn-btn", "data-id": sceneId(r), "aria-pressed": String(S.conn === sceneId(r)), title: "Keep this guest's networks and the guests on them, dim the rest (O; Esc ends it)", onclick: () => toggleConnections(sceneId(r)), text: "show connections" }),
			// (Atlas phase 3 Task 7) Layers on this guest (the card's open selected it): the same as the toolbar's button and key Y
			r.uuid ? h("button", { type: "button", class: "btn ghost", id: "s3-card-layers", "aria-pressed": String(S.layers.open && S.layers.pair?.a === r.uuid), title: "This guest's CPU, memory, network and disk over the last hour on four plates above the host (Y)",
				onclick: () => { closeCard(); if (!(S.layers.open && S.layers.pair?.a === r.uuid)) { if (S.layers.open) closeLayers(false); openLayersOnSelection(); } else closeLayers(true); }, text: "layers" }) : null),
	];
}
function laneCard(k, head) {
	const l = S.layout?.lanes.find((x) => x.key === k);
	if (!l) return [head("network", "no longer present")];
	const members = fleet.rows.filter((r) => r.networks.some((n) => `net:${n.network_uuid}` === k) || (k === "net:none" && !r.networks.length));
	const multi = members.filter((r) => r.networks.length > 1);
	const gws = S.layout.gateways;
	return [head(`network · ${l.kind}`, l.name),
		dl([["bridge", l.bridge], ["physical", l.pifs.map((p) => `${p.device}${p.ip ? ` ${p.ip}` : ""}`).join(", ") || "none"], ["vms", `${members.length} · ${members.filter((r) => r.running).length} running`],
			["multi-homed", multi.length ? multi.map((r) => r.name).join(", ") : "none"]]),
		// (Atlas phase 3 Task 10) Pull forward: a toggle, the same as key U on this lane's label; Esc on the map (or × in the focus row) puts it back
		h("div", { class: "row tight s3-acts" }, h("button", { type: "button", class: "btn ghost", id: "s3-pull-btn", "data-key": k, "aria-pressed": String(S.lane === k),
			title: "Raise this network's tray and the guests on it, and dim the guests with no NIC on it (U on its label; Esc puts it back)", onclick: () => toggleLane(k) }, S.lane === k ? "put back" : "pull forward")),
		l.sandbox ? h("p", { class: "s3-p", text: gws.length ? `Fenced sandbox network. The sandbox gateway is ${S.layout.gatewayNames.join(", ")} (the guest with the gateway's address, from the agent's site settings).` : "Fenced sandbox network: no guest has the sandbox gateway's address at the moment." } ) : null,
		h("div", { class: "s3-chips" }, members.slice(0, 40).map((r) => h("button", { type: "button", class: `vm-chip${r.running ? "" : " off"}`, onclick: () => openCard(`vm:${sceneId(r)}`), text: r.name })))];
}
function compCard(k, head, acts, go) {
	const d = S.data, cs = compState();
	if (k === "c:host") {
		const host = d.host, sr = srOf(), checks = d.health?.checks ?? [];
		const fails = checks.filter((c) => c.result === "FAIL");
		return [head("host", host?.name ?? "host", h("span", { class: `status ${cs.health === "ok" ? "ok" : cs.health === "fail" ? "fail" : "info"}`, text: cs.health })),
			dl([["product", host?.product], ["uptime", host?.up_since ? fmtDur(ageS(host.up_since)) : null], ["cpu", host?.cpu ? `${host.cpu.threads} threads${host.cpu.model ? ` · ${host.cpu.model}` : ""}` : null],
				["memory", host?.memory_gib ? `${host.memory_gib.used} / ${host.memory_gib.total} GiB` : null], ["disk", sr ? `${sr.physical_used_gib} / ${sr.size_gib} GiB physically used` : null],
				["health", checks.length ? `${checks.filter((c) => c.result === "PASS").length}/${checks.filter((c) => c.result !== "INFO").length} pass · ${fmtDate(d.health?.checked_at)}` : "not read"],
				["vms", `${fleet.rows.filter((r) => r.running).length} running of ${fleet.rows.length}`], ["patch run", patchRunning() ? "in progress" : d.patch?.next_run_day ? `next ${fmtDate(d.patch.next_run_day).slice(0, 10)}` : null],
				// (Atlas phase 3 Task 3: the schematic's words, the same as the plate's: the cage, the zones, the fans)
				...(() => { const ps = plateParts(hostNow()), by = (row) => ps.filter((x) => x.row === row).map((x) => x.text).join(", "); return [["disks", by("disks")], ["zones", by("zones")], ["fans", by("fans")]]; })()]),
			host?.memory_gib ? bar((host.memory_gib.used / host.memory_gib.total) * 100) : null,
			fails.length ? h("div", { class: "callout error" }, h("span", { class: "label", text: "failing checks" }), h("div", { text: fails.map((c) => `${c.check}: ${c.detail}`).join("; ") })) : null,
			acts(go("host tab", () => hooks.showTab("host")))];
	}
	if (k === "c:sr") { const sr = srOf(); return [head("storage", sr?.name ?? "storage"), dl([["type", sr?.type], ["size", sr ? gib(sr.size_gib) : null], ["allocated", sr ? gib(sr.allocated_gib) : null], ["physically used", sr ? `${sr.physical_used_pct} % · ${gib(sr.physical_used_gib)}` : null]]), sr ? bar(sr.physical_used_pct) : null]; }
	if (k === "c:backups") {
		const b = d.backups;
		return [head("backups", cs.backup === "running" ? "running now" : "backups"),
			dl([...(b?.jobs ?? []).map((j) => [j.kind, `${j.name}${j.mode ? ` · ${j.mode}` : ""}`]), ...(b?.recent_runs ?? []).slice(0, 4).map((r) => [fmtDate(r.started), `${r.job} · ${r.status}${r.minutes ? ` · ${r.minutes} min` : ""}`, r.status === "success" ? null : /fail/i.test(r.status) ? "bad" : null])]),
			acts(go("backups tab", () => hooks.showTab("backups")))];
	}
	// (Task 19, Codex 004-01: the agent box's light is the OPS LOCK, not the agent's own work, and the card says so.)
	if (k === "c:agent") return [head("this mac", "agent container"), h("p", { class: "s3-p", text: "Conversations, standing duties (guard, autopilot, inventory, log sweep) and this console. It asks the broker for everything; it holds no credentials." }), dl([["model", d.status?.model], ["ops lock", lockRow(lockView())], ["light", "on while the ops lock is held (not the agent's own work: the header's agent chip says that)"]])];
	if (k === "c:broker") return [head("this mac", "broker"), h("p", { class: "s3-p", text: "Holds the credentials, runs plans only after your Touch ID, and runs the guard, autopilot and inventory collection." }),
		dl([["ops lock", lockRow(lockView())], ["plans waiting", plansWords(plansView())], ["inventory", fleet.inventory ? `${fleet.inventory.running ? "collecting now" : `collected ${ago(fleet.inventory.generated_at)}`}` : "not read"]])];
	if (k === "c:llm") return [head("this mac", "local model"), dl([["model", d.status?.model], ["where", d.status?.llm]])];
	if (k === "c:xo") return [head("component", "xen orchestra"), h("p", { class: "s3-p", text: "Not identified among the VMs: no single guest has the Xen Orchestra address from the agent's site settings. Drawn here as its own component on the path from the broker to the host." })];
	if (k === "c:mac") return [head("this mac", "the management Mac"), h("p", { class: "s3-p", text: "The agent container, the broker and the local model run here, outside the host." })];
	return [head("component", k)];
}
function placeCard() {
	const c = $("#s3-card"), stage = $("#s3-stage");
	if (!S.card || c.hidden) return;
	const p = S.gfx?.project(S.card.key);
	const W = stage.clientWidth, H = stage.clientHeight, cw = c.offsetWidth, ch = c.offsetHeight;
	// Beside the component, on whichever side has room; clamped inside the stage.
	let x = p ? p.x + 18 : W - cw - 12, y = p ? p.y - 24 : 12;
	if (x + cw > W - 8) x = p ? p.x - cw - 18 : W - cw - 12;
	// (re-review N1) the top bound is the toolbar stack's bottom (S.under: the bar, the freshness strip and the focus row), which is drawn
	// over the card: its head, title and × stay clear of it. The card's max-height (scene3d.css) leaves it room below that line.
	x = Math.max(8, Math.min(W - cw - 8, x)); y = Math.max((S.under ?? 0) + 8, Math.min(H - ch - 8, y));
	c.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

// ---- Atlas phase 3 Task 4 (design §14 P3-3): presets, the list, the map region's keys ------------------------------------------------
/** The presets' duration (--motion-3) and words. Reduced motion applies a preset in one frame (gfx.setPreset with 0 ms). */
const PRESET_MS = 620;
const PRESET_WORDS = { front: "Front", angle: "Angle", top: "Top" };
const PRESET_TITLES = {
	front: "Front: look along the networks from low in front (P cycles Front, Angle, Top)",
	angle: "Angle: the framed default view (also 0; P cycles Front, Angle, Top)",
	top: "Top: the plan view from above (P cycles Front, Angle, Top)",
};
/** The owner's preset choice (a button, key P, the mock's instant path): the camera eases there over `ms` (0 under reduced motion). */
function applyPreset(name, ms) {
	if (!S.gfx || !PRESETS.includes(name)) return false;
	S.gfx.setPreset(name, reduced() ? 0 : ms);
	syncPresetButtons();
	return true;
}
/** The preset buttons' pressed state follows the preset in force (none once the owner orbits, pans or zooms away). Cheap: called
 *  every frame, it touches the DOM only when the preset changes. */
function syncPresetButtons() {
	const cur = S.gfx?.presetNow?.() ?? null;
	if (cur === S.presetShown) return;
	S.presetShown = cur;
	for (const b of document.querySelectorAll("#tab-3d [data-preset]")) b.setAttribute("aria-pressed", b.dataset.preset === cur ? "true" : "false");
}
/** Open or close the list (`on` absent: toggle). Closing with `refocus` (Esc, its × button) gives the focus back to the toolbar's button. */
function toggleList(on, refocus = false) {
	const l = $("#s3-list"); if (!l) return;
	const open = on ?? l.hidden;
	// (final fix wave item 12, Task 4 review M3) a list closed while it holds the keyboard's place (T on one of its rows) hands the place on:
	// hiding a focused row drops the focus to the page's body
	const held = !open && Boolean(document.activeElement?.closest?.("#s3-list"));
	l.hidden = !open;
	$("#s3-list-btn")?.setAttribute("aria-expanded", String(open));
	syncCovered(); // (R13-1: what the list covers leaves the Tab order, and comes back when it closes)
	S.gfx?.kick(); // (R14-2: T leaves the focus on a label, which must come out from under the list)
	if (open) fillList(true);
	else if (refocus || held) {
		// the list control, or the map itself while that control sits in the closed overflow menu (item 8)
		const b = $("#s3-list-btn");
		(b && b.getClientRects().length ? b : $("#s3-stage"))?.focus({ preventScroll: true });
	}
}
/** The list's entries: one per guest of the fleet model (keyed by its scene id, the uuid), with the tooltip's words. No request: the
 *  rows, the composed block states of the last draw and the cached samples only. Sorted by name, then by uuid (two guests may share a
 *  name; each keeps its own row). */
function listEntries() {
	const now = Date.now();
	return fleet.rows.map((r) => {
		const sid = sceneId(r), smp = S.stats.get(sid) ?? null;
		const st = S.looks.get(sid) ?? blockState(r, smp, now, S.metric, statsOpts(sid));
		return { ...listEntry(r, st, smp, now, S.metric), sid };
	}).sort((a, b) => a.name.localeCompare(b.name) || String(a.uuid).localeCompare(String(b.uuid)));
}
/**
 * Fill the list (when it is open): each guest's row is made once and kept by scene id, its cells' text updated in place (the ages tick
 * with the 1 s clock: paintAges calls this), so the filter, the focused row and the scroll position survive every refresh. The filter
 * hides rows (listFilter); the count says how many match. `reorder` re-appends the rows in order (only when it changed).
 */
function fillList(reorder = false) {
	const l = $("#s3-list"); if (!l || l.hidden) return;
	const tb = $("#s3-list-body"), q = $("#s3-list-q").value, all = listEntries(), keep = new Set(listFilter(all, q).map((e) => e.sid));
	S.listRows ??= new Map();
	const sel = selection.get();
	for (const e of all) {
		let tr = S.listRows.get(e.sid);
		if (!tr) {
			tr = h("tr", { tabindex: "-1", "data-sid": e.sid }, ...[0, 1, 2, 3].map(() => h("td", {})));
			tr.addEventListener("click", () => selectRow(tr));
			S.listRows.set(e.sid, tr);
		}
		tr.dataset.uuid = e.uuid ?? "";
		tr._entry = e;
		// (fix round 1, M4) a row with no uuid whose name another guest shares cannot be chosen: say so, never select by that name
		const pick = rowSelection(e, all);
		tr.title = pick ? "" : `cannot select: ${all.filter((x) => x.name === e.name).length} guests named ${e.name} and this one has no uuid`;
		const texts = [e.name, e.power, e.reading, e.issue];
		texts.forEach((t, i) => { if (tr.cells[i].textContent !== t) tr.cells[i].textContent = t; });
		tr.cells[1].className = `pw ${e.power}`; tr.cells[3].className = `is ${e.level ? `lvl-${e.level}` : "none"}`;
		tr.hidden = !keep.has(e.sid);
		tr.setAttribute("aria-selected", listSelected(sel, e, all) ? "true" : "false"); // (fix round 1, M4: by uuid; a bare name only when unique)
	}
	const live = new Set(all.map((e) => e.sid));
	for (const [sid, tr] of S.listRows) if (!live.has(sid)) { tr.remove(); S.listRows.delete(sid); }
	const order = all.map((e) => e.sid).join("|");
	if (reorder || order !== S.listOrder) { const f = document.activeElement; all.forEach((e) => tb.append(S.listRows.get(e.sid))); if (f && tb.contains(f)) f.focus({ preventScroll: true }); S.listOrder = order; }
	// A roving tab stop: the selected row if shown, else the first shown row.
	const shown = all.filter((e) => keep.has(e.sid)).map((e) => S.listRows.get(e.sid));
	const stop = shown.find((tr) => tr.getAttribute("aria-selected") === "true") ?? shown[0];
	for (const tr of S.listRows.values()) tr.tabIndex = tr === stop ? 0 : -1;
	const n = all.length, m = shown.length;
	const cnt = q.trim() ? `${m} of ${plural(n, "guest")}` : plural(n, "guest");
	if ($("#s3-list-count").textContent !== cnt) $("#s3-list-count").textContent = cnt;
	// (R14-5 fix round 1) unread, a search for a fault finds nothing because none is known: that is not "no guest matches"
	const un = inventoryUnread(), none = un ? `no guest matches by name, power or reading; the inventory ${un.words === "not read" ? "was" : "is"} ${un.words}, so faults could not be searched` : "no guest matches the filter";
	const em = $("#s3-list-empty"); if (em.textContent !== none) em.textContent = none;
	em.hidden = m > 0;
	syncUrgentReps(); // (re-review N1: the urgent count in the head)
}
/** A list row chosen (click, Enter or Space): select that guest by its uuid (the workspace selection: the map's ring, the Inspector in
 *  the dock's background), never by its name when it has a uuid. */
function selectRow(tr) {
	if (S.lp.pick) { pickCompare(tr._entry?.uuid ?? null, tr._entry?.name ?? null); return; } // (Atlas phase 3 Task 7: the pick's, not the selection's)
	// (fix round 1, M4) by the row's uuid; a row with no uuid only when its name is unique (rowSelection), else nothing at all
	const pick = tr._entry ? rowSelection(tr._entry, listEntries()) : null;
	if (!pick) return;
	selection.set(pick, "list");
	fillList();
}
/** Keys inside the list: arrows walk the shown rows, Enter or Space selects (Esc: ESC_CHAIN closes the list, focus back on its button). */
function listKey(ev) {
	if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
	const stop = () => { ev.preventDefault(); ev.stopPropagation(); };
	// (Esc is not handled here: it bubbles to mapKey's one ordered chain, ESC_CHAIN)
	const tr = ev.target.closest?.("tr[data-sid]");
	const rows = [...($("#s3-list-body")?.rows ?? [])].filter((r) => !r.hidden);
	if (ev.target.id === "s3-list-q" && ev.key === "ArrowDown" && rows.length) { stop(); rows[0].focus(); return; }
	if (!tr) return;
	if (ev.key === "Enter" || ev.key === " ") { stop(); selectRow(tr); return; }
	const i = rows.indexOf(tr), to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1 }[ev.key];
	if (to === undefined) return;
	stop();
	if (to < 0) { $("#s3-list-q")?.focus(); return; }
	rows[Math.min(rows.length - 1, to)]?.focus();
}
/** The map region's own keys (ruling P3-K: never in the shell's KEYMAP): P cycles the presets Front -> Angle -> Top, T toggles the list.
 *  Anywhere inside the Environment's scene band (the stage, its labels and the toolbar), except while typing in a field and inside the
 *  card or a fold list, whose keys are their own. */
/**
 * Esc on the map region: ONE ordered chain (the lead's ruling for Atlas phase 3 Task 4), the innermost open thing first; one Esc closes
 * one step, and only when no step is open does Esc go on to the shell (which clears the selection). Esc never moves the camera: the
 * design's "Esc resets" means undoing a focus mode, never the view (key 0 resets the view, through the Angle preset).
 * Later tasks add their steps HERE, in order, after the list and before nothing else, never in a second keydown handler:
 *   { what: "connections", open: () => …Show connections is on…, close: () => …turn it off… },
 *   { what: "lane", open: () => …a lane is pulled…, close: () => …put it back… },
 * Each step: `open()` says whether it is open now; `close()` closes it and puts the focus somewhere sensible.
 */
const ESC_CHAIN = [
	{ what: "compare pick", open: () => S.lp.pick, close: () => endPick(true) },                // a pending "Compare with…" pick (Task 7)
	{ what: "fold list", open: () => Boolean(S.foldOpen), close: () => closeFold(true) },        // the "+N" group's list (Task 2)
	{ what: "card", open: () => Boolean(S.card), close: () => closeCard() },                    // a component's or a guest's card
	{ what: "list", open: () => $("#s3-list")?.hidden === false, close: () => toggleList(false, true) }, // the text equivalent (Task 4)
	{ what: "connections", open: () => Boolean(S.conn), close: () => setConnections(null) },              // Show connections (Task 5)
	{ what: "lane", open: () => Boolean(S.lane), close: () => setLane(null) },                           // a pulled lane (Task 10)
	{ what: "layers", open: () => S.layers.open, close: () => closeLayers(true) },                       // Layers (Task 7)
	// (the fleet table's filter is NOT a step: it is the table's own state, cleared there)
];
/** Run the chain for one Esc: true when a step was open and is now closed (the key is then the map's alone). */
function escChain(ev) {
	const step = ESC_CHAIN.find((s) => s.open());
	if (!step) return false;
	ev.preventDefault(); ev.stopPropagation();
	step.close();
	return true;
}
function mapKey(ev) {
	if (ev.metaKey || ev.ctrlKey || ev.altKey || typeof ev.key !== "string") return;
	// Esc first, from anywhere in the region (the card, a fold list, the list's search field included): the one ordered chain
	if (ev.key === "Escape") { escChain(ev); return; }
	if (ev.target.closest?.("input, textarea, select, [contenteditable], #s3-card, #s3-fold-list, #env-urgent-wrap")) return; // (Task 5: the urgent chip and its list too)
	const k = ev.key.toLowerCase();
	if (k === "p") { ev.preventDefault(); ev.stopPropagation(); applyPreset(nextPreset(S.gfx?.presetNow?.() ?? null), PRESET_MS); }
	else if (k === "t") { ev.preventDefault(); ev.stopPropagation(); toggleList(); }
	else if (k === "o") { // (Atlas phase 3 Task 5) Show connections on the SELECTED guest; with none selected, say so
		ev.preventDefault(); ev.stopPropagation();
		const sk = selKey();
		if (sk) toggleConnections(sk.slice(3));
		else { const live = $("#s3-live"); if (live) live.textContent = "Select a guest first: O shows its connections."; }
	}
	else if (k === "y") { ev.preventDefault(); ev.stopPropagation(); toggleLayers(); } // (Atlas phase 3 Task 7: Layers on the selected guest)
	else if (k === "u") { // (Atlas phase 3 Task 10) pull forward the lane whose label has the focus, else the selected guest's own lane; again: back
		ev.preventDefault(); ev.stopPropagation();
		const sk = selKey(), target = S.focusKey?.startsWith("net:") ? S.focusKey : sk ? S.layout?.vms.find((p) => `vm:${p.key}` === sk)?.lane ?? null : null;
		if (target) toggleLane(target);
		else if (S.lane) setLane(null);
		else { const live = $("#s3-live"); if (live) live.textContent = "Focus a network's label or select a guest first: U pulls its lane forward."; }
	}
}

// ---- keys ---------------------------------------------------------------------------------------------------------------------
function stageKey(ev) {
	if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
	// (Esc for the fold list and the card: mapKey's one ordered chain, ESC_CHAIN, since Atlas phase 3 Task 4)
	if (ev.target.closest("#s3-card") || ev.target.closest("#s3-fold-list")) return; // keys inside the card (or a fold list) stay with its buttons
	// (final fix wave item 11) and keys typed in a text field inside the stage (the compare picker's search) are the field's: an arrow, "+"
	// or "-" there never orbits, pans or zooms the camera
	if (ev.target.closest("input, textarea, select, [contenteditable]")) return;
	const g = S.gfx; if (!g) return;
	const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
	if (step) { ev.preventDefault(); ev.stopPropagation(); if (ev.shiftKey) g.pan(-step[0] * 60, -step[1] * 60); else g.orbit(step[0] * 0.12, step[1] * 0.08); return; }
	if (ev.key === "+" || ev.key === "=") { ev.preventDefault(); g.zoom(0.85); return; }
	if (ev.key === "-" || ev.key === "_") { ev.preventDefault(); g.zoom(1 / 0.85); return; }
	if (ev.key === "0") { ev.preventDefault(); g.resetView(); }
}

// ---- entry point --------------------------------------------------------------------------------------------------------------
/** Start the 3D engine once (lazy three.js), then draw. Resolves when the scene is up or a reason is shown. */
async function boot() {
	const msg = $("#s3-msg");
	try {
		S.THREE = await loadThree();
		S.gfx = createScene(S.THREE, $("#s3-stage"), {
			onFrame, reducedMotion: reduced, onFrameTimed: qualityTimed, // (Task 8: the quality step-down)
			// (final fix wave item 11: while a compare pick is armed, a plate's face is not a guest: openCard says so, and focuses nothing)
			onPick: (k) => (k?.startsWith("layers:") && !S.lp.pick ? focusPlate(k.slice(7)) : k ? openCard(k) : closeCard()), // (Task 7: a plate's face focuses its reading)
			onHover: (k, at) => { S.hoverKey = k; S.hoverAt = at ? { x: at.x - $("#s3-stage").getBoundingClientRect().left, y: at.y - $("#s3-stage").getBoundingClientRect().top } : null; $("#s3-stage").classList.toggle("pointing", Boolean(k)); },
		});
		S.gfx.setPalette(readPalette());
		applyQuality(); // (Atlas phase 3 Task 8: the level in force; the environment light's add-ons load from here, once drawn)
		try { $("#s3-stage").dataset.renderer = String(S.gfx.renderer()); } catch {}
		msg.hidden = true;
		return true;
	} catch (e) {
		// Say WHICH step failed: loading the engine (network, blocked import, server not serving /vendor/) or starting
		// WebGL. Nothing is cached: "try again" (or the next opening of the tab) starts from scratch.
		S.loading = null; S.THREE = S.THREE ?? null;
		// (Atlas phase 3 Task 4, design §14 P3-3: "WebGL failure keeps the table, with a callout naming the failure") The callout reads
		// "map unavailable: <reason> · the table below has every guest". So that "below" is true, a scene band at full height gives the
		// fleet table its place back. The list (T) still works: it needs no WebGL.
		const why = String(e?.message ?? e).replace(/\s+/g, " ").replace(/[.\s]+$/, "").slice(0, 160);
		const step = S.THREE ? `WebGL could not start (${why})` : `the 3D engine (three.js, from /vendor/) could not be loaded (${why})`;
		if (document.body.dataset.band === "full") hooks.setSceneBand?.("shown");
		msg.hidden = false;
		msg.className = "callout note s3-msg";
		msg.setAttribute("role", "status");
		msg.replaceChildren(h("div", { class: "s3-msg-text", text: `map unavailable: ${step} · the table below has every guest` }),
			h("div", { class: "row tight" }, h("button", { type: "button", class: "btn ghost", onclick: () => { msg.replaceChildren(h("span", { class: "hint", text: "loading the 3D view…" })); renderScene3d(); }, text: "try again" })));
		return false;
	}
}
/** Gather (`mode`, see gather) and redraw when something changed. `initial` frames the view (the first successful draw). */
async function refresh(initial = false, mode = initial ? "first" : "due") {
	await gather(mode);
	// Redraw only when something was actually re-read (a quiet tick costs no frame at all: true idle).
	// (The shared copies enter by content, not by read time: a re-read that brings the same answer costs no frame.)
	// (Task 19: the lock and the plans from authority.js, by state and the last good answer's time while unknown, so a failed read
	// redraws the scene: a content-only signature would not change.)
	const lv = lockView(), pv = plansView();
	const d = S.data, shared = [d.host, d.srs, d.health, [lv.state, lv.rawHolder, lv.patchRun, lv.state === "unknown" ? lv.last?.at ?? null : null], d.watch?.status?.guard, [pv.state, pv.count, pv.state === "unknown" ? pv.last?.at ?? null : null]];
	const sig = JSON.stringify([fleet.loadedAt, fleet.vmsError, fetchedAt, shared, [...S.stats.values()].map((x) => x.at)]);
	if (!initial && sig === S.dataSig) return;
	S.dataSig = sig;
	draw(initial);
}
/** The scene's render function (shell.js's Environment view, while the band is not collapsed): mounts on first use, then
 *  refreshes. Never throws. */
export async function renderScene3d() {
	try {
		if (!S.mounted) mount();
		if (!S.gfx) { S.loading ??= boot(); if (!(await S.loading)) return; } // a failed boot clears S.loading: the next call retries
		syncRunning(); // before the data: a failing first load must not leave the poll unarmed
		// The first SUCCESSFUL draw frames the view (if the first load fails, the next one that works does it).
		await refresh(!S.drawn);
		S.drawn = Boolean(fleet.loadedAt); // framed only once there was a VM list to frame
	} catch (e) {
		const msg = $("#s3-msg");
		if (msg) { msg.hidden = false; msg.className = "callout error s3-msg"; msg.replaceChildren(h("span", { class: "label", text: "error" }), h("div", { text: `Could not refresh the 3D view: ${e?.message ?? e}` })); setTimeout(() => { if (S.gfx) msg.hidden = true; }, 8000); }
	}
}
