// mock-shim.js: DEV ONLY. Installs a fixture transport into core.js's api() seam so the real console modules run with
// no network access, inside the single-file mock-up that build-mockup.mjs writes. Never loaded by the served console.
//
// What it fakes: every GET the console makes (/api/conversations, /api/status, /api/view/<verb>, /api/watch,
// /api/approvals), the conversation stream (mock-api.js's EventSource look-alike: the newest 200 entries after ?after=,
// a gap event, then relayed entries and live events; new messages get a canned reply), POST /api/inventory/refresh (started, then 409 while "running", then 429 for 2 min, as
// the contract says), the emergency stop/release POSTs and the console's deny. (No Touch ID stand-in any more: since roadmap
// 3.2 stage 2 the console approves nothing, so nothing in it calls WebAuthn.)
//
// Scripted views for screenshots: a URL hash such as #theme=light&motion=off&density=default&tab=network&vm=db-01&itab=patch&focus=1
// &dock=inspector&split=1&dw=520&issue=security&group=network&sel=web-01,web-02&report=<id> sets the console's stored preferences
// BEFORE the modules read them, then opens the VM and ticks rows once the page has started. Without a hash the mock-up opens
// like the console. The dock (Atlas Task 2; #dock, #split and #dw replace the old panel width #w): every hash resets all four
// dock preferences, so one scripted view never inherits another's: dock=agent|inspector (default agent), split=1 (default
// off), dw=<px> the width of the mode named by dock= (the other mode's width back to its default). Views (Atlas Task 3): tab=<view>
// (environment, fleet, signals, host, watch, network, backups, log, digest, audit, memory; the old tab=3d means environment) and
// band=shown|collapsed|full (the Environment view's scene band; every hash resets it, default shown). The simulated activity of
// the 3D scene (mock-sim.js) runs only with sim=1.

import { setTransport, hooks, $, media, reducedMotion, selection } from "./core.js";
import { MOCK_RESTORE_SHOT, MOCK_MISC, MOCK_INVENTORY } from "./fixtures.js";
import { mockApi, callLog, streamStates, mockStream, setPending, setDigest, approvalsFail, postSeam, removeVm, hwVariant, fwVariant, metricsVariant, metricsLog, availVariant, availLog, stopLog, delegationsDelay, addRunning, setJob, renameVm, digestVariant, digestLog, capacityLog, restoresVariant, shotLog, biosVariant, auditVariant, auditLog, memoryVariant, memoryLog, explainLog, explainReady, convReadFail, entriesDelay, metricsDelay, getSeam, statsVariant, renameVmUuid, replaceVm, simCollect, simCollectEnd, layersVariant, layersDelay, setNics, removeNetwork } from "./mock-api.js";

const hash = new URLSearchParams(location.hash.slice(1));
const put = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
if (hash.size) {
	if (hash.get("theme")) put("vmh-theme", hash.get("theme")); // atlas | light | dark (Atlas phase 1 Task 1)
	if (hash.get("motion")) put("vmh-motion", hash.get("motion")); // on | off: the global motion switch
	if (/^[a-z0-9][a-z0-9-]{0,40}$/.test(hash.get("conv") ?? "")) put("vmh-conv", hash.get("conv")); // Atlas Task 15: the conversation to open
	put("vmh-density", hash.get("density") ?? "compact");
	if (hash.get("tab")) put("vmh-tab", hash.get("tab") === "3d" ? "environment" : hash.get("tab")); // (the 3D tab became Environment's band)
	put("vmh-env-band", JSON.stringify(["shown", "collapsed", "full"].includes(hash.get("band")) ? hash.get("band") : "shown"));
	put("vmh-env-band-h", /^[0-9]{3}$/.test(hash.get("bh") ?? "") ? hash.get("bh") : "null"); // the band's height (px); null = the default
	put("vmh-insp-tab", JSON.stringify(hash.get("itab") ?? "overview"));
	put("vmh-focus", JSON.stringify(hash.get("focus") === "1"));
	const dockMode = hash.get("dock") === "inspector" ? "inspector" : "agent";
	put("vmh-dock-mode", JSON.stringify(dockMode));
	put("vmh-dock-split", JSON.stringify(hash.get("split") === "1"));
	put("vmh-dock-w-agent", "null"); put("vmh-dock-w-insp", "null");
	if (/^[0-9]{3,4}$/.test(hash.get("dw") ?? "")) put(dockMode === "inspector" ? "vmh-dock-w-insp" : "vmh-dock-w-agent", hash.get("dw"));
	// Atlas Task 4: running=0 starts with no running host plans. Each running plan's card reads its job lines every 5 s while
	// it is on show, which is not an idle console; the idle-budget checks load with running=0 and say so.
	if (hash.get("running") === "0") MOCK_MISC.approvals.running = [];
	// Atlas Task 9 fix round 1: convfail=N fails the first N conversation-list reads (the agent not answering at start).
	if (/^[0-9]$/.test(hash.get("convfail") ?? "")) convReadFail.n = Number(hash.get("convfail"));
	// Final review D4 (TRI-3): fleetdelay=MS holds the fleet's first reads (the vms view) that long, so the remembered
	// conversation's backlog is drawn before any name is known (the early bodies the first fleet read draws again).
	if (/^[0-9]{3,5}$/.test(hash.get("fleetdelay") ?? "")) getSeam.delay.set("/api/view/vms", Number(hash.get("fleetdelay")));
	// Atlas Task 19 (Codex 004-01): lockfail=1 makes the lock view answer 502 from the very first read, so the first-load failure
	// (no good read yet) can be seen: every reader must say "unknown (never read)", never "free".
	if (hash.get("lockfail") === "1") getSeam.fail.set("/api/view/lock", 502);
	// Final review 2 (T7): lockdelay=MS holds the lock view's reads that long from the very first one, so the header's reading state
	// "lock · …" (no read answered, none failed) can be seen.
	if (/^[0-9]{3,5}$/.test(hash.get("lockdelay") ?? "")) getSeam.delay.set("/api/view/lock", Number(hash.get("lockdelay")));
	// Atlas Task 22 (carried from Task 19's review): apprdelay=MS holds the reviews list's reads that long from the very first one,
	// and delegfail=1 makes the delegated windows answer 502 from the start, so a source that has never answered can be seen
	// beside one that failed ("Not read yet: approvals", the header's "reviews · …").
	if (/^[0-9]{3,5}$/.test(hash.get("apprdelay") ?? "")) getSeam.delay.set("/api/approvals", Number(hash.get("apprdelay")));
	if (hash.get("delegfail") === "1") getSeam.fail.set("/api/delegations", 502);
	// Atlas Task 23 (Codex 005-01): getbody=<JSON { prefix: body }> answers those GETs with that 200 body from the very first read,
	// so a cold start fed an answer of the wrong shape can be seen (never free, 0 or none).
	if (hash.get("getbody")) { try { for (const [k, v] of Object.entries(JSON.parse(hash.get("getbody")))) getSeam.body.set(k, v); } catch { /* a bad test hash: no seam */ } }
	put("vmh-fleet", JSON.stringify({ q: hash.get("q") ?? "", issue: hash.get("issue") ?? null, power: "all", os: "all", role: "all", policy: "all", group: hash.get("group") ?? "none", sort: hash.get("sort") ?? "name", dir: 1 }));
}

// The EventSource look-alike lives in mock-api.js (mockStream, Atlas phase 2 Task 8), so Node tests can drive it: it honours
// ?after=, sends the newest 200 with a "gap" event as ui.ts does, and can be dropped (mock-sim.js's dropStream).
// Every API path the console asks for, in order (Atlas Task 3 fix round 1: the tests count the scene's vm-stats reads to prove
// its polling stops when the scene is not on show). window.__mock.apiCount(prefix) counts the paths that start with it.
const apiLog = [];
setTransport({ api: (path, opts) => { apiLog.push(String(path)); return mockApi(path, opts); }, stream: mockStream });

// "Sign out" would navigate to / (nothing there in a file): swallow it in the mock-up.
document.addEventListener("click", (ev) => { if (ev.target.closest?.("#logout")) { ev.stopImmediatePropagation(); ev.preventDefault(); } }, true);
// The few direct fetch() calls of the console (client-error trace, logout) must not reach the network either.
{ const realFetch = window.fetch.bind(window); window.fetch = (u, o) => (String(u).startsWith("/api/") ? Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) : realFetch(u, o)); }
// Test hook for the dev interaction test (web-dev/ui-test.mjs): change one VM's fixture so the next refresh has a real
// difference to apply (in-place update of exactly that row).
// Ruling M: a file:// page has no agent to ask for a boot screenshot: the fixture's placeholder PNG, as a data: URL (img-src allows data:).
media.restoreShot = (uuid) => { shotLog.push(uuid); return MOCK_RESTORE_SHOT; };
// Final review I4: memoryLog (history queries) and openMemory (a report citation's link, for an entry that is not current).
// (Atlas Task 2 fix round 1: renameVm, and selection() reads the workspace selection, a module-scoped value in the bundle.)
// Atlas Task 4: calls (mock-api.js callLog: every call with its time; a test empties it with calls.length = 0), callCounts()
// (the calls since it was emptied, counted per path without the query string, as one small object for the DevTools protocol),
// misc and inventory (the fixtures' MOCK_MISC and MOCK_INVENTORY, so a test can set the lock holder, add a recent plan or move the
// inventory's collection time), streamStates() (mock-api.js), runJob(name) (poll.js runNow through hooks: a job run as the scheduler runs it), pollRuns() (poll.js through hooks: each job's run count) and shiftClock(ms) (moves Date.now()
// by ms from now on: ages computed by the console jump without a real wait; timers are not touched).
const realNow = Date.now.bind(Date);
let clockShift = 0;
Date.now = () => realNow() + clockShift;
const callCounts = () => { const out = {}; for (const c of callLog) { const k = c.path.split("?")[0]; out[k] = (out[k] ?? 0) + 1; } return out; };
// Atlas Task 5: setDigest(id, hex) (a pending plan's new digest), failApprovals(on) (/api/approvals answers 502 while on) and
// openReview(id) (hooks.openReview: the reviews tray on one plan); fix round 1: failPost(prefix, on), postDelay(ms).
// Atlas Task 9: chatStats() (chat.js's transcript counters through hooks: batches, layout reads, duplicates dropped, the last batch).
// Atlas Task 10: activityStats() (activity.js's strip paints: the count and the newest paint times, performance.now()).
window.__mock = { calls: callLog, callCounts, chatStats: () => hooks.chatStats?.() ?? null, activityStats: () => hooks.activityStats?.() ?? null, entriesDelay: (ms) => { entriesDelay.ms = Math.max(0, Number(ms) || 0); return true; }, metricsDelay: (ms) => { metricsDelay.ms = Math.max(0, Number(ms) || 0); return true; }, misc: MOCK_MISC, inventory: MOCK_INVENTORY, streamStates, pollRuns: () => hooks.pollRuns(), runJob: (name) => Boolean(hooks.runJob?.(name)), shiftClock: (ms) => { clockShift += Number(ms) || 0; return clockShift; }, apiCount: (prefix) => apiLog.filter((p) => p.startsWith(prefix)).length, reducedMotion, renameVm, selection: () => selection.get(), explainLog, explainReady, watchItems: MOCK_MISC.watch.items, memoryVariant, memoryLog, openMemory: (id) => hooks.openMemory(id), auditVariant, auditLog, biosVariant, restoresVariant, shotLog, digestVariant, digestLog, capacityLog, setPending, setDigest, failApprovals: (on) => { approvalsFail.on = Boolean(on); return true; }, openReview: (id) => hooks.openReview(id), failPost: (prefix, on) => { if (on) postSeam.fail.add(String(prefix)); else postSeam.fail.delete(String(prefix)); return true; }, postDelay: (ms) => { postSeam.delayMs = Math.max(0, Number(ms) || 0); return true; }, removeVm, hwVariant, fwVariant, metricsVariant, metricsLog, availVariant, availLog, availVariant, availLog, stopLog, delegationsDelay, addRunning, setJob,
	select: (vm) => { selection.set(vm, "scene"); return true; }, // (final review B1: a selection event as the 3D scene makes one)
	openInspector: (vm) => Promise.resolve(hooks.openInspector?.(vm)).then(() => true), // (B1: an explicit open by { uuid, name })
	statsVariant, // (final review A2)
	collect: (ms) => { simCollect(ms); return true; }, // (Atlas Task 21: an inventory collection running for ms, as the simulation starts one)
	collectEnd: () => { simCollectEnd(); return true; }, // (Atlas Task 22: the collection ends now)
	renameVmUuid, replaceVm, // (Task 16: a guest addressed by uuid; replaceVm builds a new guest under the old name, → the new uuid)
	sceneStats: () => hooks.sceneStats?.() ?? null,
	// (Atlas phase 3 Task 6: the scene's Layers reads, before Task 7's button and key Y: open on a pair { a: uuid, b: uuid | null }
	// (a pair change reads at once), close, the read state (read only); the mock's Layers answers and the hold of each coming read)
	layersOpen: (pair) => Boolean(hooks.sceneLayers?.open(pair)), layersClose: () => Boolean(hooks.sceneLayers?.close()), layersRetry: () => Boolean(hooks.sceneLayers?.retry?.()), layersState: () => hooks.sceneLayers?.state() ?? null,
	setNics, removeNetwork /* (final fix wave item 14) */, layersVariant, layersDelay: (list) => { layersDelay.queue = (Array.isArray(list) ? list : []).map((x) => Math.max(0, Number(x) || 0)); return true; },
	// (Atlas phase 3 Task 8, P3-5) The quality setting: its record (level, the toolbar's words, the stored choice, the renderer's look and
	// the frame log; read only), slow frame times injected through the render loop's own recorder (each value REPLACES the measured
	// time of one coming drawn frame), and one frame asked for (kick: what a data change or a pointer move does).
	// hold(ms) replaces EVERY drawn frame's time until hold(null); reset() empties the frame log; log() reads it ({ ms, at }, read only).
	sceneQuality: { look: () => hooks.sceneQuality?.look() ?? null, inject: (list) => Boolean(hooks.sceneQuality?.inject(list)), kick: () => Boolean(hooks.sceneQuality?.kick()),
		hold: (ms) => Boolean(hooks.sceneQuality?.hold(ms)), reset: () => Boolean(hooks.sceneQuality?.reset()), log: () => hooks.sceneQuality?.log() ?? [],
		partsCap: (k) => hooks.sceneQuality?.partsCap?.(k) ?? null }, // (final fix wave item 13: the drawn-point cap, a test seam)
	scenePickAt: (x, y) => hooks.scenePickAt?.(x, y) ?? null, // (Atlas phase 3 Task 7: what a canvas click there would pick; read only)
	scenePreset: (name) => Boolean(hooks.scenePreset?.(name)), // (Atlas phase 3 Task 2: a camera pose, front | angle | top, applied at once) // (Task 16: the scene's stats candidates and cache keys, read only)
	reviewsRead: (opts) => Promise.resolve(hooks.renderApprovals?.(opts)), // (final review A1: the reviews tray's refreshReviews)
	readShared: () => Promise.resolve(hooks.refreshShared?.()), // (Atlas Task 19: runtime.js refreshChips: the lock and the other shared reads, awaited; each read has its time limit)
	failGet: (prefix, status) => { if (status) getSeam.fail.set(String(prefix), Number(status)); else getSeam.fail.delete(String(prefix)); return true; },
	delayGet: (prefix, ms) => { if (Number(ms) > 0) getSeam.delay.set(String(prefix), Number(ms)); else getSeam.delay.delete(String(prefix)); return true; },
	// (Atlas Task 23: a given 200 body for a route, and a scripted sequence of answers; see mock-api.js getSeam)
	bodyGet(prefix, ...b) { if (b.length) getSeam.body.set(String(prefix), b[0]); else getSeam.body.delete(String(prefix)); return true; },
	scriptGet: (prefix, list) => { if (Array.isArray(list) && list.length) getSeam.script.set(String(prefix), list.map((e) => ({ ...e }))); else getSeam.script.delete(String(prefix)); return true; },
	scriptLeft: (prefix) => getSeam.script.get(String(prefix))?.length ?? 0 };

// A visible marker among the header's status chips (data-keep: panels.js's chip refresh keeps it), and the scripted view once the
// console has started.
setTimeout(() => {
	const tag = Object.assign(document.createElement("span"), { className: "tag muted", id: "mock-tag", textContent: "mock-up", title: "Clickable mock-up of the console. Placeholder VMs; nothing here talks to a host." });
	tag.dataset.keep = "1";
	$("#status-tags")?.prepend(tag);
}, 0);
setTimeout(async () => {
	if (hash.get("vm")) await hooks.openInspector(hash.get("vm"));
	// Incident reports (Task 6): &report=<id> opens that report's view in the Watch tab (screenshots, the style audit).
	if (hash.get("report")) await hooks.openReport(hash.get("report"));
	for (const n of (hash.get("sel") ?? "").split(",").filter(Boolean)) document.querySelector(`tr.vrow[data-vm="${CSS.escape(n)}"] input`)?.click();
	if (hash.get("ready")) document.body.dataset.mockReady = "1";
}, 900);
