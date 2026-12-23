// mock-sim.js: DEV ONLY. Simulated activity for the single-file mock-up, so the owner can watch the 3D tab update live.
// It changes the fixtures IN PLACE (MOCK_VMS, MOCK_INVENTORY, MOCK_MISC), exactly as the real data would change between
// two polls, and then nudges the console to refresh (a "visibilitychange" event: app.js refreshes the visible tab on it).
//
// When it runs: only when the URL hash has sim=1 (Atlas Task 3: Environment, which shows the scene, is the default view, so
// opening it no longer starts the simulation; the interaction tests, which count 29 rows, never see a changing fleet). It is
// PAUSED whenever the scene is not on show (another view, or Environment's scene band collapsed: <body data-tab> and
// <body data-band>), with its clock held, so the other views never change by themselves. Never loaded by the served console
// (web-dev/serve-dev.mjs answers from mock-api.js alone).
//
// A 120-second cycle, starting when the simulation starts:
//   every 20 s   one VM changes state, in turn: ci-runner-03 halts / web-04 gets security updates / ci-runner-03 starts /
//                cache-01's redis comes back / web-04 is patched / cache-01's redis goes down again
//   10 – 40 s    a plan holds the ops lock (the control flow agent → broker → Xen Orchestra → host speeds up)
//   30 – 80 s    a backup run is going (VM → host → backups flows)
//   40 s         a new sandbox, sbx-alpha-04, appears (it grows in behind the fence) …
//   100 s        … and is destroyed (it sinks and fades)
//   85 – 100 s   an inventory collection runs (one aggregate flow: broker → the guests as a whole)
//   100 – 118 s  a monthly patch run is in progress (host → VMs)
// Net traffic per VM already varies: fixtures.mockStats() draws new figures every 10 s.
//
// Name clash test: #extra=host,broker adds VMs named like the scene's components; #dup=web-01 a second VM of that name.
// Test hooks: window.__mock.failView(verb, on), .flicker(name), .remove(name) (scene3d-test.mjs).
// Conversation simulations (Atlas phase 2 Task 8), also on window.__mock, acting through mock-api.js's seams (the stream
// look-alike, the send route): sendMode(mode) ("ok" | "network" | "lost-reply" | "slow" | "queued"), sendLog (every send's
// { conv, request_id, text, mode, at }), streamRun(conv, script) (live events and durable entries over time),
// dropStream(conv, "transient" | "closed", ms?) (a transient drop reconnects with the ORIGINAL ?after= and replays),
// appendEntries(conv, n), storageFail(on) (localStorage.setItem throws while on), post(conv, text, requestId) and (Atlas Task 4)
// setHidden(on) (document.hidden overridden, visibilitychange dispatched), and (Atlas Task 18) placeQueued(conv) / withdrawQueued(conv)
// (a "queued" send is placed in the transcript, or ended unplaced). They never start the activity cycle.
// The long conversation is the fixture "long-run" (450 entries; mock-api.js).
// Scale test: a hash such as #vms=60 adds placeholder VMs (app-01 …) until the fleet has that many, before the console
// loads, to check the 3D layout and frame time with a large fleet.

import { MOCK_VMS, MOCK_INVENTORY, MOCK_MISC, MOCK_NETWORKS } from "./fixtures.js";
import { mockApi, simCollect, simFailing, removeVm, statsVariant, sendMode, sendLog, streamRun, dropStream, appendEntries, storageFail, placeQueued, withdrawQueued, useSharedStore, sharedLog } from "./mock-api.js";

const hash = new URLSearchParams(location.hash.slice(1));
// Atlas Task 26 (item 6): sharedstore=1 shares the send route's request store between the tabs of this profile (mock-api.js
// useSharedStore: one log of every tab's POSTs, one record per request id), so a duplicate POST from a second tab is visible end to
// end. Off without the flag. Its storage key is one the console ignores.
if (hash.get("sharedstore") === "1") { try { useSharedStore(localStorage, Math.random().toString(36).slice(2, 8)); } catch { /* blocked storage: stays off */ } }
const byName = (n) => MOCK_VMS.find((v) => v.name === n);
const invOf = (n) => MOCK_INVENTORY.vms.find((e) => e.vm === n);
const netRef = (name, device) => { const n = MOCK_NETWORKS.find((x) => x.name === name); return { device, network: n.name, network_uuid: n.uuid }; };
let uuidSeq = 0x9000;
const newUuid = () => `${(uuidSeq++).toString(16).padStart(8, "0")}-0000-4000-8000-${uuidSeq.toString(16).padStart(12, "0")}`;

// ---- scale: #vms=N ----------------------------------------------------------------------------------------------------
const want = Math.min(120, Number(hash.get("vms")) || 0);
if (want > MOCK_VMS.length) {
	const templates = MOCK_VMS.filter((v) => v.power_state === "Running" && !v.tags.includes("sandbox"));
	const nets = [["lan"], ["backend"], ["dmz", "backend"], ["lan", "storage"], ["lan"], ["backend"]];
	for (let i = 1; MOCK_VMS.length < want; i++) {
		const t = templates[i % templates.length], name = `app-${String(i).padStart(2, "0")}`, uuid = newUuid();
		// (Task 17: a placeholder never inherits its template's role: it has its own address, so the agent would set none.)
		MOCK_VMS.push({ ...structuredClone(t), name, uuid, ip: `198.51.100.${100 + i}`, role: null, networks: nets[i % nets.length].map((n, d) => netRef(n, d)), tags: ["agent-built"] });
		const e = structuredClone(invOf(t.name)); e.vm = name; e.uuid = uuid; e.policy = "auto";
		MOCK_INVENTORY.vms.push(e);
	}
}

// ---- name clash test: #extra=host,broker adds VMs with those names (a guest may share a component's name) ----------
for (const name of (hash.get("extra") ?? "").split(",").filter((n) => /^[a-z0-9-]{1,30}$/.test(n) && !byName(n))) {
	const t = byName("dns-01"), uuid = newUuid();
	MOCK_VMS.push({ ...structuredClone(t), name, uuid });
	const e = structuredClone(invOf("dns-01")); e.vm = name; e.uuid = uuid; MOCK_INVENTORY.vms.push(e);
}

// ---- duplicate name test: #dup=web-01 adds a second VM with that name (another uuid) ----------------------------------
for (const name of (hash.get("dup") ?? "").split(",").filter((n) => byName(n))) {
	const uuid = newUuid();
	MOCK_VMS.push({ ...structuredClone(byName(name)), uuid });
	const e = structuredClone(invOf(name)); e.uuid = uuid; MOCK_INVENTORY.vms.push(e);
}

// ---- the block states fixture: #states=1 (Atlas phase 3 Task 2, R9-D) ------------------------------------------------------
// Six guests that carry every block state at once, so one screenshot shows them side by side: web-01 a measured CPU of 0 (every
// figure 0, memory still in use), web-04 the top of its CPU domain, dns-01 no sample (each answer empty), legacy-app-01 halted,
// cache-01 a fault (its watched redis is down) with figures, web-03 no sample AND a fault (its watched nginx is down). Every other
// guest is taken out of the fixtures before the console loads.
if (hash.get("states") === "1") {
	const keep = new Set(["web-01", "web-04", "dns-01", "legacy-app-01", "cache-01", "web-03"]);
	for (const list of [MOCK_VMS, MOCK_INVENTORY.vms]) for (let i = list.length - 1; i >= 0; i--) if (!keep.has(list[i].name ?? list[i].vm)) list.splice(i, 1);
	Object.assign(statsVariant.by, { "web-01": "cpuzero", "web-04": "cpumax", "dns-01": "empty", "web-03": "empty" });
}

// ---- test hooks for web-dev/scene3d-test.mjs (added to the shim's window.__mock once it exists) ------------------------
const refreshNow = () => document.dispatchEvent(new Event("vmh:refresh"));
const hooks3d = {
	/** Make /api/view/<verb> answer 502 (on = true) or recover (on = false), then ask the 3D tab to re-read now (wake = false: not: the check
	 *  runs the console's own job instead, as production would). */
	failView(verb, on, wake = true) { if (on) simFailing.add(verb); else simFailing.delete(verb); if (wake) refreshNow(); return true; },
	/** Remove a VM, and put the very same VM back after ms (while its block is still sinking). */
	flicker(name, ms = 400) {
		const v = byName(name), e = invOf(name);
		removeVm(name); refreshNow();
		setTimeout(() => { MOCK_VMS.push(v); MOCK_INVENTORY.vms.push(e); refreshNow(); }, ms);
		return true;
	},
	/** Remove a VM for good (its open card must say "no longer present"). */
	remove(name) { removeVm(name); refreshNow(); return true; },
};
// The conversation drivers: thin wrappers, so each returns something small that the DevTools protocol can pass back.
const hooksChat = {
	sendMode, sendLog,
	/** Task 26: the shared log of every tab's POSTs ({ conv, request_id, text, mode, at, tab }), or null when sharedstore=1 is off. */
	sharedLog: () => sharedLog(),
	streamRun: (conv, script) => streamRun(conv, script),
	dropStream: (conv, mode = "transient", ms = 3000) => dropStream(conv, mode, ms),
	appendEntries: (conv, n) => appendEntries(conv, n),
	storageFail: (on) => storageFail(!!on),
	placeQueued: (conv) => placeQueued(conv),
	withdrawQueued: (conv) => withdrawQueued(conv),
	/** Atlas Task 4: pretend the tab is hidden (on) or visible again (off): document.hidden and visibilityState are overridden on
	 *  the document itself (shadowing Document.prototype's getters) and a visibilitychange event is dispatched, as a browser does
	 *  when the owner switches tabs. → the new document.hidden */
	setHidden(on) {
		const hidden = !!on;
		Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
		document.dispatchEvent(new Event("visibilitychange"));
		return document.hidden;
	},
	/** POST a message straight to the mock route with a chosen request id (the composer makes a new id per send), so a
	 *  test can repeat an id. → the route's status, or "rejected" when the send mode fails the request. */
	post: (conv, text, requestId) => mockApi(`/api/conversations/${encodeURIComponent(conv)}/messages`, { method: "POST", body: JSON.stringify({ text, wait_s: 0, request_id: requestId }) }).then((r) => r.status, () => "rejected"),
};
setTimeout(() => { window.__mock = { ...(window.__mock ?? {}), ...hooks3d, ...hooksChat }; }, 0);

// ---- the activity cycle -----------------------------------------------------------------------------------------------
const STEPS = [
	() => { const v = byName("ci-runner-03"); v.power_state = "Halted"; v.ip = null; v.up_since = null; },
	() => { const e = invOf("web-04"); e.patch.security = 2; e.patch.pending = (e.patch.pending ?? 0) + 2; },
	() => { const v = byName("ci-runner-03"); v.power_state = "Running"; v.ip = "192.0.2.83"; v.up_since = new Date().toISOString().slice(0, 19) + "Z"; },
	() => { const u = invOf("cache-01").units.watched.find((x) => x.unit === "redis.service"); u.active = "active"; u.sub = "running"; },
	() => { const e = invOf("web-04"); e.patch.pending = Math.max(0, (e.patch.pending ?? 2) - 2); e.patch.security = 0; },
	() => { const u = invOf("cache-01").units.watched.find((x) => x.unit === "redis.service"); u.active = "inactive"; u.sub = "dead"; },
];
const SBX = "sbx-alpha-04";
function addSandbox() {
	if (byName(SBX)) return;
	const uuid = newUuid();
	MOCK_VMS.push({ name: SBX, uuid, power_state: "Running", ip: "203.0.113.14", networks: [netRef("agents-alpha", 0)], os: "Rocky Linux 10.1 (Red Quartz)", os_source: "guest agent", distro: "rocky", vcpus: 1, memory_gib: 2,
		tags: ["sandbox", "owner:alpha", "agent-built"], kernel: "6.12.0-124.13.1.el10_1.x86_64", up_since: new Date().toISOString().slice(0, 19) + "Z", guest_agent: true });
	const e = structuredClone(invOf("sbx-alpha-01")); e.vm = SBX; e.uuid = uuid;
	MOCK_INVENTORY.vms.push(e);
}
function removeSandbox() {
	const i = MOCK_VMS.findIndex((v) => v.name === SBX); if (i >= 0) MOCK_VMS.splice(i, 1);
	const j = MOCK_INVENTORY.vms.findIndex((e) => e.vm === SBX); if (j >= 0) MOCK_INVENTORY.vms.splice(j, 1);
}
const RUN = { status: "running", job: "nightly-vms", started: null, minutes: null };
let t0 = 0, last = -1, timer = 0;
function tick() {
	// The simulation runs only while the scene is on show: elsewhere its clock is held (t0 moves on with real time), so the
	// fleet and network views never change under the owner's eyes without a word.
	if (document.body.dataset.tab !== "environment" || document.body.dataset.band === "collapsed" || document.hidden) { t0 += 1000; return; }
	const t = ((Date.now() - t0) / 1000) % 120, prevT = last;
	last = t;
	const crossed = (at) => (prevT < at && t >= at) || (prevT > t && t >= at && at < 5); // passed `at` since the last tick (cycle wrap included)
	let changed = false;
	for (let k = 0; k < 6; k++) if (crossed(k * 20 + 0.01)) { STEPS[k](); changed = true; }
	const lockOn = t >= 10 && t < 40;
	if (Boolean(MOCK_MISC.lock.held) !== lockOn) { MOCK_MISC.lock = lockOn ? { held: true, info: { holder: "plan p-sim1 vm_clean_reboot db-01" } } : { held: false }; changed = true; }
	const bkOn = t >= 30 && t < 80, runs = MOCK_MISC.backups.recent_runs;
	if (bkOn && runs[0] !== RUN) { RUN.started = new Date().toISOString(); runs.unshift(RUN); changed = true; }
	if (!bkOn && runs[0] === RUN) { runs.shift(); runs.unshift({ status: "success", job: "nightly-vms", started: RUN.started, minutes: 1 }); runs.length = Math.min(runs.length, 6); changed = true; }
	if (crossed(40)) { addSandbox(); changed = true; }
	if (crossed(100)) { removeSandbox(); changed = true; }
	if (crossed(85)) { simCollect(15_000); changed = true; }
	if (crossed(100.5) || (t >= 118 && prevT < 118)) changed = true; // the collection ends: refresh
	const patchOn = t >= 100 && t < 118;
	if (MOCK_MISC["patch-status"].patch_run_in_progress !== patchOn) { MOCK_MISC["patch-status"].patch_run_in_progress = patchOn; changed = true; }
	// Ask the 3D tab to re-read everything now (scene3d.js listens for "vmh:refresh"), so a change shows at once.
	if (changed) document.dispatchEvent(new Event("vmh:refresh"));
}
export function startSim() {
	if (timer) return;
	t0 = Date.now(); last = -1;
	timer = setInterval(tick, 1000);
	tick();
}
if (hash.get("sim") === "1") startSim();
