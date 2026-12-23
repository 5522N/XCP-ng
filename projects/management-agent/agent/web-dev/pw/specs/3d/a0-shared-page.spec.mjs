// a0-shared-page.spec.mjs: Atlas phase 3 finish. ONE page, one long session, no reload: does what one feature leaves behind break the next?
// The old CDP runners (ui-test.mjs, scene3d-test.mjs; in git history) ran hundreds of checks on one page and so met this now and then;
// every other spec here starts on a fresh page and cannot. PORT-ONLY checks (tools/port-only.json).
//
// It is in the 3d project because the sequence needs the scene drawn by a real GPU context, and because that project also runs on the
// --folder build. The other views are visited in it too (each departure from the scene goes to another one), so the ui project, which
// draws in software, has no copy.
//
// The name starts with a0 so that it is queued FIRST in its project: its two tests take about 3.7 minutes each, and queued late they
// ran on alone at the end (about 210 s more for the whole run).
//
// HOW A LEAK IS CAUGHT
//   SNAP   everything the owner could notice as "still on": the view, band, dock, focus modes and their dim, Layers and its pair, every
//          panel and menu, the fleet table's filter, sort, ticks and rows, the selection, the Inspector's guest, the draft and its chip,
//          the camera. A step says ONLY what it means to change (`now(name, { … })`); every other field must equal the step before it. So
//          a leak shows at the step that made it, whichever feature it belongs to, without a check of its own.
//   PROBE  installed before the console's first line: listeners by target (the same function twice on one target counts once, as in the
//          browser), running intervals, WebGL contexts, observers, and whether one function waits twice for an animation frame (a second
//          render loop). mark() remembers every element that has listeners; later only those elements are compared, so rows and cards that
//          come and go do not count, and a single extra listener on the document does. Timers: intervals only. A chain of setTimeout calls that renews itself is not
//          counted; a second chain of reads still shows in the request rate of the quiet minutes.
//
// Twice: with site data working (and taken away and given back in the middle), and with site data blocked from the first line, as a
// browser that blocks it does: both storages throw on every access.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf } from "./fw-helpers.mjs";
import { click } from "./r14-helpers.mjs";

const MODES = { open: "site data working", blocked: "site data blocked from the start" };
const names = (mode) => {
	const n = (t) => `shared page (${MODES[mode]}): ${t}`;
	return {
		lane: n("a guest selected on the map, its lane pulled and put back: nothing else changes, and nothing stays"),
		conn: n("connections shown, then Esc: nothing else changes, and nothing stays"),
		layers: n("Layers opened, compared with a second guest and closed: the pair, the pick and its listeners are gone, nothing else changed"),
		list: n("the list opened, filtered and closed: nothing else changes"),
		filter: n("a search and a counter set in Fleet dim the map on the way back; reset in Fleet leaves no filter in either view"),
		dock: n("the dock on the Inspector, then the Agent: the same guest, the same draft"),
		storage: n(mode === "open" ? "site data taken away in the middle: the draft line says not saved, every control still works; given back, the next edit is saved and the line goes" : "every control works and the draft line keeps saying not saved; the theme, the band and a filter still change and change back"),
		keys: n("the keyboard chain (Z twice, . twice, j, x twice): the dock, the motion switch and the tick are back as they were, nothing else changed"),
		fleet: n("the fleet read fails twice with a lane pulled and Layers open on a pair: the last rows stay, nothing says empty, the comparison reads unverified; the next good read restores the page exactly"),
		inventory: n("the inventory read fails twice with a counter's filter on: counters and filter say not read, nobody is given a clean bill; the next good read restores the page exactly"),
		unwind: n("reset, then Esc twice, close what the failures left open, one thing at a time"),
		away: n("the scene left for each other view: no frame drawn, no guest figures read and no scene clock while away"),
		growth: n("after ten returns to the scene: no more listeners, intervals, observers or WebGL contexts than after the first, and one render loop"),
		heap: n("after ten returns to the scene: the browser counts no growing number of listeners or page nodes"),
		rate: n("a quiet minute at the end asks for no more than a quiet minute at the start, and at most 30 requests"),
		end: n("at the end the page is as it was after the first selection: guest, draft, camera and every panel"),
		stored: n(mode === "open" ? "what is stored for the next visit holds no filter, no focus and no band left over, and the draft is there" : "the draft line still says not saved at the end: nothing claims that it was stored"),
		quiet: n("no exception, unhandled rejection or console error in the whole run"),
	};
};

/** Runs before the page's own scripts. `blocked`: whether both storages throw from the start (window.__probe.block switches it later). */
const PROBE = (blocked) => {
	const P = (window.__probe = { block: blocked, marked: [], ctx: 0, observers: 0, doubled: [], rejections: 0 });
	for (const k of ["localStorage", "sessionStorage"]) {
		const real = Object.getOwnPropertyDescriptor(window, k).get;
		Object.defineProperty(window, k, { configurable: true, get() { if (P.block) throw new DOMException("blocked", "SecurityError"); return real.call(window); } });
	}
	const held = new WeakMap(); // target → Map("type|capture" → Set of functions)
	const slot = (t, type, o) => { const k = `${type}|${o === true || Boolean(o && o.capture)}`; let m = held.get(t); if (!m) held.set(t, (m = new Map())); if (!m.has(k)) m.set(k, new Set()); return m.get(k); };
	const { addEventListener: add, removeEventListener: rem } = EventTarget.prototype;
	EventTarget.prototype.addEventListener = function (type, f, o) { if (f && !(o && o.once)) slot(this ?? window, type, o).add(f); return add.call(this ?? window, type, f, o); };
	EventTarget.prototype.removeEventListener = function (type, f, o) { if (f) slot(this ?? window, type, o).delete(f); return rem.call(this ?? window, type, f, o); };
	const count = (t) => { const out = {}; for (const [k, s] of held.get(t) ?? []) if (s.size) out[k] = s.size; return out; };
	const label = (t) => (t === window ? "window" : t === document ? "document" : t.id ? `#${t.id}` : `${t.tagName}.${t.className}`);
	P.mark = () => { P.marked = [window, document, ...document.querySelectorAll("*")].filter((t) => held.has(t)).map((t) => [new WeakRef(t), count(t)]); return P.marked.length; }; // (weak: the probe must not itself keep a replaced page alive)
	/** Marked targets that hold more listeners than when they were marked. */
	P.grown = () => P.marked.flatMap(([ref, was]) => { const t = ref.deref(); return t ? Object.entries(count(t)).filter(([k, n]) => n > (was[k] ?? 0)).map(([k, n]) => `${label(t)} ${k} ${was[k] ?? 0} -> ${n}`) : []; });
	P.on = (type, capture) => held.get(document)?.get(`${type}|${capture}`)?.size ?? 0;
	const timers = new Map(), { setInterval: si, clearInterval: ci } = window;
	window.setInterval = (f, ms, ...a) => { const id = si(f, ms, ...a); timers.set(id, ms); return id; };
	window.clearInterval = (id) => { timers.delete(id); return ci(id); };
	P.intervals = () => [...timers.values()].sort((a, b) => a - b).join();
	// a second render loop = a function asked for again while a request of it is still waiting (two frames may share one timestamp, so the
	// time a callback is given proves nothing)
	const { requestAnimationFrame: raf, cancelAnimationFrame: caf } = window, waiting = new Map(); // id → function
	window.requestAnimationFrame = (f) => {
		if ([...waiting.values()].includes(f)) P.doubled.push(`${f.name || String(f).slice(0, 80)} ${document.body?.dataset.tab}`);
		const id = raf((t) => { waiting.delete(id); f(t); }); waiting.set(id, f); return id;
	};
	window.cancelAnimationFrame = (id) => { waiting.delete(id); return caf(id); };
	const getContext = HTMLCanvasElement.prototype.getContext, seen = new WeakSet();
	HTMLCanvasElement.prototype.getContext = function (k, ...a) { const c = getContext.call(this, k, ...a); if (c && /webgl/.test(k) && !seen.has(c)) { seen.add(c); P.ctx++; } return c; };
	for (const k of ["ResizeObserver", "MutationObserver", "IntersectionObserver"]) window[k] = new Proxy(window[k], { construct(T, a) { P.observers++; return new T(...a); } });
	window.addEventListener("unhandledrejection", () => { P.rejections++; });
};

const SNAP = `(() => {
	const q = (s) => document.querySelector(s), shown = (s) => { const e = q(s); return Boolean(e && !e.hidden); }, text = (s) => (shown(s) ? q(s).textContent : null), b = document.body.dataset, m = window.__mock, s = m.sceneStats() ?? {}, L = s.layers ?? {};
	return {
		view: b.tab, band: b.band, dock: b.dock, theme: document.documentElement.dataset.theme, motion: document.documentElement.dataset.motion, bodyClass: document.body.className, bodyFlags: Object.keys(b).filter((k) => /pick|urgent/i.test(k)).join(),
		modes: s.focus?.modes ?? [], conn: s.focus?.conn ?? null, dimmed: s.focus?.dimmed ?? 0, dimLabels: document.querySelectorAll("#s3-labels .s3-lbl.dim").length, focusLine: text("#s3-focusrow") && text("#s3-focus"), chip: Boolean(shown("#env-urgent")),
		layers: L.open ? [L.pair?.a, L.pair?.b] : null, pick: Boolean(L.pick), layersNote: L.note ?? null, layersPanel: shown("#s3-layers"),
		card: text("#s3-card") && text("#s3-card-title"), fold: shown("#s3-fold-list"), list: shown("#s3-list"), legend: shown("#s3-legend"), more: shown("#s3-more-menu"), menus: [...document.querySelectorAll(".top .menu:not([hidden]), #palette:not([hidden]), #env-urgent-list:not([hidden])")].map((e) => e.id).join(),
		search: q("#fleet-q")?.value, issue: [...document.querySelectorAll("#fleet-strip .ctr.on")].map((e) => e.dataset.issue).join(), segs: [...document.querySelectorAll("#tab-fleet .seg-opt.active")].map((e) => e.dataset.k).join(), selects: [...document.querySelectorAll("#tab-fleet select")].map((e) => e.value).join(),
		sort: [...document.querySelectorAll("#tab-fleet th[aria-sort]")].map((e) => e.getAttribute("aria-sort")).join(), rows: document.querySelectorAll("#fleet-body tr.vrow").length, ticks: document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]").length, bar: shown("#fleet-selbar"), cursor: q("#fleet-body tr.is-cursor")?.dataset.uuid ?? null,
		counters: [...document.querySelectorAll("#fleet-strip .ctr .v")].map((e) => e.textContent).join(), running: q("#fleet-strip .ctr-info .v")?.textContent, note: text("#fleet-note"), unread: text("#s3-unread"),
		sel: m.selection()?.uuid ?? null, open: q("#fleet-body tr.is-open")?.dataset.uuid ?? null, inspector: q("#inspector")?.dataset.uuid ?? null, pressed: [...document.querySelectorAll('#s3-labels .s3-lbl.vm[aria-pressed="true"]')].map((e) => e.dataset.key).join(),
		draft: q("#prompt").value, chips: [...document.querySelectorAll("#composer-ctx .ctx-chip .ctx-name")].map((e) => e.textContent).join(), conv: q("#conv-title")?.textContent, streams: m.streamStates().length,
		metric: s.metric, camera: s.camera ? [s.camera.theta, s.camera.phi, s.camera.radius, ...(s.camera.target ?? [])].map((x) => Math.round(x * 1000) / 1000).join() : null,
	}; })()`;
const DRAFT = "kept through the whole run";
const VIEWS = [["fleet", "f"], ["signals", "s"], ["host", "h"], ["watch", "w"], ["network", "n"], ["backups", "b"], ["log", "l"], ["digest", "d"], ["audit", "a"], ["memory", "m"]];

for (const mode of Object.keys(MODES)) test(`shared page: ${MODES[mode]}`, mockChecks(...Object.values(names(mode))), async ({ s3, page, problems, check }) => {
	test.setTimeout(420_000);
	const N = names(mode), { ev, wait } = s3;
	const cdp = await page.context().newCDPSession(page); await cdp.send("Performance.enable");
	await page.addInitScript(PROBE, mode === "blocked");
	await s3.go(""); await wait(1500);

	const snap = () => ev(SNAP);
	const off = () => ev(`(document.activeElement?.blur?.(), true)`);
	const press = async (k, ms = 350) => { await off(); await s3.key(k); await wait(ms); };                     // a key on the bare page
	const map = async (k, ms = 700) => { await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key(k); await wait(ms); }; // a key on the map
	/** One fleet read asked for by the scene, waited for whether it lands or fails. */
	const read = async (js = "") => { await ev(`new Promise((done) => { ${js}; const end = () => setTimeout(() => done(true), 400); for (const e of ["vmh:fleet", "vmh:fleet-failed"]) document.addEventListener(e, end, { once: true }); document.dispatchEvent(new Event("vmh:refresh")); setTimeout(() => done(false), 8000); })`); await wait(300); };
	/** The same through the console's own fleet job, as production reads (fw2 I1): no "vmh:refresh". */
	const job = async (js = "") => { await ev(`new Promise((done) => { ${js}; const end = () => setTimeout(() => done(true), 400); for (const e of ["vmh:fleet", "vmh:fleet-failed"]) document.addEventListener(e, end, { once: true }); window.__mock.runJob("fleet"); setTimeout(() => done(false), 8000); })`); await wait(300); };
	const draftLine = () => ev(`(() => { const d = document.querySelector("#draft-line"); return d && !d.hidden ? d.textContent : null; })()`);
	const type = async (t) => { await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ${J(t)}; p.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(900); };

	// THE LEDGER: `last` is the page as it should be now. now() reads it, compares every field that `change` does not name with the step
	// before, and the named ones with what is wanted (a value, or a function that judges it). Differences are collected per check.
	// The NAMED fields get up to 3 s to arrive (a loaded machine is not a fault); then, after a moment to settle, everything is compared once.
	let last = null, wrong = [];
	const now = async (what, change = {}) => {
		const holds = (s, k) => { const want = Object.hasOwn(change, k) ? change[k] : last[k]; return typeof want === "function" ? want(s[k]) : J(s[k]) === J(want); };
		await until(wait, async () => { const x = await snap(); return Object.keys(change).every((k) => holds(x, k)) || null; }, 3000);
		await wait(100);
		const s = await snap();
		for (const k of Object.keys(s)) {
			const want = Object.hasOwn(change, k) ? change[k] : last[k];
			if (!holds(s, k)) wrong.push(`${what}: ${k} ${J(s[k])}${typeof want === "function" ? "" : `, wanted ${J(want)}`}`);
		}
		last = s; return s;
	};
	const must = (what, ok) => { if (!ok) wrong.push(what); };
	const done = (name) => { check(name, !wrong.length, wrong.join(" | ")); wrong = []; };
	const some = (n) => n > 0, focusOff = { modes: [], conn: null, dimmed: 0, dimLabels: 0, focusLine: null, chip: false };

	// ---- a guest on the map, its chip and a draft: the state everything below must keep ------------------------------------------------
	let A = null;
	for (const n of ["web-01", "web-02", "cache-01", "ci-runner-01", "db-01"]) if (await click(s3, `#s3-labels .s3-lbl[data-key="vm:${uuidOf(n)}"]:not(.hid)`)) { A = n; break; }
	const B = A === "db-01" ? "web-01" : "db-01";
	await wait(400);
	await ev(`([...document.querySelectorAll("#s3-card button")].find((b) => b.textContent === "ask the agent")?.click(), true)`); await wait(400);
	await type(DRAFT);
	await map("Escape");
	last = await snap();
	const start = last;
	must(`a guest was picked on the map, with its chip and draft: ${J(start)}`, A && start.sel === uuidOf(A) && start.inspector === start.sel && start.open === start.sel && start.chips === A && start.draft === DRAFT && start.card === null && !start.modes.length && start.rows === 29);

	// a quiet minute, for the comparison at the end (running plans' cards read every 5 s while on show: not a quiet console, so none run)
	const minute = async () => { await ev(`(window.__mock.misc.approvals.running = [], window.__mock.reviewsRead())`); await wait(1500); await off(); await ev(`(window.__mock.calls.length = 0, true)`); await wait(60_000); return ev(`({ n: window.__mock.calls.length, by: window.__mock.callCounts() })`); };
	const quiet0 = await minute();
	await now("a quiet minute");

	await map("u", 1000); await now("U", { modes: ["lane"], dimmed: some, dimLabels: some, focusLine: (t) => /pulled forward/.test(t ?? ""), chip: () => true });
	await map("u", 1000); await now("U again", focusOff);
	await map("u", 1000); await map("Escape", 1000); await now("U, then Esc", focusOff);
	done(N.lane);

	await map("o"); await now("O", { modes: ["connections"], conn: start.sel, dimmed: some, dimLabels: some, focusLine: (t) => /connections of/.test(t ?? ""), chip: () => true });
	await map("Escape"); await now("Esc", focusOff);
	done(N.conn);

	/** Layers on the selected guest, compared with B through the picker's own search. */
	const compare = async () => {
		await map("y", 1200); await ev(`(document.querySelector("#s3-layers-compare").click(), true)`); await wait(300);
		const on = await ev(`[window.__probe.on("click", true), window.__probe.on("keydown", true)]`);
		await page.keyboard.type(B); await wait(200); await page.keyboard.press("Enter");
		await until(wait, async () => (await ev(`(() => { const s = window.__mock.layersState(); return Boolean(s?.pair?.b && s.ok !== null && s.uuids?.includes(s.pair.b)); })()`)) || null, 14_000);
		return on;
	};
	const layersOn = { modes: ["layers"], focusLine: (t) => /layers on/.test(t ?? ""), chip: () => true, layers: [start.sel, uuidOf(B)], layersPanel: true };
	const cap0 = await ev(`[window.__probe.on("click", true), window.__probe.on("keydown", true)]`), cap1 = await compare(), cap2 = await ev(`[window.__probe.on("click", true), window.__probe.on("keydown", true)]`);
	must(`the pick's two listeners only while it waits: ${J([cap0, cap1, cap2])}`, cap1[0] === cap0[0] + 1 && cap1[1] === cap0[1] + 1 && J(cap2) === J(cap0));
	await now("Y and a comparison", layersOn);
	await map("Escape"); await now("Esc", { ...focusOff, layers: null, layersPanel: false });
	await map("y", 1200); await now("Y again: no old comparison", { ...layersOn, layers: [start.sel, null] });
	await map("y"); await now("Y closes", { ...focusOff, layers: null, layersPanel: false });
	done(N.layers);

	await map("t"); await now("T", { list: true });
	await ev(`(document.querySelector("#s3-list-q").focus(), true)`); await page.keyboard.type("db"); await wait(300);
	must("the list's search filters the list", (await ev(`[...document.querySelectorAll("#s3-list-body tr")].filter((r) => !r.hidden).length`)) < 29);
	await now("the list's own search");
	await s3.key("Escape"); await wait(400); await now("Esc", { list: false });
	done(N.list);

	// ---- the fleet's filter, set in another view -------------------------------------------------------------------------------------------
	const fleetView = { view: "fleet" }, back = { view: "environment" };
	await press("f", 700); await now("to Fleet", fleetView);
	await press("/"); await page.keyboard.type("dmz"); await wait(300);
	await ev(`(document.querySelector('#fleet-strip .ctr[data-issue="security"]').click(), true)`); await wait(300);
	// (a filter may hide the open row and the cursor's: they are read from the rows on show, and must be back when it goes)
	const filtered = { search: "dmz", issue: "security", rows: (n) => n < 29, modes: ["filter"], dimmed: some, dimLabels: () => true, focusLine: () => true, chip: () => true, open: () => true, cursor: () => true };
	await now("a search and a counter", filtered);
	await press("e", 1200); await now("back on the map", { ...back, dimLabels: some, focusLine: (t) => /fleet filter/.test(t ?? ""), chip: () => true, modes: ["filter"] });
	await press("f", 700); await ev(`(document.querySelector("#fleet-reset").click(), true)`); await wait(400);
	await press("e", 1200); await now("reset in Fleet, back on the map", { ...focusOff, search: "", issue: "", rows: 29, open: start.open, cursor: start.cursor });
	done(N.filter);

	await press("i"); await now("I", { dock: "inspector" });
	await press("3", 600); await press("1", 600); await now("two Inspector sections");
	await press("c"); await now("C", { dock: "agent" });
	done(N.dock);

	// ---- site data ---------------------------------------------------------------------------------------------------------------------------
	if (mode === "open") { must(`before: saved, no line (${await draftLine()})`, (await draftLine()) === null); await ev(`(window.__probe.block = true, true)`); }
	await type(`${DRAFT}, edited`); must(`the line says the draft is not saved: ${await draftLine()}`, (await draftLine()) === "draft not saved");
	await now("an edit with no site data", { draft: `${DRAFT}, edited` });
	await ev(`(document.querySelector("#theme").click(), true)`); await wait(500); await now("the theme", { theme: (t) => t !== start.theme });
	for (let i = 0; i < 2; i++) await ev(`(document.querySelector("#theme").click(), true)`);
	await wait(500); await now("the theme round", { theme: start.theme });
	await press("v", 700); await now("V", { band: "collapsed", focusLine: () => true, camera: () => true });
	await press("v", 1500); await now("V again", { band: "shown", focusLine: null, camera: start.camera });
	await ev(`(document.querySelector('#tab-fleet .seg-opt[data-k="linux"]').click(), true)`); await wait(300);
	await now("a segment", { segs: (t) => /linux/.test(t), rows: (n) => n > 0 && n < 29, modes: ["filter"], dimmed: some, dimLabels: some, focusLine: () => true, chip: () => true, open: () => true, cursor: () => true });
	await ev(`(document.querySelector("#fleet-reset").click(), true)`); await wait(400); await now("reset", { ...focusOff, segs: start.segs, rows: 29, open: start.open, cursor: start.cursor });
	if (mode === "open") await ev(`(window.__probe.block = false, true)`);
	await type(DRAFT); await now("the draft as it was", { draft: DRAFT });
	must(`the line after the last edit: ${await draftLine()}`, (await draftLine()) === (mode === "open" ? null : "draft not saved"));
	done(N.storage);

	// ---- the old runner's keyboard chain, on this page (it pressed these keys one after another on one page) --------------------------------
	await press("z"); await now("Z", { bodyClass: (t) => /focus-workspace/.test(t) });
	await press("z", 700); await now("Z again", { bodyClass: start.bodyClass });
	await press("."); await now("motion off", { motion: "off" });
	await press("."); await now("motion on", { motion: "on" });
	await press("j"); await now("J: the cursor on a row", { cursor: (u) => typeof u === "string" });
	await press("x"); await now("X: the row ticked", { ticks: 1, bar: true });
	await press("x"); await now("X again", { ticks: 0, bar: false });
	done(N.keys);

	// ---- failed reads in the middle ----------------------------------------------------------------------------------------------------------
	await compare(); await map("u", 1000);
	await now("Layers on a pair and a lane", { ...layersOn, modes: (m) => J([...m].sort()) === J(["lane", "layers"]), dimmed: some, dimLabels: some, focusLine: (t) => /pulled forward/.test(t ?? "") && /layers on/.test(t ?? "") });
	await read(); const before = await now("a good read");
	const said = () => ev(`({ fleet: document.querySelector("#tab-fleet").textContent, layers: document.querySelector("#s3-layers").textContent, caption: (document.querySelector("#s3-fresh")?.textContent ?? "") + " " + (document.querySelector(".s3-cap, #s3-caption")?.textContent ?? "") + " " + document.querySelector("#s3-summary").textContent, labels: [...document.querySelectorAll("#s3-labels .s3-lbl.vm")].map((e) => e.getAttribute("aria-label")) })`);
	for (const n of [1, 2]) {
		await read(`window.__mock.failGet("/api/view/vms", 502)`); await now(`the fleet read failed (${n})`, { note: (t) => /^errorCould not load the VM list/.test(t ?? "") }); // (fw2 M6: the table says it whoever read)
		const t = await said();
		must(`failed (${n}): nothing says empty: ${t.fleet.slice(0, 200)}`, !/empty list|No VM|0\/0/.test(t.fleet));
		must(`failed (${n}): the map says how old its data is: ${t.caption.slice(0, 200)}`, /could not refresh/.test(t.caption));
		must(`failed (${n}): the comparison is unverified: ${t.layers.slice(0, 300)}`, /comparison unverified/.test(t.layers));
	}
	await job(`window.__mock.failGet("/api/view/vms", 0)`); await now("the fleet read is good again", { ...before });
	must("no word of the failure stays", !/unverified/.test((await said()).layers));
	done(N.fleet);

	await ev(`(document.querySelector('#fleet-strip .ctr[data-issue="security"]').click(), true)`); await wait(400);
	const f0 = await now("a counter's filter on top", { issue: "security", rows: (n) => n > 0 && n < 29, modes: (m) => m.includes("filter") && m.length === 3, dimmed: some, dimLabels: some, focusLine: () => true, chip: () => true, open: () => true, cursor: () => true });
	for (const n of [1, 2]) {
		await read(`window.__mock.failGet("/api/view/inventory", 502)`);
		const s = await now(`the inventory read failed (${n})`, { rows: 0, counters: (t) => /^—(,—)*$/.test(t), note: (t) => /did not load/.test(t ?? ""), unread: (t) => /not read/.test(t ?? ""), modes: (m) => J([...m].sort()) === J(["lane", "layers"]), dimmed: some, dimLabels: some, focusLine: (t) => /cannot tell/.test(t ?? ""), chip: () => true, open: () => true, cursor: () => true });
		const t = await said();
		must(`inventory failed (${n}): the table cannot tell`, /cannot tell/.test(t.fleet) && !/No VM matches/.test(t.fleet) && s.running === f0.running);
		must(`inventory failed (${n}): no clean bill in the summary: ${t.caption.slice(0, 300)}`, !/no (other )?VM needs attention/i.test(t.caption) && /Guest faults unknown/.test(t.caption));
		must(`inventory failed (${n}): every guest's label says that its faults are unknown: ${J(t.labels.filter((x) => !/faults unknown/.test(x) || /no issue/.test(x)).slice(0, 3))}`, t.labels.length === 29 && t.labels.every((x) => /faults unknown/.test(x) && !/no issue/.test(x)));
	}
	await read(`window.__mock.failGet("/api/view/inventory", 0)`); await now("the inventory is good again", { ...f0 });
	done(N.inventory);

	await ev(`(document.querySelector("#fleet-reset").click(), true)`); await wait(400); await now("reset", { ...before });
	await map("Escape", 1000); await now("Esc: the lane", { ...layersOn, dimmed: 0, dimLabels: 0 });
	await map("Escape"); await now("Esc: Layers", { ...focusOff, layers: null, layersPanel: false });
	done(N.unwind);

	// ---- the scene left and entered again, ten times ----------------------------------------------------------------------------------------
	const tally = async () => { await cdp.send("HeapProfiler.collectGarbage"); const m = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value])); return { ...(await ev(`({ ctx: window.__probe.ctx, observers: window.__probe.observers, intervals: window.__probe.intervals() })`)), listeners: m.JSEventListeners, nodes: m.Nodes }; };
	// (each view builds its own controls on its first visit: one round first, then the mark, so only growth counts)
	for (const [, k] of VIEWS) { await press(k, 500); await press("e", 700); }
	await now("one round of the views");
	await ev(`window.__probe.mark()`); const t0 = await tally();
	const away = [];
	for (const [v, k] of VIEWS) {
		await press(k, 700);
		const a = await ev(`({ view: document.body.dataset.tab, drawn: window.__mock.sceneStats().drawn, stats: window.__mock.apiCount("/api/view/vm-stats"), iv: window.__probe.intervals() })`);
		await wait(2500);
		const z = await ev(`({ drawn: window.__mock.sceneStats().drawn, stats: window.__mock.apiCount("/api/view/vm-stats") })`);
		away.push({ v, ok: a.view === v && z.drawn === a.drawn && z.stats === a.stats && a.iv !== t0.intervals, a, z });
		await press("e", 900);
		await now(`back from ${v}`);
	}
	must(`away: ${J(away.filter((x) => !x.ok).slice(0, 2))}`, away.every((x) => x.ok));
	done(N.away);
	const t1 = await tally(), grown = await ev(`window.__probe.grown()`), doubled = await ev(`window.__probe.doubled.slice(0, 20)`);
	check(N.growth, !grown.length && t1.ctx === t0.ctx && t1.ctx === 1 && t1.observers === t0.observers && t1.intervals === t0.intervals && doubled.length === 0, J({ grown: grown.slice(0, 6), before: t0, after: t1, doubled }));
	check(N.heap, t1.listeners <= t0.listeners + 8 && t1.nodes <= t0.nodes + 60, J({ before: [t0.listeners, t0.nodes], after: [t1.listeners, t1.nodes] }));

	const quiet1 = await minute();
	check(N.rate, quiet1.n <= quiet0.n + 2 && quiet1.n <= 30 && quiet1.n > 0, J({ start: quiet0, end: quiet1 }));
	const { cursor } = last; last = { ...start, cursor }; await now("the end"); // (the keyboard cursor stays on its row, by design)
	done(N.end);
	const kept = mode === "open" ? await ev(`Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]))`) : null;
	if (kept) {
		const f = JSON.parse(kept["vmh-fleet"] ?? "{}");
		check(N.stored, !f.q && !f.issue && f.os === "all" && f.power === "all" && (kept["vmh-env-band"] ?? J("shown")) === J("shown") && (kept["vmh-focus"] ?? "false") === "false" && (kept["vmh-drafts"] ?? "").includes(DRAFT) && !(kept["vmh-drafts"] ?? "").includes("edited"), J(kept));
	} else {
		const line = await draftLine(); // (that nothing IS stored needs no check: both storages throw)
		check(N.stored, line === "draft not saved", J({ line }));
	}
	check(N.quiet, problems.length === 0 && (await ev(`window.__probe.rejections`)) === 0, problems.join(" | "));
});
