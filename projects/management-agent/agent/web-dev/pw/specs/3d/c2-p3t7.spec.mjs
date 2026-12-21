// c2-p3t7.spec.mjs: CATCH-UP 2 (integration 1, integ/p3-1): scene3d-test.mjs's Atlas P3 Task 7 block, "Layers and Compare" (lines
// 1106-1572 at integ/p3-1), added by Task 7 (4f3e60c, 29ccc14, 568a03a, e03e438, e5d9a2b, 24d5950) and its fix rounds
// (b91a5f8, 491db93, cc1a8a4) after the port's parity base 3d14cd2.
//
// Ported verbatim (generated from the old block, then checked by hand): the same expressions in the same order. The block is one chain
// of dependent checks (the primary A, the comparison X and the pair B carry from check to check, and each step leaves the state the
// next reads), so its main part is ONE test (PORTING.md rule 3). It is split only at its own fresh loads: the WebGL-failure table and
// the T6-B budget each start with a go() of their own and are tests of their own. Every wait is the old runner's and is KEPT (each is
// a separation's 620 ms, a held reply's 12 s, the 10 s pair-change spacing, a vm-stats tick, a frame count over 5 s, or the settle the
// next read depends on); settle() is the runner's own poll. s3.go waits for the first frame and then the runner's settle.
// Mapping: key/click/send are the runner's (p4s3: the key then 150 ms; a CDP press and release then 250 ms; raw CDP, so the 200 % zoom
// step keeps its device scale of 2); Emulation.setEmulatedMedia is page.emulateMedia; labelCensus is p4s3's. The failure-only line
// "P3 T7: a comparison guest was picked for the identity checks" (printed only when no pair was picked) is not declared.
//
// The narrow loop's three checks run at five sizes and are declared once per variant (15 names).
import { test, mockChecks } from "../../lib/s3.mjs";
import { p4s3 } from "./p4-helpers.mjs";

/** The block's helpers (verbatim), over one test's page. */
function t7(s3, p) {
	const { ev, wait } = s3;
	const J7 = (x) => JSON.stringify(x);
	// CIEDE2000 between two sRGB colours (ruling T7-C's measure), and "rgb(r, g, b)" from getComputedStyle as [r, g, b]
	const rgbOf = (str) => (String(str).match(/[0-9.]+/g) ?? []).slice(0, 3).map(Number);
	const ciede2000 = (p, q) => {
		const lab = ([R, G, B]) => { const li = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; const [r, g, b] = [R, G, B].map(li);
			const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
			const X = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), Y = f(0.2126 * r + 0.7152 * g + 0.0722 * b), Z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
			return [116 * Y - 16, 500 * (X - Y), 200 * (Y - Z)]; };
		const [L1, a1, b1] = lab(p), [L2, a2, b2] = lab(q), rad = Math.PI / 180;
		const Cm = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2, G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)));
		const a1p = a1 * (1 + G), a2p = a2 * (1 + G), C1 = Math.hypot(a1p, b1), C2 = Math.hypot(a2p, b2);
		const h1 = (Math.atan2(b1, a1p) / rad + 360) % 360, h2 = (Math.atan2(b2, a2p) / rad + 360) % 360;
		let dh = h2 - h1; if (C1 * C2 === 0) dh = 0; else if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
		const dL = L2 - L1, dC = C2 - C1, dH = 2 * Math.sqrt(C1 * C2) * Math.sin(dh * rad / 2), Lm = (L1 + L2) / 2, Cmp = (C1 + C2) / 2;
		let hm = h1 + h2; if (C1 * C2 !== 0) hm = Math.abs(h1 - h2) <= 180 ? hm / 2 : h1 + h2 < 360 ? (hm + 360) / 2 : (hm - 360) / 2;
		const T = 1 - 0.17 * Math.cos((hm - 30) * rad) + 0.24 * Math.cos(2 * hm * rad) + 0.32 * Math.cos((3 * hm + 6) * rad) - 0.2 * Math.cos((4 * hm - 63) * rad);
		const SL = 1 + 0.015 * (Lm - 50) ** 2 / Math.sqrt(20 + (Lm - 50) ** 2), SC = 1 + 0.045 * Cmp, SH = 1 + 0.015 * Cmp * T;
		const RT = -2 * Math.sqrt(Cmp ** 7 / (Cmp ** 7 + 25 ** 7)) * Math.sin(60 * Math.exp(-(((hm - 275) / 25) ** 2)) * rad);
		return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH)); };
	const LS = async () => JSON.parse(await ev(`JSON.stringify((() => { const s = window.__mock.sceneStats?.() ?? {}, p = document.querySelector("#s3-layers");
		const rd = (sel) => [...document.querySelectorAll(sel)].map((e) => ({ plate: e.closest("[data-plate]")?.dataset.plate ?? null, uuid: e.dataset.uuid, role: e.dataset.role, state: e.dataset.state, at: e.dataset.at, mapAt: e.dataset.mapAt, text: e.dataset.reading,
			times: e.querySelector(".times") && !e.querySelector(".times").hidden ? e.querySelector(".times").textContent : "" }));
		return { L: s.layers ?? null, camera: s.camera?.matrix ?? null, blocks: (s.blocks ?? []).map((b) => [b.key, b.pose, b.at]), drawn: s.drawn ?? null, sel: window.__mock.selection?.() ?? null, st: window.__mock.layersState?.() ?? null,
			panel: p ? { hidden: p.hidden, mode: p.dataset.mode ?? null, title: p.querySelector("#s3-layers-title")?.textContent ?? null, note: p.querySelector(".s3-lnote")?.textContent ?? null, status: [...p.querySelectorAll("#s3-layers-status li")].map((l) => l.textContent),
				platesHidden: p.querySelector("#s3-layers-plates")?.hidden ?? null, tableHidden: p.querySelector("#s3-layers-table")?.hidden ?? null, retry: p.querySelector("#s3-layers-retry") ? !p.querySelector("#s3-layers-retry").hidden : null } : null,
			plates: rd("#s3-layers-plates .s3-lr"), table: rd("#s3-layers-table .s3-lr"), btn: document.querySelector("#s3-layers-btn")?.getAttribute("aria-pressed") ?? null }; })())`));
	const hm = (ms) => new Date(Number(ms)).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
	const uuidOf = async (n) => ev(`(window.__mock.sceneStats?.()?.blocks ?? []).find((b) => b.name === ${J7(n)})?.uuid ?? null`);
	const variant = (u, v) => ev(`(${v === null ? `delete window.__mock.layersVariant.by[${J7(u)}]` : `window.__mock.layersVariant.by[${J7(u)}] = ${J7(v)}`}, true)`);
	const retry = async (ms = 1800) => { await ev(`window.__mock.layersRetry()`); await wait(ms); };
	const reread = async (ms = 2500) => { await ev(`(document.dispatchEvent(new Event("vmh:refresh")), true)`); await wait(ms); };
	const inspT = () => ev(`document.querySelector("#insp-dock #inspector #insp-title")?.textContent ?? null`);
	const rowAt = async (skip) => JSON.parse(await ev(`JSON.stringify((() => { const sc = document.querySelector("#fleet-scroll")?.getBoundingClientRect(); const skip = ${J7(skip)};
		const tr = [...document.querySelectorAll("#fleet-body tr.vrow")].find((t) => { const r = t.getBoundingClientRect(); return t.dataset.uuid && !skip.includes(t.dataset.uuid) && sc && r.top >= sc.top + 30 && r.bottom <= sc.bottom - 4 && r.height > 0; });
		if (!tr) return null; const r = tr.querySelector("td:nth-child(3)")?.getBoundingClientRect() ?? tr.getBoundingClientRect(); return { uuid: tr.dataset.uuid, name: tr.dataset.vm, x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 }; })())`));
	// (fix round 1, I2: pair changes are coalesced into one trailing read, at most one every 10 s, so a check waits for the read of the
	// pair now open instead of a fixed time) → true once the open pair's answer (or its failure) is in, false after `max` ms
	const settle = async (max = 14_000) => { const t0 = Date.now(); while (Date.now() - t0 < max) {
		if (await ev(`(() => { const s = window.__mock.layersState?.(); if (!s?.open || !s.pair) return true; return s.token !== null && (s.ok === false || (s.uuids.includes(s.pair.a) && (!s.pair.b || s.uuids.includes(s.pair.b)))); })()`)) return true;
		await wait(250); } return false; };
	const pickRow = async (skip, o = {}) => { await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250); const r = await rowAt(skip); if (r) await p.click(r.x, r.y); if (o.settle !== false) await settle(); return r; };
	const rowRect = (u) => ev(`(() => { const t = document.querySelector(\`#fleet-body tr.vrow[data-uuid="${u}"] td:nth-child(3)\`)?.getBoundingClientRect(); return t ? { x: t.left + Math.min(40, t.width / 2), y: t.top + t.height / 2 } : null; })()`);
	return { J7, rgbOf, ciede2000, LS, hm, uuidOf, variant, retry, reread, inspT, rowAt, settle, pickRow, rowRect };
}

test("P3 T7: Layers and Compare (the main chain: plates, states, Compare, identity, narrow fallback, pick listeners, Esc, motion, colour roles)", mockChecks(
	"P3 T7: key Y on the map opens Layers on the selected guest by its uuid: four plates, drawn (plates mode at full height, 1440x900), the button pressed, 'an abstraction, not physical placement'",
	"P3 T7 (P3-4): the plates separate over 620 ms on the motion easing, once, and then stand still",
	"P3 T7 (009-01): each plate shows its reading, 'N of 60 min' and its time and age; 'plate: HH:MM · map: HH:MM' exactly when the map's reading is from another minute",
	"P3 T7 (009-01): with the map's reading from another minute, every plate says 'plate: HH:MM · map: HH:MM' (each its own time)",
	"P3 T7 (R9-F): opening Layers moved no guest and not the camera (block positions and the camera matrix equal)",
	"P3 T7 (R9-C): with Layers open no block is dimmed and no fault guest's label is folded or hidden",
	"P3 T7 (fix round 1, M6): Layers open at rest draws no frame of its own: over 5 s under reduced motion, open draws at most one frame more than the same window with Layers closed",
	"P3 T7 (009-01): a measured 0 shows '0' with its unit (CPU '0 %', network 'rx 0 B/s · tx 0 B/s'), never 'no samples' or 'not read'",
	"P3 T7 (009-01): a failed read says 'not read · try again · last read HH:MM' with a try-again button, and keeps the last good readings (never empty or 0)",
	"P3 T7: 'try again' reads the plates again at once and the readings come back",
	"P3 T7 (009-01, ruling T6-N): an empty series reads 'no samples in this window' on a running guest and 'history not collected' on a sandbox (the collector skips it); worded apart from 'not read · try again'",
	"P3 T7 (009-02): 'Compare with…' starts a pick (the button pressed, the words say how and that Esc cancels)",
	"P3 T7 (009-02): 'Compare with…' then a fleet table click: that guest is the comparison (by uuid), and the selection, Inspector, camera, table scroll and Agent draft are unchanged",
	"P3 T7 (R9-F): the primary trace is solid and the comparison dashed on every plate (as painted)",
	"P3 T7 (R9-F): opening Compare moved no guest and not the camera",
	"P3 T7 (fix round 1, M4): picking the guest that is already the comparison leaves the pair as it was and announces no 'Comparing …'",
	"P3 T7 (R9-B): Esc cancels the pick (the chain's first step) even from the fleet table: no pick, the pair and the selection kept",
	"P3 T7 (fix round 1, M2): with a pick pending, Esc in the command palette closes the palette and the pick stays pending",
	"P3 T7 (fix round 1, M2): with a pick pending, Esc in the composer is the composer's: the chain does not run and the pick stays pending",
	"P3 T7 (009-02): with a pick pending, j then Enter picks the fleet table's cursor row by keyboard (by uuid); the selection and the Inspector unchanged",
	"P3 T7 (R9-B): a pending pick ends when the band collapses (no pick mode left on the page), the pair kept",
	"P3 T7 (review focus 2): a reply for the older pair arriving after the newer pair's is ignored: the plates hold the newer comparison's readings",
	"P3 T7 (009-02): two guests named alike are compared by uuid: the pair holds both uuids, each reading carries its own, and the title tells them apart by uuid",
	"P3 T7 (R9-B): a rename with the same uuid keeps the pair and shows the new name",
	"P3 T7 (R9-B): a failed fleet read shows 'inventory not read · comparison unverified' and keeps the plates and the pair",
	"P3 T7 (R9-B): a guest removed on a GOOD fleet read ends the comparison: 'Guest no longer in current inventory', the primary alone",
	"P3 T7 (009-06): before the narrow checks, at 1440x900 full height, Layers is in plates mode (so the fallback below is a change of mode) and a click on a shown plate picks it (the control for the hidden-plate check)",
	"P3 T7 (fix round 1, M3): with the fleet table not shown (full height), Enter on the page picks nothing: the pick stays pending and the pair is unchanged",
	"P3 T7 (fix round 1, M1): when the plates give way to the table, the focus on a plate's reading moves to that plate's table row (not lost to the page)",
	"P3 T7 (fix round 1, I4, R9-C): with the Layers box over an urgent guest's label and block (default band), the label is placed outside the box, shown, on top at its centre, with a leader",
	"P3 T7 (fix round 2, Minors 3 and 4): statsYield counts Layers reads (ten quick 'try again' presses leave 2 or 3 vm-stats ticks to skip, not one) and is capped at 3 (not ten)",
	"P3 T7 (ruling T7-E): once a pick ends (Compare with… again), the capture listeners are gone: a fleet row click selects that guest as usual, no comparison taken",
	"P3 T7 (ruling T7-E, fix round 2 Important 1): the pick's capture-phase listeners (pickCapture, pickKeyCapture) are added when a pick starts and REMOVED when it ends: one of each while pending, none after the button, Esc and a choice (a document listener spy)",
	"P3 T7 (R9-F): Esc on the map closes Layers (a step of the one chain); closing moved no guest and not the camera; the plates are gone",
	"P3 T7 (fix round 1, M5): a reduced-motion switch during the 620 ms separation jumps to the final state (no tween left to play)",
	"P3 T7 (P3-4): under reduced motion the plates show their final state at once (no separation played)",
	"P3 T7 (rulings T7-C, T7-G): in Atlas, light and dark the comparison colour is at least ΔE2000 20 from every role colour (accent, warning, error, live, info, flow-control) and every lane, and every lane at least 20 from every role colour and every other lane",
	"P3 T7 (009-06): at 1120x768 with the dock open (full height) the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)",
	"P3 T7 (009-06): at 1120x768 with the dock open (full height) each of the table's four rows, focused, is whole on screen inside the Layers box and the stage",
	"P3 T7 (R9-F): at 1120x768 with the dock open (full height) the hidden plates take no click or hover (no pick lands on a \"layers:\" key)",
	"P3 T7 (009-06): at 200 % zoom (1440x900 at a device scale of 2) (full height) the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)",
	"P3 T7 (009-06): at 200 % zoom (1440x900 at a device scale of 2) (full height) each of the table's four rows, focused, is whole on screen inside the Layers box and the stage",
	"P3 T7 (R9-F): at 200 % zoom (1440x900 at a device scale of 2) (full height) the hidden plates take no click or hover (no pick lands on a \"layers:\" key)",
	"P3 T7 (009-06): at 1120x768 with the dock open (the band shown) the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)",
	"P3 T7 (009-06): at 1120x768 with the dock open (the band shown) each of the table's four rows, focused, is whole on screen inside the Layers box and the stage",
	"P3 T7 (R9-F): at 1120x768 with the dock open (the band shown) the hidden plates take no click or hover (no pick lands on a \"layers:\" key)",
	"P3 T7 (009-06): at 200 % zoom (1440x900 at a device scale of 2) (the band shown) the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)",
	"P3 T7 (009-06): at 200 % zoom (1440x900 at a device scale of 2) (the band shown) each of the table's four rows, focused, is whole on screen inside the Layers box and the stage",
	"P3 T7 (R9-F): at 200 % zoom (1440x900 at a device scale of 2) (the band shown) the hidden plates take no click or hover (no pick lands on a \"layers:\" key)",
	"P3 T7 (009-06): at 1440x900 (the band shown) the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)",
	"P3 T7 (009-06): at 1440x900 (the band shown) each of the table's four rows, focused, is whole on screen inside the Layers box and the stage",
	"P3 T7 (R9-F): at 1440x900 (the band shown) the hidden plates take no click or hover (no pick lands on a \"layers:\" key)"), async ({ s3, page, problems, check }) => {
	test.setTimeout(420_000);
	const p = p4s3(s3), { ev, wait } = s3;
	const { J7, rgbOf, ciede2000, LS, hm, uuidOf, variant, retry, reread, inspT, rowAt, settle, pickRow, rowRect } = t7(s3, p);
	// (a fresh load; the fixture's state as the earlier sections left it is not relied on)
	await s3.go("#theme=dark&tab=environment", 1500);
	await ev(`(localStorage.removeItem("vmh-fleet"), localStorage.removeItem("vmh-env-band"), true)`);
	await s3.go("#theme=dark&tab=environment", 4500);
	// (fix round 2, Important 1: ruling T7-E's listener lifetime, proved) a spy on document.add/removeEventListener counts the two pick
	// handlers by name, capture phase only: added when a pick starts, removed when it ends by any route, so the count returns to zero
	await ev(`(() => { const c = window.__lspy = { adds: 0, pickCapture: 0, pickKeyCapture: 0 }; const add = document.addEventListener, rem = document.removeEventListener;
		const cap = (o) => o === true || Boolean(o && o.capture);
		document.addEventListener = function (t, f, o) { if (f && f.name in c && f.name !== "adds" && cap(o)) { c[f.name]++; c.adds++; } return add.call(this, t, f, o); };
		document.removeEventListener = function (t, f, o) { if (f && f.name in c && f.name !== "adds" && cap(o)) c[f.name]--; return rem.call(this, t, f, o); };
		return true; })()`);
	const spy = async () => JSON.parse(await ev(`JSON.stringify(window.__lspy ?? null)`));
	// The primary: the first running guest the map has read vm-stats for (one guest per 10 s tick), so its plates can be checked
	// against the map's own reading ("plate: HH:MM · map: HH:MM"); web-01 when none was read within 40 s.
	let A = null;
	for (let i = 0; i < 40 && !A; i++) { A = await ev(`(() => { const s = window.__mock.sceneStats?.() ?? {}; const b = (s.blocks ?? []).find((x) => x.uuid && (s.cached ?? []).includes(x.key) && !/^sbx-/.test(x.name)); return b?.uuid ?? null; })()`); if (!A) await wait(1000); }
	A ??= await uuidOf("web-01");
	const nameA = await ev(`(window.__mock.sceneStats?.()?.blocks ?? []).find((b) => b.uuid === ${J7(A)})?.name ?? null`);
	await ev(`(window.__mock.select({ uuid: ${J7(A)}, name: ${J7(nameA)} }), true)`); await wait(400);
	await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(1800);
	const before = await LS();
	await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await p.key("y"); await wait(1600);
	const o1 = await LS();
	check("P3 T7: key Y on the map opens Layers on the selected guest by its uuid: four plates, drawn (plates mode at full height, 1440x900), the button pressed, 'an abstraction, not physical placement'",
		o1.L?.open === true && o1.L.pair?.a === A && o1.L.pair?.b === null && o1.L.mode === "plates" && o1.L.look?.shown === true && o1.L.look?.keys?.length === 4 && o1.panel?.hidden === false && o1.panel.platesHidden === false && o1.panel.tableHidden === true
		&& o1.panel.note === "an abstraction, not physical placement" && o1.btn === "true" && o1.L.rects?.every((r) => r && r.x1 - r.x0 >= 140), J7({ L: o1.L && { ...o1.L, traces: undefined }, panel: o1.panel, btn: o1.btn }));
	check("P3 T7 (P3-4): the plates separate over 620 ms on the motion easing, once, and then stand still",
		o1.L?.look?.plays === 1 && o1.L.look.lastMs >= 600 && o1.L.look.lastMs <= 1300 && o1.L.look.animating === false && o1.L.look.k === 1, J7(o1.L?.look));
	{
		const pr = o1.plates.filter((r) => r.role === "primary");
		const fmt = /^.+ · \d+ of 60 min · \d\d:\d\d, (under 1|\d+) min old/;
		const timesOk = pr.every((r) => (r.mapAt && hm(r.mapAt) !== hm(r.at) ? r.times === `plate: ${hm(r.at)} · map: ${hm(r.mapAt)}` : r.times === ""));
		check("P3 T7 (009-01): each plate shows its reading, 'N of 60 min' and its time and age; 'plate: HH:MM · map: HH:MM' exactly when the map's reading is from another minute",
			pr.length === 4 && J7(pr.map((r) => r.plate)) === J7(["cpu", "mem", "net", "disk"]) && pr.every((r) => r.uuid === A && r.state === "ok" && fmt.test(r.text)) && timesOk, J7(pr.map((r) => [r.plate, r.text, r.times, r.mapAt ? hm(r.mapAt) : null])));
	}
	{ // the map's own reading from another minute: the clock moved on two minutes, the plates read again (their newest sample is now),
		// while the map's vm-stats sample keeps its time: the plate says both times, and neither is substituted for the other
		await ev(`window.__mock.shiftClock(125000)`); await retry();
		const t2 = await LS(), pr = t2.plates.filter((r) => r.role === "primary");
		check("P3 T7 (009-01): with the map's reading from another minute, every plate says 'plate: HH:MM · map: HH:MM' (each its own time)",
			pr.length === 4 && pr.every((r) => r.mapAt && hm(r.mapAt) !== hm(r.at) && r.times === `plate: ${hm(r.at)} · map: ${hm(r.mapAt)}` && r.text.endsWith(r.times)), J7(pr.map((r) => [r.plate, r.times, r.mapAt ? hm(r.mapAt) : null])));
		await ev(`window.__mock.shiftClock(-125000)`); await retry();
	}
	check("P3 T7 (R9-F): opening Layers moved no guest and not the camera (block positions and the camera matrix equal)", J7(before.blocks) === J7(o1.blocks) && J7(before.camera) === J7(o1.camera) && Array.isArray(o1.camera), J7({ blocks: J7(before.blocks) === J7(o1.blocks), cam: J7(before.camera) === J7(o1.camera) }));
	{ // (R9-C) Layers dims nothing and hides no urgent guest: with the plates and their readings on the stage, every fault guest's label shows
		const c = await p.labelCensus();
		check("P3 T7 (R9-C): with Layers open no block is dimmed and no fault guest's label is folded or hidden", c.faults > 0 && c.faultsFolded.length === 0 && c.faultsHidden.length === 0
			&& (await ev(`(window.__mock.sceneStats()?.blocks ?? []).every((b) => !b.look?.dim)`)) === true, J7(c));
	}
	await s3.shot("p3t7-layers-plates");
	{ // at rest: the separation done, the plates draw no frame of their own: the 1 s clock that refreshes their ages draws nothing (under
		// reduced motion, no particles; the map's own data redraws, a vm-stats answer or a guard sweep, may add one or two in 5 s)
		await page.emulateMedia({ reducedMotion: "reduce" }); await wait(1200);
		// (fix round 1, M6: the same 5 s window with Layers CLOSED is the baseline; open may draw at most one frame more)
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await p.key("y"); await wait(1500);
		const c0d = (await LS()).drawn; await wait(5000); const c1d = (await LS()).drawn;
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await p.key("y"); await wait(1500);
		const d0 = (await LS()).drawn; await wait(5000); const d1 = (await LS()).drawn;
		check("P3 T7 (fix round 1, M6): Layers open at rest draws no frame of its own: over 5 s under reduced motion, open draws at most one frame more than the same window with Layers closed",
			typeof d0 === "number" && typeof c0d === "number" && (await LS()).L?.open === true && d1 - d0 <= c1d - c0d + 1, J7({ closed: c1d - c0d, open: d1 - d0 }));
		await page.emulateMedia({ reducedMotion: null }); await wait(300);
	}
	// -- the states worded apart (009-01): a measured 0, a failed read, an empty series on a running guest and on a sandbox ------------
	await variant(A, "zero"); await retry();
	const z = await LS();
	const zc = z.plates.find((r) => r.plate === "cpu" && r.role === "primary"), zn = z.plates.find((r) => r.plate === "net" && r.role === "primary");
	check("P3 T7 (009-01): a measured 0 shows '0' with its unit (CPU '0 %', network 'rx 0 B/s · tx 0 B/s'), never 'no samples' or 'not read'",
		/^0 % · 60 of 60 min/.test(zc?.text ?? "") && /^rx 0 B\/s · tx 0 B\/s · 60 of 60 min/.test(zn?.text ?? "") && zc?.state === "ok", J7([zc?.text, zn?.text]));
	await variant(A, null); await retry();
	const lastGoodAt = (await LS()).st?.lastGoodAt ?? null;
	await variant(A, "error"); await retry();
	const e1 = await LS();
	const ec = e1.plates.find((r) => r.plate === "cpu" && r.role === "primary");
	check("P3 T7 (009-01): a failed read says 'not read · try again · last read HH:MM' with a try-again button, and keeps the last good readings (never empty or 0)",
		e1.panel?.status.includes(`not read · try again · last read ${hm(lastGoodAt)}`) && e1.panel.retry === true && ec?.state === "ok" && /last read \d\d:\d\d/.test(ec?.text ?? ""), J7({ status: e1.panel?.status, retry: e1.panel?.retry, cpu: ec }));
	await variant(A, null);
	const reads0 = e1.st?.reads ?? 0;
	await ev(`(document.querySelector("#s3-layers-retry")?.click(), true)`); await wait(1800);
	const e2 = await LS();
	check("P3 T7: 'try again' reads the plates again at once and the readings come back", (e2.st?.reads ?? 0) === reads0 + 1 && !e2.panel?.status.some((t) => /not read/.test(t)) && e2.panel?.retry === false, J7({ reads: [reads0, e2.st?.reads], status: e2.panel?.status }));
	await variant(A, "uncollected"); await retry();
	const u1 = await LS();
	const uc = u1.plates.find((r) => r.plate === "cpu" && r.role === "primary");
	await variant(A, null);
	const S1 = await uuidOf("sbx-alpha-01");
	await variant(S1, "uncollected");
	await ev(`(window.__mock.select({ uuid: ${J7(S1)}, name: "sbx-alpha-01" }), true)`); await wait(1800);
	const u2 = await LS();
	const sc = u2.plates.find((r) => r.plate === "cpu" && r.role === "primary");
	await variant(S1, null);
	check("P3 T7 (009-01, ruling T6-N): an empty series reads 'no samples in this window' on a running guest and 'history not collected' on a sandbox (the collector skips it); worded apart from 'not read · try again'",
		uc?.state === "empty" && uc.text === "no samples in this window" && u2.L?.pair?.a === S1 && sc?.state === "empty" && sc.text === "history not collected" && ec?.text !== uc?.text, J7({ running: uc, sandbox: sc, pair: u2.L?.pair }));
	// -- Compare (009-02): the pick from the fleet table changes nothing else --------------------------------------------------------
	await ev(`(window.__mock.select({ uuid: ${J7(A)}, name: ${J7(nameA)} }), true)`); await wait(600);
	await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(1800); // (the band back above the fleet table)
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "a draft the pick must not touch"; p.dispatchEvent(new Event("input", { bubbles: true })); const s = document.querySelector("#fleet-scroll"); s.scrollTop = 40; return true; })()`); await wait(400);
	const c0 = await LS(); const insp0 = await inspT(), draft0 = await ev(`document.querySelector("#prompt")?.value`), scroll0 = await ev(`document.querySelector("#fleet-scroll")?.scrollTop`);
	await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(300);
	const pk = await LS();
	const X = await rowAt([A]);
	if (X) await p.click(X.x, X.y);
	await wait(1800); await settle();
	const c1 = await LS(); const insp1 = await inspT(), draft1 = await ev(`document.querySelector("#prompt")?.value`), scroll1 = await ev(`document.querySelector("#fleet-scroll")?.scrollTop`);
	check("P3 T7 (009-02): 'Compare with…' starts a pick (the button pressed, the words say how and that Esc cancels)", pk.L?.pick === true && pk.panel?.status.some((t) => /pick a guest to compare with.*Esc cancels/.test(t)), J7(pk.panel?.status));
	check("P3 T7 (009-02): 'Compare with…' then a fleet table click: that guest is the comparison (by uuid), and the selection, Inspector, camera, table scroll and Agent draft are unchanged",
		X !== null && c1.L?.pair?.a === A && c1.L.pair.b === X.uuid && c1.L.pick === false && J7(c1.sel) === J7(c0.sel) && insp1 === insp0 && J7(c1.camera) === J7(c0.camera) && scroll1 === scroll0 && draft1 === draft0 && draft0 === "a draft the pick must not touch"
		&& c1.table.some((r) => r.role === "comparison" && r.uuid === X.uuid),
		J7({ X, pair: c1.L?.pair, sel: [c0.sel, c1.sel], insp: [insp0, insp1], cam: J7(c1.camera) === J7(c0.camera), scroll: [scroll0, scroll1], draft: [draft0, draft1] }));
	check("P3 T7 (R9-F): the primary trace is solid and the comparison dashed on every plate (as painted)",
		c1.L?.traces?.length === 4 && c1.L.traces.every((p) => p.traces.find((t) => t.role === "primary")?.dash.length === 0 && (p.traces.find((t) => t.role === "comparison")?.dash.length ?? 0) > 0), J7(c1.L?.traces?.map((p) => p.traces.map((t) => [t.role, t.dash]))));
	check("P3 T7 (R9-F): opening Compare moved no guest and not the camera", J7(c0.blocks) === J7(c1.blocks) && J7(c0.camera) === J7(c1.camera));
	await s3.shot("p3t7-compare-table");
	if (X) { // fix round 1, M4: picking the guest that is already the comparison changes nothing and announces nothing
		await ev(`(document.querySelector("#s3-live").textContent = "", document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
		const xr = await rowRect(X.uuid); if (xr) await p.click(xr.x, xr.y); await wait(600);
		const m4 = { live: await ev(`document.querySelector("#s3-live")?.textContent ?? ""`), L: (await LS()).L };
		check("P3 T7 (fix round 1, M4): picking the guest that is already the comparison leaves the pair as it was and announces no 'Comparing …'",
			xr !== null && m4.L?.pair?.b === X.uuid && m4.L.pick === false && !/^Comparing/.test(m4.live), J7({ live: m4.live, pair: m4.L?.pair }));
	}
	{ // Esc cancels a pending pick, even with the focus in the fleet table; the selection is not cleared and Layers stays
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200);
		await ev(`(document.querySelector("#fleet-body tr.vrow")?.focus(), true)`); await p.key("Escape"); await wait(400);
		const k1 = await LS();
		check("P3 T7 (R9-B): Esc cancels the pick (the chain's first step) even from the fleet table: no pick, the pair and the selection kept", k1.L?.pick === false && k1.L.open === true && J7(k1.L.pair) === J7(c1.L.pair) && J7(k1.sel) === J7(c0.sel), J7({ pick: k1.L?.pick, pair: k1.L?.pair, sel: k1.sel }));
	}
	{ // fix round 1, M2: Esc inside the command palette closes the palette and leaves the pending pick alone (the capture-phase Esc runs
		// the chain only outside the palette, an open dialog and the composer, and never stops the key there)
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200);
		await ev(`(document.querySelector("#palette-btn")?.click(), true)`); await wait(400);
		const pal0 = await ev(`document.querySelector("#palette") ? !document.querySelector("#palette").hidden : null`), inPal = await ev(`Boolean(document.activeElement?.closest?.("#palette"))`);
		await p.key("Escape"); await wait(400);
		const pal1 = await ev(`document.querySelector("#palette") ? !document.querySelector("#palette").hidden : null`), m2 = (await LS()).L;
		check("P3 T7 (fix round 1, M2): with a pick pending, Esc in the command palette closes the palette and the pick stays pending",
			pal0 === true && inPal === true && pal1 === false && m2?.pick === true, J7({ open: [pal0, pal1], inPal, pick: m2?.pick }));
		// …and Esc in the composer (the Agent dock's field) is the composer's own too: the pick stays pending
		await ev(`(document.querySelector("#prompt")?.focus(), true)`); await p.key("Escape"); await wait(300);
		const m2c = (await LS()).L;
		check("P3 T7 (fix round 1, M2): with a pick pending, Esc in the composer is the composer's: the chain does not run and the pick stays pending",
			m2c?.pick === true, J7({ pick: m2c?.pick }));
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
	}
	{ // a pick by keyboard: with a pick pending, j moves the fleet table's cursor and Enter picks that row; nothing else changes
		const q0 = await LS(), ins0 = await inspT();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.activeElement?.blur?.(), true)`); await wait(250);
		let cur = null;
		for (let i = 0; i < 8; i++) { await p.key("j"); await wait(150); cur = await ev(`document.querySelector("#fleet-body tr.vrow.is-cursor")?.dataset.uuid ?? null`); if (cur && cur !== A && cur !== q0.L?.pair?.b) break; }
		await ev(`(document.activeElement?.blur?.(), true)`); await p.key("Enter"); await wait(1500); await settle();
		const q1 = await LS();
		check("P3 T7 (009-02): with a pick pending, j then Enter picks the fleet table's cursor row by keyboard (by uuid); the selection and the Inspector unchanged",
			q1.L?.pick === false && q1.L.pair?.a === A && q1.L.pair.b === cur && cur !== null && J7(q1.sel) === J7(q0.sel) && (await inspT()) === ins0, J7({ cur, pair: q1.L?.pair, sel: [q0.sel, q1.sel] }));
	}
	{ // a pending pick ends when the band collapses (V): the pick is meaningless with no map; the pair stays
		const v0 = await LS();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.activeElement?.blur?.(), true)`); await wait(250);
		const v1 = await LS();
		await p.key("v"); await wait(800);
		const v2 = { L: (await LS()).L, band: await ev(`document.body.dataset.band ?? null`), attr: await ev(`document.body.hasAttribute("data-compare-pick")`) };
		await p.key("v"); await wait(2500);
		check("P3 T7 (R9-B): a pending pick ends when the band collapses (no pick mode left on the page), the pair kept",
			v1.L?.pick === true && v2.band === "collapsed" && v2.attr === false && (await LS()).L?.pick === false && J7((await LS()).L?.pair) === J7(v0.L?.pair), J7({ pick: v1.L?.pick, band: v2.band, attr: v2.attr }));
	}
	// -- replies for an older pair delivered after the new pair's are ignored (review focus 2) ------------------------------------------
	{
		const stale0 = (await LS()).st?.stale ?? 0;
		// (fix round 2, Minor 2: the reply for the OLDER pair must arrive AFTER the newer pair's read has gone out, so it is refused
		// because a newer token is active, not merely because the pair change cleared the token) P1's read leaves first, 10 s after
		// the last pair-change read, and its reply is held 12 s; P2's read follows 10 s after P1's (fix round 1's spacing) and is
		// answered at once; P1's reply then lands about 2 s after P2's read went out
		await wait(10_500);
		const m0 = await ev(`window.__mock.calls.length`);
		await ev(`window.__mock.layersDelay([12_000, 0])`);
		const P1 = await pickRow([A, X?.uuid], { settle: false }); await wait(800);
		const P2 = await pickRow([A, X?.uuid, P1?.uuid], { settle: false }); await settle(); await wait(3500);
		const mt = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${m0}).filter((c) => c.path.startsWith("/api/view/metrics")).map((c) => c.at))`));
		const order = mt.length >= 2 && mt[1] < mt[0] + 12_000; // (the newer read went out before the older reply was released)
		const r1 = await LS();
		check("P3 T7 (review focus 2): a reply for the older pair arriving after the newer pair's is ignored: the plates hold the newer comparison's readings",
			P1 && P2 && order && r1.L?.pair?.b === P2.uuid && (r1.st?.stale ?? 0) >= stale0 + 1 && r1.table.filter((r) => r.role === "comparison").every((r) => r.uuid === P2.uuid) && r1.table.some((r) => r.role === "comparison" && r.state === "ok"),
			J7({ P1: P1?.name, P2: P2?.name, order, metricsAt: mt.map((t) => t - (mt[0] ?? 0)), pair: r1.L?.pair, stale: [stale0, r1.st?.stale], cmp: r1.table.filter((r) => r.role === "comparison").map((r) => [r.uuid?.slice(0, 8), r.state]) }));
		globalThis.__p3t7B = P2;
	}
	const B = globalThis.__p3t7B;
	// -- identity is the uuid: two guests with the same name; a rename keeps the pair --------------------------------------------------
	if (B) {
		await ev(`(window.__mock.renameVmUuid(${J7(B.uuid)}, ${J7(nameA)}), true)`); await reread();
		const n1 = await LS();
		check("P3 T7 (009-02): two guests named alike are compared by uuid: the pair holds both uuids, each reading carries its own, and the title tells them apart by uuid",
			n1.L?.pair?.a === A && n1.L.pair.b === B.uuid && n1.table.some((r) => r.uuid === A && r.role === "primary") && n1.table.some((r) => r.uuid === B.uuid && r.role === "comparison")
			&& (n1.panel?.title ?? "").includes(A.slice(0, 8)) && (n1.panel?.title ?? "").includes(B.uuid.slice(0, 8)), J7({ pair: n1.L?.pair, title: n1.panel?.title }));
		await ev(`(window.__mock.renameVmUuid(${J7(B.uuid)}, "renamed-t7"), true)`); await reread();
		const n2 = await LS();
		check("P3 T7 (R9-B): a rename with the same uuid keeps the pair and shows the new name", n2.L?.pair?.b === B.uuid && /renamed-t7/.test(n2.panel?.title ?? "") && n2.table.some((r) => r.uuid === B.uuid), J7({ pair: n2.L?.pair, title: n2.panel?.title }));
		// a failed fleet read: unverified, plates kept
		await ev(`window.__mock.failGet("/api/view/vms", 502)`); await reread(3000);
		const f1 = await LS();
		check("P3 T7 (R9-B): a failed fleet read shows 'inventory not read · comparison unverified' and keeps the plates and the pair",
			f1.panel?.status.includes("inventory not read · comparison unverified") && f1.L?.pair?.b === B.uuid && f1.table.some((r) => r.uuid === B.uuid && r.role === "comparison"), J7({ status: f1.panel?.status, pair: f1.L?.pair }));
		await ev(`window.__mock.failGet("/api/view/vms", 0)`);
		// a removal on a good read ends the comparison
		await ev(`(window.__mock.removeVm("renamed-t7"), true)`); await reread(3000);
		const g1 = await LS();
		check("P3 T7 (R9-B): a guest removed on a GOOD fleet read ends the comparison: 'Guest no longer in current inventory', the primary alone",
			g1.L?.open === true && g1.L.pair?.a === A && g1.L.pair.b === null && g1.panel?.status.includes("renamed-t7: Guest no longer in current inventory") && !g1.panel.status.some((t) => /unverified/.test(t)), J7({ pair: g1.L?.pair, status: g1.panel?.status }));
	} else check("P3 T7: a comparison guest was picked for the identity checks", false);
	// -- the narrow fallback (R9-F, 009-06): 1120x768 with the dock open, and 200 % zoom ----------------------------------------------------
	if (X) { await pickRow([A]); await wait(1500); }
	// (first at full height on the wide window, where the plates are drawn, so the narrow checks below see a real change of mode)
	await ev(`(document.body.dataset.band === "full" || document.querySelector("#s3-full")?.click(), true)`); await wait(2000);
	const wide = await LS();
	const pickC = async (r) => ev(`(() => { const c = document.querySelector("#s3-stage canvas")?.getBoundingClientRect(); return c ? window.__mock.scenePickAt(c.left + ${(r.x0 + r.x1) / 2}, c.top + ${(r.y0 + r.y1) / 2}) : "no canvas"; })()`);
	const wideHits = []; for (const r of wide.L?.rects ?? []) if (r) wideHits.push(await pickC(r));
	check("P3 T7 (009-06): before the narrow checks, at 1440x900 full height, Layers is in plates mode (so the fallback below is a change of mode) and a click on a shown plate picks it (the control for the hidden-plate check)",
		wide.L?.open === true && wide.L.mode === "plates" && wide.L.look?.shown === true && wide.panel?.platesHidden === false && wideHits.length === 4 && wideHits.every((k) => /^layers:/.test(k ?? "")),
		J7({ mode: wide.L?.mode, rects: wide.L?.rects?.map((r) => r && r.x1 - r.x0), wideHits }));
	{ // fix round 1, M3: at full height the fleet table is not on show, so Enter on the bare page picks no cursor row
		const m30 = (await LS()).L;
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.activeElement?.blur?.(), true)`); await wait(250);
		await p.key("Enter"); await wait(600);
		const m31 = (await LS()).L;
		check("P3 T7 (fix round 1, M3): with the fleet table not shown (full height), Enter on the page picks nothing: the pick stays pending and the pair is unchanged",
			m31?.pick === true && J7(m31.pair) === J7(m30?.pair), J7({ pick: m31?.pick, pair: [m30?.pair, m31?.pair] }));
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
	}
	// (fix round 1, M1: the focus on a plate's reading is handed to the same plate's table row when the plates give way, below)
	await ev(`(document.querySelector('#s3-layers-plates .s3-lp[data-plate="net"]')?.focus(), true)`);
	const focus0 = await ev(`document.activeElement?.dataset?.plate ?? document.activeElement?.closest?.("[data-plate]")?.dataset.plate ?? null`);
	// Each size twice: at full height (where the wide window drew plates, so the table is a change of mode) and in the shown band (the
	// default view, where the stage is shortest): every row of the table, focused in turn, lies whole inside the box and the stage (the
	// box scrolls; a row taken by Tab is scrolled into view)
	for (const band of ["full", "shown"]) for (const [w0, hh, dsf, what0] of [[1120, 768, 1, "1120x768 with the dock open"], [720, 450, 2, "200 % zoom (1440x900 at a device scale of 2)"], ...(band === "shown" ? [[1440, 900, 1, "1440x900"]] : [])]) {
		const w = `${w0}-${band}`, what = `${what0} (${band === "full" ? "full height" : "the band shown"})`;
		if (band === "shown") await ev(`(document.body.dataset.band === "full" && document.querySelector("#s3-full")?.click(), true)`);
		await p.send("Emulation.setDeviceMetricsOverride", { width: w0, height: hh, deviceScaleFactor: dsf, mobile: false }); await wait(2000);
		if (band === "full" && w0 === 1120) {
			const f1 = await ev(`(() => { const a = document.activeElement; return { plate: a?.closest?.("[data-plate]")?.dataset.plate ?? null, row: Boolean(a?.closest?.("#s3-layers-table tr[data-plate]")) }; })()`);
			check("P3 T7 (fix round 1, M1): when the plates give way to the table, the focus on a plate's reading moves to that plate's table row (not lost to the page)",
				focus0 === "net" && f1?.plate === "net" && f1.row === true, J7({ focus0, f1 }));
		}
		const t1 = await LS();
		const same = t1.plates.length === t1.table.length && t1.plates.every((r) => t1.table.some((q) => q.plate === r.plate && q.uuid === r.uuid && q.text === r.text));
		let reached = false;
		await ev(`(document.querySelector("#s3-layers-compare")?.focus(), true)`);
		for (let i = 0; i < 12 && !reached; i++) { await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", windowsVirtualKeyCode: 9 }); await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", windowsVirtualKeyCode: 9 }); reached = await ev(`!!document.activeElement?.closest?.("#s3-layers-table tr[data-plate]")`); }
		check(`P3 T7 (009-06): at ${what} the plates give way to the text table, with the same readings, keyboard-reachable (the dock on show)`,
			t1.L?.mode === "table" && t1.panel?.tableHidden === false && t1.panel.platesHidden === true && t1.L.look?.shown === false && t1.table.length >= 4 && same && reached && (await ev(`document.body.dataset.dock ?? ""`)) !== "",
			J7({ mode: t1.L?.mode, table: t1.table.length, same, reached, rects: t1.L?.rects?.map((r) => r && r.x1 - r.x0) }));
		const inView = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage")?.getBoundingClientRect(), bx = document.querySelector("#s3-layers .s3-lbox");
			return [...document.querySelectorAll("#s3-layers-table tr[data-plate]")].map((r) => { r.focus(); const q = r.getBoundingClientRect(), b = bx.getBoundingClientRect();
				return q.height > 0 && q.top >= b.top - 1 && q.bottom <= b.bottom + 1 && q.top >= st.top - 1 && q.bottom <= st.bottom + 1; }); })())`));
		check(`P3 T7 (009-06): at ${what} each of the table's four rows, focused, is whole on screen inside the Layers box and the stage`,
			(await ev(`document.body.dataset.band`)) === band && inView.length === 4 && inView.every(Boolean), J7({ band: await ev(`document.body.dataset.band`), inView }));
		// hidden plates take no click: nothing at the centre of a plate's (final) screen rectangle picks a "layers:" key
		const hits = [];
		for (const r of t1.L?.rects ?? []) if (r) hits.push(await pickC(r));
		check(`P3 T7 (R9-F): at ${what} the hidden plates take no click or hover (no pick lands on a "layers:" key)`,
			(t1.L?.rects ?? []).length === 4 && !hits.some((k) => /^layers:|^no canvas$/.test(k ?? "")), J7(hits));
		await s3.shot(`p3t7-narrow-${w}`);
	}
	await p.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await wait(1500);
	{ // fix round 1, I4 (R9-C): an urgent guest's label is never covered by the Layers box. In the default band (1440x900, the table),
		// the box is moved over a fault guest's label and block (CSSOM, the test's own placement); the placer must then put the label
		// outside the box (with its leader), not hidden, and the label must be what is on top at its own centre.
		const u0 = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect();
			const l = [...document.querySelectorAll("#s3-labels .s3-lbl.vm.lvl-fault")].filter((e) => !e.classList.contains("hid")).map((e) => ({ key: e.dataset.key, r: e.getBoundingClientRect() }))
				.find((x) => x.r.width > 0 && x.r.left > st.left + 120 && x.r.right < st.right - 40 && x.r.top > st.top + 60 && x.r.bottom < st.bottom - 20);
			if (!l) return null;
			const box = document.querySelector("#s3-layers .s3-lbox"); const bw = Math.min(340, st.width - 40);
			const left = Math.max(4, Math.min(st.width - bw - 4, l.r.left - st.left - 60)), top = Math.max(44, Math.min(st.height - 80, l.r.top - st.top - 24));
			Object.assign(box.style, { left: left + "px", top: top + "px", right: "auto", bottom: "auto", width: bw + "px", maxHeight: Math.max(60, st.height - top - 4) + "px" });
			window.dispatchEvent(new Event("resize"));
			return { key: l.key, before: [l.r.left, l.r.top, l.r.right, l.r.bottom].map(Math.round) }; })())`));
		await wait(900);
		const u1 = u0 && JSON.parse(await ev(`JSON.stringify((() => { const e = document.querySelector(\`#s3-labels .s3-lbl[data-key="${u0.key}"]\`), b = document.querySelector("#s3-layers .s3-lbox");
			const r = e.getBoundingClientRect(), q = b.getBoundingClientRect(), hit = r.left < q.right && r.right > q.left && r.top < q.bottom && r.bottom > q.top;
			const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
			const coveredBefore = ${J7(u0?.before ?? [0, 0, 0, 0])}; const was = coveredBefore[0] < q.right && coveredBefore[2] > q.left && coveredBefore[1] < q.bottom && coveredBefore[3] > q.top;
			// (fix round 2: the leader must be THIS label's: a segment of the leaders path ending at the label, in stage px)
			const st = document.querySelector("#s3-stage").getBoundingClientRect(), d = document.querySelector("#s3-leaders path")?.getAttribute("d") ?? "";
			const ends = [...d.matchAll(/L(-?[0-9.]+) (-?[0-9.]+)/g)].map((m) => [Number(m[1]) + st.left, Number(m[2]) + st.top]);
			const leader = ends.filter(([x, y]) => x >= r.left - 10 && x <= r.right + 10 && y >= r.top - 10 && y <= r.bottom + 10).length;
			return { hid: e.classList.contains("hid"), hit, onTop: Boolean(top && e.contains(top)), was, leader,
				label: [r.left, r.top, r.right, r.bottom].map(Math.round), box: [q.left, q.top, q.right, q.bottom].map(Math.round) }; })())`));
		check("P3 T7 (fix round 1, I4, R9-C): with the Layers box over an urgent guest's label and block (default band), the label is placed outside the box, shown, on top at its centre, with a leader",
			u0 !== null && u1 && u1.was === true && u1.hid === false && u1.hit === false && u1.onTop === true && u1.leader > 0, J7({ u0, u1 }));
		await s3.shot("p3t7-urgent-outside-box");
		await ev(`(document.querySelector("#s3-layers .s3-lbox")?.removeAttribute("style"), window.dispatchEvent(new Event("resize")), true)`); await wait(600);
	}
	{ // (fix round 2, Minors 3 and 4) statsYield is a COUNT (each Layers read displaces one vm-stats tick), CAPPED at 3: ten "try again"
		// presses inside one tick leave at most 3 ticks to give way (never ten, nor a boolean's one)
		await ev(`(() => { for (let i = 0; i < 10; i++) window.__mock.layersRetry(); return true; })()`); await wait(150);
		const y = (await LS()).L?.yield;
		check("P3 T7 (fix round 2, Minors 3 and 4): statsYield counts Layers reads (ten quick 'try again' presses leave 2 or 3 vm-stats ticks to skip, not one) and is capped at 3 (not ten)",
			typeof y === "number" && y >= 2 && y <= 3, J7({ yield: y }));
		await settle(); await wait(30_500); // (the yields are spent by the ticks that follow; the map's figures come back)
	}
	{ // ruling T7-E: the capture-phase listeners live only while a pick is pending: after a pick is cancelled, a fleet row click is the
		// row's own again (it selects that guest); then the selection goes back to the primary
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
		const e0 = await LS();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(250);
		const r = await rowAt([A]); if (r) await p.click(r.x, r.y); await wait(800);
		const e1 = await LS();
		check("P3 T7 (ruling T7-E): once a pick ends (Compare with… again), the capture listeners are gone: a fleet row click selects that guest as usual, no comparison taken",
			e0.L?.pick === true && e1.L?.pick === false && r !== null && e1.sel?.uuid === r.uuid && e1.L?.pair?.b !== r.uuid, J7({ pick: [e0.L?.pick, e1.L?.pick], row: r?.uuid, sel: e1.sel, pair: e1.L?.pair }));
		await ev(`(window.__mock.select({ uuid: ${J7(A)}, name: ${J7(nameA)} }), true)`); await wait(800);
		// (fix round 2, Important 1) the listeners themselves, counted by the spy: present (one of each) only while a pick is pending,
		// zero after a pick ends by the button, by Esc and by a choice; every pick so far in this section balanced too
		const sp0 = await spy();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200); const spOn = await spy();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), true)`); await wait(200); const spBtn = await spy();
		await ev(`(document.querySelector("#s3-layers-compare")?.click(), document.querySelector("#s3-stage")?.focus(), true)`); await wait(200); await p.key("Escape"); await wait(300); const spEsc = await spy();
		const ch = await pickRow([A]); const spPick = await spy();
		const zero = (x) => x && x.pickCapture === 0 && x.pickKeyCapture === 0;
		check("P3 T7 (ruling T7-E, fix round 2 Important 1): the pick's capture-phase listeners (pickCapture, pickKeyCapture) are added when a pick starts and REMOVED when it ends: one of each while pending, none after the button, Esc and a choice (a document listener spy)",
			sp0?.adds > 0 && zero(sp0) && spOn?.pickCapture === 1 && spOn.pickKeyCapture === 1 && zero(spBtn) && zero(spEsc) && ch !== null && zero(spPick), J7({ sp0, spOn, spBtn, spEsc, spPick }));
	}
	// -- closing: Esc (the chain's Layers step) from the map; nothing moved -------------------------------------------------------------
	{
		await ev(`(document.querySelector("#s3-full")?.click(), true)`); await wait(1800);
		const b0 = await LS();
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await p.key("Escape"); await wait(800);
		const b1 = await LS();
		check("P3 T7 (R9-F): Esc on the map closes Layers (a step of the one chain); closing moved no guest and not the camera; the plates are gone",
			b0.L?.open === true && b1.L?.open === false && b1.panel?.hidden === true && b1.L.look?.open === false && J7(b0.blocks) === J7(b1.blocks) && J7(b0.camera) === J7(b1.camera) && b1.sel?.uuid === A,
			J7({ open: [b0.L?.open, b1.L?.open], look: b1.L?.look, blocks: J7(b0.blocks) === J7(b1.blocks), cam: J7(b0.camera) === J7(b1.camera), sel: b1.sel }));
	}
	// -- fix round 1, M5: reduced motion switched on DURING the separation ends it at once in its final state ----------------------------
	{
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await p.key("y"); await wait(150);
		const m50 = (await LS()).L?.look;
		await page.emulateMedia({ reducedMotion: "reduce" }); await wait(120);
		const m51 = (await LS()).L?.look;
		check("P3 T7 (fix round 1, M5): a reduced-motion switch during the 620 ms separation jumps to the final state (no tween left to play)",
			m50?.animating === true && m51?.k === 1 && m51.animating === false && (m51.lastMs ?? 9999) < 600, J7({ m50, m51 }));
		await p.key("y"); await wait(300);
		await page.emulateMedia({ reducedMotion: null }); await wait(300);
	}
	// -- reduced motion: the plates stand in their row at once -------------------------------------------------------------------------
	{
		await page.emulateMedia({ reducedMotion: "reduce" }); await wait(400);
		const playsBefore = (await LS()).L?.look?.plays ?? null; // (no separation is played under reduced motion: the count stays)
		await ev(`(document.querySelector("#s3-stage")?.focus(), true)`); await p.key("y"); await wait(120);
		const r1 = await LS();
		check("P3 T7 (P3-4): under reduced motion the plates show their final state at once (no separation played)",
			r1.L?.open === true && r1.L.look?.k === 1 && r1.L.look.animating === false && r1.L.look.lastMs === 0 && r1.L.look.plays === playsBefore, J7({ look: r1.L?.look, playsBefore }));
		await p.key("y"); await wait(300);
		await page.emulateMedia({ reducedMotion: null }); await wait(300);
	}
	// -- the colour roles (Task 2 M2, rulings T7-C and T7-G): the comparison colour and every lane colour are each their own, in every theme --
	{
		const ROLE_V = ["--accent", "--warning", "--error", "--live", "--info", "--flow-control"], ROLE_N = ["accent", "warning", "error", "live", "info", "flow-control"];
		const LANE_V = ["--lane-management", "--lane-external", "--lane-private", "--lane-internal", "--lane-sandbox"], NAMES = ["management", "external", "private", "internal", "sandbox"];
		const roles = JSON.parse(await ev(`JSON.stringify((() => { const out = {}; const probe = document.body.appendChild(document.createElement("span")); const was = document.documentElement.dataset.theme;
			for (const t of ["atlas", "dark", "light"]) { document.documentElement.dataset.theme = t; const c = (v) => { probe.style.color = "var(" + v + ")"; return getComputedStyle(probe).color; };
				out[t] = { compare: c("--compare"), lanes: ${J7(LANE_V)}.map(c), roles: ${J7(ROLE_V)}.map(c), text: ["--ink", "--ink-2", "--muted"].map(c) }; }
			document.documentElement.dataset.theme = was; probe.remove(); return out; })())`));
		await wait(400);
		// Every pair measured as CIEDE2000 (threshold 20, rulings T7-C and T7-G): the comparison against every role (info and flow-control
		// included) and every lane; every lane against every role and every other lane. The distances of each lane to the text colours
		// (ink, ink-2, muted) are reported only (the lead: lanes are data colours, not text).
		const deOf = (a, b) => ciede2000(rgbOf(a), rgbOf(b)), r1 = (x) => +x.toFixed(1);
		const per = {}, low = [];
		for (const t of ["atlas", "light", "dark"]) {
			const r = roles[t];
			const cmp = { roles: Object.fromEntries(ROLE_N.map((n, j) => [n, r1(deOf(r.compare, r.roles[j]))])), lanes: Object.fromEntries(NAMES.map((n, i) => [n, r1(deOf(r.compare, r.lanes[i]))])) };
			const lanes = NAMES.map((n, i) => ({ lane: n, roles: Object.fromEntries(ROLE_N.map((m, j) => [m, r1(deOf(r.lanes[i], r.roles[j]))])),
				others: Object.fromEntries(NAMES.filter((m) => m !== n).map((m) => [m, r1(deOf(r.lanes[i], r.lanes[NAMES.indexOf(m)]))])),
				text: Object.fromEntries(["ink", "ink-2", "muted"].map((k, j) => [k, r1(deOf(r.lanes[i], r.text[j]))])) }));
			for (const [k, v] of [...Object.entries(cmp.roles), ...Object.entries(cmp.lanes)]) if (v < 20) low.push(`${t}: compare-${k} ${v}`);
			for (const l of lanes) for (const [k, v] of [...Object.entries(l.roles), ...Object.entries(l.others)]) if (v < 20) low.push(`${t}: ${l.lane}-${k} ${v}`);
			per[t] = { compare: r.compare, cmp, lanes };
		}
		check("P3 T7 (rulings T7-C, T7-G): in Atlas, light and dark the comparison colour is at least ΔE2000 20 from every role colour (accent, warning, error, live, info, flow-control) and every lane, and every lane at least 20 from every role colour and every other lane",
			low.length === 0, low.length ? `under 20: ${low.join("; ")}` : J7(per));
		console.log(`     colour roles (ΔE2000): ${J7(per)}`);
	}
});

test("P3 T7 (R9-F): the WebGL-failure path offers the same table", mockChecks(
	"P3 T7 (R9-F): with WebGL failed the Layers button offers the same readings as the text table (four rows, the selected guest's readings, keyboard targets)"), async ({ s3, page, problems, check }) => {
	test.setTimeout(90_000);
	const p = p4s3(s3), { ev, wait } = s3;
	const { J7, rgbOf, ciede2000, LS, hm, uuidOf, variant, retry, reread, inspT, rowAt, settle, pickRow, rowRect } = t7(s3, p);
	// -- the WebGL-failure path offers the same table ---------------------------------------------------------------------------------
	{
		await s3.go("#theme=dark&tab=fleet", 2500, { frame: false });
		await ev(`(() => { const real = HTMLCanvasElement.prototype.getContext; globalThis.__realGetContext = real; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/i.test(String(kind)) ? null : real.call(this, kind, ...rest); }; return true; })()`);
		const pB = problems.length;
		const A2 = await ev(`[...document.querySelectorAll("#fleet-body tr.vrow")].find((t) => t.dataset.vm === "web-01")?.dataset.uuid ?? null`);
		await ev(`(window.__mock.select({ uuid: ${J7(A2)}, name: "web-01" }), true)`);
		await ev(`(document.activeElement?.blur(), true)`); await p.key("e"); await wait(3000);
		await ev(`(document.querySelector("#s3-layers-btn")?.click(), true)`); await wait(2000);
		const w1 = await LS();
		for (let i = problems.length - 1; i >= pB; i--) if (/WebGL/i.test(problems[i])) problems.splice(i, 1); // (the forced failure's own report)
		check("P3 T7 (R9-F): with WebGL failed the Layers button offers the same readings as the text table (four rows, the selected guest's readings, keyboard targets)",
			(await ev(`!document.querySelector("#s3-stage canvas") && !document.querySelector("#s3-msg").hidden`)) === true && w1.panel?.hidden === false && w1.panel.tableHidden === false && w1.table.length === 4 && w1.table.every((r) => r.uuid === A2 && r.state === "ok")
			&& (await ev(`[...document.querySelectorAll("#s3-layers-table tbody tr")].every((t) => t.tabIndex === 0)`)) === true, J7({ panel: w1.panel, table: w1.table.map((r) => [r.plate, r.state]) }));
		await s3.shot("p3t7-webgl-failed-table");
		await ev(`(HTMLCanvasElement.prototype.getContext = globalThis.__realGetContext, true)`);
	}
});

test("P3 T7 (ruling T6-B): Layers and Compare within the idle budget", mockChecks(
	"P3 T7 (ruling T6-B, fix round 1 I2): Layers and Compare open on Environment for 180 s with a pick/stop/pick/stop/pick burst inside one 10 s tick 20 s in: at most 30 requests in any sliding 60 s window; the burst is one metrics read of the last pair"), async ({ s3, page, problems, check }) => {
	test.setTimeout(300_000);
	const p = p4s3(s3), { ev, wait } = s3;
	const { J7, rgbOf, ciede2000, LS, hm, uuidOf, variant, retry, reread, inspT, rowAt, settle, pickRow, rowRect } = t7(s3, p);
	// -- the budget (ruling T6-B): Layers and Compare open, a comparison picked 20 s in: at most 30 requests in ANY sliding 60 s window --
	{
		// (ui-test's budget load: Atlas, the Agent dock, no running host plan: a running plan's job lines are outside the idle budget, T4-b)
		await s3.go("#theme=atlas&tab=environment&dock=agent&running=0", 4500);
		const A3 = await uuidOf("web-01");
		await ev(`(window.__mock.select({ uuid: ${J7(A3)}, name: "web-01" }), document.querySelector("#s3-stage")?.focus(), true)`); await p.key("y"); await wait(1500);
		await ev(`(window.__mock.calls.length = 0, true)`);
		const tw0 = Date.now();
		// (fix round 1, I2) a burst inside one 10 s tick: pick, stop, pick, stop, pick; the pair changes are coalesced into ONE trailing
		// read of the last pair, and each Layers read displaces one vm-stats batch
		await wait(20_000);
		const tb0 = Date.now();
		const Q1 = await pickRow([A3], { settle: false });
		await ev(`(document.querySelector("#s3-layers-uncompare")?.click(), true)`);
		const Q2 = await pickRow([A3, Q1?.uuid], { settle: false });
		await ev(`(document.querySelector("#s3-layers-uncompare")?.click(), true)`);
		const P = await pickRow([A3, Q1?.uuid, Q2?.uuid], { settle: false });
		const burstMs = Date.now() - tb0;
		await wait(Math.max(0, 180_000 - (Date.now() - tw0)));
		const calls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.map((c) => [c.at, c.path.split("?")[0]]))`));
		const starts = [...Array.from({ length: 481 }, (_, k) => tw0 + k * 250), ...calls.map(([t]) => t).filter((t) => t <= tw0 + 120_000)];
		let mx = 0, at = 0;
		for (const s0 of starts) { const n = calls.filter(([t]) => t >= s0 && t < s0 + 60_000).length; if (n > mx) { mx = n; at = s0 - tw0; } }
		const metrics = calls.filter(([, p]) => p === "/api/view/metrics").length;
		const per = {}; for (const [, p] of calls) per[p] = (per[p] ?? 0) + 1;
		const st = await LS();
		console.log(`     T6-B budget with a pick/stop/pick/stop/pick burst (${burstMs} ms): sliding 60 s maximum ${mx} (from +${Math.round(at / 1000)} s), metrics reads ${metrics}`);
		check("P3 T7 (ruling T6-B, fix round 1 I2): Layers and Compare open on Environment for 180 s with a pick/stop/pick/stop/pick burst inside one 10 s tick 20 s in: at most 30 requests in any sliding 60 s window; the burst is one metrics read of the last pair",
			Q1 && Q2 && P !== null && burstMs < 10_000 && st.L?.pair?.b === P.uuid && mx <= 30 && metrics <= 4 && metrics >= 3, `burst ${burstMs} ms · sliding maximum ${mx} (from +${Math.round(at / 1000)} s) · metrics reads ${metrics} · ${calls.length} calls in 180 s: ${J7(per)}`);
	}
});
