// fw-08-fit.spec.mjs: Atlas phase 3 final fix wave, item 8 (final review I1, M9, M10; Codex 010-04, limits 2 and 3; Task 7 M8; Task 8
// fix round 1 "1280 px band"): the toolbar, the legend and Layers at every size. PORT-ONLY checks (tools/port-only.json), written
// before the fix and seen failing first.
//
// Five sizes, each with FRESH preferences (localStorage cleared): 1440 x 900 full width (the dock hidden), 1440 x 900 with the dock open
// (the 960 px band), 1280 x 800 with the dock open, 1120 x 768, and 720 x 450 at device scale 2 (200 %). At each, in the shown band and
// then at full height (the "full height" control, reached as the owner would):
//   reach     every map control (the three presets, list, layers, full height, metric, quality, labels, motion, legend) is reachable by
//             POINTER (on the bar, on top at its centre and inside the window, or in the toolbar's overflow menu, opened by a click, on top
//             there) and by KEYBOARD (Tab from the first preset walks the bar; the overflow menu opens with Enter and Tab walks it)
//   legend    with fresh preferences it starts CLOSED where the stage is constrained (anything below about 900 x 560 at full height, and
//             the shown band as before); opened, it can be closed by pointer (its own ×, on top) and by keyboard (Enter on that ×)
//   either    legend then Layers, and Layers then legend: the two never share an area (their rectangles do not overlap; mutual exclusion
//             counts: one of them closed) and the one on show is whole on the stage under the toolbar
//   plate     the host's plate and the lane labels do not overlap
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const CONTROLS = ["s3-preset-front", "s3-preset-angle", "s3-preset-top", "s3-list-btn", "s3-layers-btn", "s3-full", "s3-metric", "s3-quality", "s3-labels-btn", "s3-motion", "s3-legend-btn"];
const NAME = (v) => `FW 8 (I1, 010-04, M9, M10): ${v}, fresh preferences, the band shown and at full height: every map control reachable by pointer and by keyboard (on the bar or in its overflow menu), the legend closed at first where the stage is constrained and closable by pointer and keyboard, the legend and Layers never sharing an area in either order, the host's plate clear of the lane labels`;

/** Where each control is: on the bar (shown, inside the bar and the window, on top at its centre) or not; and the overflow menu's button. */
const PLACES = `JSON.stringify((() => { const bar = document.querySelector("#tab-3d .s3-bar"), br = bar.getBoundingClientRect();
	const at = (id) => { const b = document.getElementById(id); if (!b || !b.getClientRects().length) return { id, shown: false };
		const r = b.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, hit = document.elementFromPoint(x, y);
		return { id, shown: true, inMenu: Boolean(b.closest("#s3-more-menu")), inBar: r.left >= br.left - 0.5 && r.right <= br.right + 0.5 && r.top >= br.top - 0.5 && r.bottom <= br.bottom + 0.5,
			inWindow: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, top: Boolean(hit && (hit === b || b.contains(hit))), x, y }; };
	return { controls: ${J(CONTROLS)}.map(at), more: at("s3-more"), menuOpen: Boolean(document.querySelector("#s3-more-menu:not([hidden])")), bar: Math.round(br.height) }; })())`;
const RECT = (sel) => `(() => { const e = document.querySelector(${J(sel)}); if (!e || e.hidden || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })()`;
const overlap = (a, b) => Boolean(a && b && a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]);

/** Bring the page's scroll so the stage's top is in view (a narrow window stacks the page). */
const toStage = (ev) => ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`);

async function reachPointer(s3) {
	const { ev, wait } = s3;
	const p = JSON.parse(await ev(PLACES));
	const out = {};
	for (const c of p.controls) out[c.id] = c.shown && !c.inMenu && c.inBar && c.inWindow && c.top ? "bar" : null;
	const missing = CONTROLS.filter((id) => !out[id]);
	if (missing.length && p.more.shown && p.more.inWindow && p.more.top) {
		await s3.page.mouse.click(p.more.x, p.more.y); await wait(250);
		const q = JSON.parse(await ev(PLACES));
		for (const c of q.controls) if (!out[c.id] && c.shown && c.inMenu && c.inWindow && c.top) out[c.id] = "menu";
		await s3.page.mouse.click(p.more.x, p.more.y); await wait(200); // (closes it again)
	}
	return { out, unreachable: CONTROLS.filter((id) => !out[id]), bar: p.bar };
}
async function reachKeyboard(s3) {
	const { ev, wait } = s3;
	const seen = new Set();
	await ev(`(document.getElementById("s3-preset-front")?.focus(), true)`);
	for (let i = 0; i < 30; i++) {
		const id = await ev(`document.activeElement?.id ?? ""`);
		if (!(await ev(`Boolean(document.activeElement?.closest?.("#tab-3d .s3-bar"))`))) break;
		seen.add(id);
		if (id === "s3-more" && (await ev(`!document.querySelector("#s3-more-menu:not([hidden])")`))) { await s3.key("Enter"); await wait(200); }
		await s3.key("Tab"); await wait(40);
	}
	await ev(`(document.querySelector("#s3-more-menu:not([hidden])") && document.getElementById("s3-more")?.click(), true)`);
	return { seen: [...seen], unreached: CONTROLS.filter((id) => !seen.has(id)) };
}
/** Press a control as the owner would: on the bar, or through the overflow menu (pointer). */
async function press(s3, id) {
	const { ev, wait } = s3;
	const c = JSON.parse(await ev(PLACES)).controls.find((x) => x.id === id);
	if (c?.shown && !c.inMenu && c.top) { await s3.page.mouse.click(c.x, c.y); await wait(250); return "bar"; }
	const m = JSON.parse(await ev(PLACES)).more;
	if (!m.shown) return null;
	await s3.page.mouse.click(m.x, m.y); await wait(250);
	const c2 = JSON.parse(await ev(PLACES)).controls.find((x) => x.id === id);
	if (!(c2?.shown && c2.top)) return null;
	await s3.page.mouse.click(c2.x, c2.y); await wait(250);
	if (await ev(`Boolean(document.querySelector("#s3-more-menu:not([hidden])"))`)) { await ev(`(document.getElementById("s3-more")?.click(), true)`); await wait(150); }
	return "menu";
}
const legendShown = (ev) => ev(`Boolean(${RECT("#s3-legend")})`);
const layersShown = (ev) => ev(`Boolean(${RECT("#s3-layers .s3-lbox")})`);

async function oneBand(s3, label) {
	const { ev, wait } = s3;
	await toStage(ev); await wait(300);
	const r = { label };
	r.pointer = await reachPointer(s3);
	r.keyboard = await reachKeyboard(s3);
	r.legendAtFirst = await legendShown(ev);
	r.stage = await ev(`(() => { const s = document.querySelector("#s3-stage"); return [s.clientWidth, s.clientHeight]; })()`);
	// legend: open it (if closed), close it by its own × with the pointer, open again, close by Enter on the ×
	if (!(await legendShown(ev))) await press(s3, "s3-legend-btn");
	r.legendOpened = await legendShown(ev);
	const x = await ev(`(() => { const b = document.querySelector("#s3-legend .s3-legend-x"); if (!b || !b.getClientRects().length) return null; const q = b.getBoundingClientRect(), cx = (q.left + q.right) / 2, cy = (q.top + q.bottom) / 2, hit = document.elementFromPoint(cx, cy); return { x: cx, y: cy, top: Boolean(hit && (hit === b || b.contains(hit))) }; })()`);
	r.closeX = x;
	if (x?.top) { await s3.page.mouse.click(x.x, x.y); await wait(250); }
	r.closedByPointer = Boolean(x?.top) && !(await legendShown(ev));
	await press(s3, "s3-legend-btn");
	await ev(`(document.querySelector("#s3-legend .s3-legend-x")?.focus(), true)`); await s3.key("Enter"); await wait(250);
	r.closedByKeyboard = (await ev(`Boolean(document.querySelector("#s3-legend .s3-legend-x"))`)) && !(await legendShown(ev));
	// either order: legend then Layers (key Y on the stage, web-01 selected), and Layers then legend
	const stageTop = async () => ev(`(() => { const s = document.querySelector("#s3-stage").getBoundingClientRect(), b = document.querySelector("#tab-3d .s3-bar").getBoundingClientRect(); return [s.left, b.bottom, s.right, s.bottom]; })()`);
	const whole = (rect, st) => !rect || (rect[0] >= st[0] - 1 && rect[2] <= st[2] + 1 && rect[1] >= st[1] - 1 && rect[3] <= st[3] + 1);
	const pair = async () => { const a = await ev(RECT("#s3-legend")), b = await ev(RECT("#s3-layers .s3-lbox")), st = await stageTop(); return { legend: a, layers: b, overlap: overlap(a, b), whole: whole(a, st) && whole(b, st) }; };
	await press(s3, "s3-legend-btn");
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	// (the selection opens the Inspector, whose fleet row scrolls into view: in a stacked 200 % page that scrolls the map away, so the
	// owner scrolls back to it before pressing Y; fleet.js setOpen, a separate matter noted in the item 8 report)
	await toStage(ev); await wait(200);
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y"); await wait(900);
	r.legendThenLayers = await pair();
	r.legendThenLayers.layersOpen = await layersShown(ev);
	await press(s3, "s3-legend-btn"); await wait(500);
	r.layersThenLegend = await pair();
	r.layersThenLegend.legendOpen = await legendShown(ev);
	// tidy: legend and Layers closed
	if (await legendShown(ev)) await press(s3, "s3-legend-btn");
	if (await layersShown(ev)) { await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y"); await wait(400); }
	// the host's plate against the lane labels (both on show)
	r.plate = JSON.parse(await ev(`JSON.stringify((() => { const p = document.querySelector("#s3-host-plate"); if (!p || p.classList.contains("hid")) return { shown: false, hits: [] };
		const a = p.getBoundingClientRect(), A = [a.left, a.top, a.right, a.bottom];
		const hits = [...document.querySelectorAll("#s3-labels .s3-lbl.lane")].filter((l) => !l.classList.contains("hid") && l.getClientRects().length).map((l) => { const q = l.getBoundingClientRect(); return [l.textContent.slice(0, 16), [q.left, q.top, q.right, q.bottom]]; }).filter(([, B]) => A[0] < B[2] && A[2] > B[0] && A[1] < B[3] && A[3] > B[1]).map(([n]) => n);
		return { shown: true, hits }; })())`));
	return r;
}
const bandOk = (r, constrained) => r.pointer.unreachable.length === 0 && r.keyboard.unreached.length === 0 && (constrained ? r.legendAtFirst === false : true)
	&& r.legendOpened && r.closedByPointer && r.closedByKeyboard
	&& !r.legendThenLayers.overlap && r.legendThenLayers.whole && r.legendThenLayers.layersOpen && !r.layersThenLegend.overlap && r.layersThenLegend.whole && r.layersThenLegend.legendOpen
	&& r.plate.hits.length === 0;

for (const view of [VIEWS.full1440, VIEWS.dock1440, VIEWS.dock1280, VIEWS.w1120, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`FW 8: the toolbar, the legend and Layers fit (${view.name})`, mockChecks(NAME(view.name)), async ({ s3, check }) => {
			test.setTimeout(150_000);
			const { ev, wait } = s3;
			await fresh(s3, view);
			await wait(800);
			const shown = await oneBand(s3, "shown");
			await press(s3, "s3-full");
			await until(wait, async () => (await ev(`document.body.dataset.band`)) === "full" || null, 3000); await wait(800);
			const full = await oneBand(s3, "full");
			// constrained: the shown band always (the band default was already closed); at full height below about 900 x 560
			const fullConstrained = full.stage[0] < 900 || full.stage[1] < 560;
			const ok = bandOk(shown, true) && bandOk(full, fullConstrained) && (await ev(`document.body.dataset.band`)) === "full";
			const brief = (r) => ({ stage: r.stage, unreachable: r.pointer.unreachable, unreached: r.keyboard.unreached, bar: r.pointer.bar, legendAtFirst: r.legendAtFirst, opened: r.legendOpened,
				x: r.closeX, byPointer: r.closedByPointer, byKey: r.closedByKeyboard, lThenL: r.legendThenLayers, LThenl: r.layersThenLegend, plate: r.plate });
			check(NAME(view.name), ok, J({ fullConstrained, shown: brief(shown), full: brief(full) }));
		});
	});
}
