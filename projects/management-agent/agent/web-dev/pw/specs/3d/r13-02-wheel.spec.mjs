// r13-02-wheel.spec.mjs: Atlas phase 3 fix round after Codex 013, item R13-2 (Codex 013-02; 010-04's residual): the wheel over an
// independently scrollable overlay scrolls IT and leaves the camera alone; over exposed scene space it still zooms. PORT-ONLY checks
// (tools/port-only.json), written before the fix and seen failing first.
//
// For each overlay (the Layers box with its paired table, the compare picker's results, the legend, a fold list, the map's list), at
// 1120 x 768 (dock open: the shown band, where each of them overflows), by the REAL wheel (page.mouse.wheel) at a measured point inside
// it, three readings: the pointer at the overlay's top with its scroll at the top (wheel down), at its middle with the scroll half way
// (wheel down), at its bottom with the scroll at the end (wheel UP, so the scroll can move): each time the overlay's scrollTop moved and
// the camera matrix (sceneStats().camera) is unchanged after the zoom's settling time. A fourth: wheel DOWN with the scroll already at its
// end: the camera still unchanged (no zoom at a scroll's end). And the converse: a wheel over open scene space (a point where the canvas
// is on top) changes the camera.
// A fold list: at 720 x 450 @2 (200 %), its own test: no fold group shows at 1120 x 768 with fresh preferences, and the short stage there
// makes the list overflow.
// An overlay that does not overflow at this size cannot be tested this way: the check then fails with "not scrollable" (never a pass).
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const FOLD = "a fold list";
const OVERLAYS = ["the Layers box and its paired table", "the compare picker's results", "the legend", FOLD, "the map's list"];
const NAME = (o, v = "1120 x 768") => `R13-2 (Codex 013-02): ${v}: the real wheel over ${o} at its top, middle and bottom scrolls it and leaves the camera unchanged, and at its scroll's end still leaves the camera unchanged`;
const SCENE = "R13-2 (Codex 013-02): 1120 x 768: the real wheel over open scene space (the canvas on top) still zooms the camera";
const SETTLE = 700; // the zoom's settling time (ms): the open-scene reading moves the camera well within it

const CAM = `JSON.stringify(window.__mock.sceneStats?.()?.camera?.matrix ?? null)`;
/** The scroller (its scrollTop, scrollHeight, clientHeight) and three points (top, middle, bottom) inside the part of the region on show:
 *  the region's rectangle clipped by the scroller's and by the window, read again after each scroll set (the region moves with it). */
const GEOM = (scroller, region) => `JSON.stringify((() => { const s = document.querySelector(${J(scroller)}), g = document.querySelector(${J(region)}) ?? s;
	if (!s || !g || !g.getClientRects().length) return null;
	// (clipped by every ancestor that clips: the scroller, the Layers box around the picker, the stage)
	let L = 0, T = 0, R = innerWidth, B = innerHeight;
	for (let a = g; a; a = a.parentElement) { if (a !== g && getComputedStyle(a).overflow === "visible") continue; const q = a.getBoundingClientRect(); L = Math.max(L, q.left); T = Math.max(T, q.top); R = Math.min(R, q.right); B = Math.min(B, q.bottom); }
	const top = T + 4, bot = B - 4, x = Math.min(L + Math.min(40, (R - L) / 3), innerWidth - 1);
	const pt = (f) => { const y = top + (bot - top) * f, hit = document.elementFromPoint(x, y); return { x, y, inside: Boolean(hit && g.contains(hit)), hit: hit ? (hit.id || String(hit.className)).slice(0, 40) : null }; };
	return { st: s.scrollTop, sh: s.scrollHeight, ch: s.clientHeight, pts: [pt(0.1), pt(0.5), pt(0.9)] }; })())`;
const SET = (scroller, f) => `(() => { const s = document.querySelector(${J(scroller)}); s.scrollTop = ${f === "end" ? "s.scrollHeight" : `Math.round((s.scrollHeight - s.clientHeight) * ${Number(f) || 0})`}; return s.scrollTop; })()`;
const ST = (scroller) => `document.querySelector(${J(scroller)})?.scrollTop ?? null`;

/** The four wheel readings over one overlay. → { ok, detail } */
async function wheelOver(s3, scroller, region) {
	const { ev, wait, page } = s3;
	const g = JSON.parse(await ev(GEOM(scroller, region)));
	if (!g) return { ok: false, detail: { shown: false } };
	if (g.sh - g.ch < 8) return { ok: false, detail: { notScrollable: true, sh: g.sh, ch: g.ch } };
	const steps = [], plan = [[0, 0, 120], [0.5, 1, 120], ["end", 2, -120], ["end", 2, 120]];
	for (const [at, p, dy] of plan) {
		await ev(SET(scroller, at)); await wait(80);
		const pt = JSON.parse(await ev(GEOM(scroller, region))).pts[p], c0 = await ev(CAM), s0 = await ev(ST(scroller));
		await page.mouse.move(pt.x, pt.y); await page.mouse.wheel(0, dy); await wait(SETTLE);
		const c1 = await ev(CAM), s1 = await ev(ST(scroller));
		steps.push({ at, dy, inside: pt.inside, hit: pt.hit, scrolled: s1 !== s0, from: s0, to: s1, camSame: c0 === c1 });
	}
	const ok = steps.every((s) => s.inside && s.camSame) && steps.slice(0, 3).every((s) => s.scrolled);
	return { ok, detail: { sh: g.sh, ch: g.ch, steps } };
}

test("R13-2: the wheel over scrollable overlays at 1120 x 768", mockChecks(...OVERLAYS.filter((o) => o !== FOLD).map((o) => NAME(o)), SCENE), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const { ev, wait, page } = s3;
	await fresh(s3, VIEWS.w1120);
	await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(800);
	// open scene space: the first point of a grid over the stage where the canvas itself is on top
	const free = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), c = document.querySelector("#s3-stage canvas");
		for (let j = 3; j < 9; j++) for (let i = 2; i < 9; i++) { const x = st.left + st.width * i / 10, y = st.top + st.height * j / 10; if (y > innerHeight) continue; if (document.elementFromPoint(x, y) === c) return { x, y }; } return null; })())`));
	let scene = null;
	if (free) {
		const c0 = await ev(CAM); await page.mouse.move(free.x, free.y); await page.mouse.wheel(0, 120); await wait(SETTLE);
		scene = { free, changed: (await ev(CAM)) !== c0 };
	}
	check(SCENE, Boolean(scene?.changed), J({ scene }));
	// Layers on web-01 (selected first, Y on the map): the box (its paired table in the shown band)
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y");
	await until(wait, async () => (await ev(`window.__mock.sceneStats()?.layers?.open === true`)) || null, 6000); await wait(900);
	const box = await wheelOver(s3, "#s3-layers .s3-lbox", "#s3-layers-table");
	check(NAME(OVERLAYS[0]), box.ok, J(box.detail));
	// the compare picker: "Compare with…" pressed, its results list
	await ev(`(document.querySelector("#s3-layers .s3-lbox").scrollTop = 0, document.getElementById("s3-layers-compare")?.click(), true)`); await wait(600);
	const pick = await wheelOver(s3, "#s3-layers-pick-list", "#s3-layers-pick-list");
	check(NAME(OVERLAYS[1]), pick.ok, J(pick.detail));
	await ev(`(document.getElementById("s3-layers-pick-q")?.focus(), true)`); await s3.key("Escape"); await wait(300);
	// the legend: Layers closed (Y), the legend opened by its control (it moves into More at this size: clicked there)
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y"); await wait(500);
	await ev(`(document.getElementById("s3-legend-btn")?.click(), true)`); await wait(500);
	const leg = await wheelOver(s3, "#s3-legend", "#s3-legend");
	check(NAME(OVERLAYS[2]), leg.ok, J(leg.detail));
	await ev(`(document.querySelector("#s3-legend .s3-legend-x")?.click(), true)`); await wait(300);
	// the map's list (T on the map)
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(600);
	const list = await wheelOver(s3, "#s3-list .s3-list-scroll", "#s3-list .s3-list-scroll");
	check(NAME(OVERLAYS[4]), list.ok, J(list.detail));
});

test.describe(VIEWS.z200.name, () => {
	test.use({ viewport: VIEWS.z200.viewport, deviceScaleFactor: VIEWS.z200.dpr });
	test("R13-2: the wheel over a fold list at 720 x 450 @2", mockChecks(NAME(FOLD, VIEWS.z200.name)), async ({ s3, check }) => {
		test.setTimeout(90_000);
		const { ev, wait } = s3;
		await fresh(s3, VIEWS.z200);
		await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(1200);
		// a fold group, opened by a real click at its centre
		// (the group folding the most labels, so its list overflows the short stage)
	const g = JSON.parse(await ev(`JSON.stringify((() => { const n = (b) => Number((b.textContent.match(/\\d+/) ?? ["0"])[0]); const gs = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden && g.getClientRects().length).sort((a, b) => n(b) - n(a));
			const b = gs[0]; if (!b) return null; const r = b.getBoundingClientRect(); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, n: gs.length }; })())`));
		if (g) { await s3.page.mouse.click(g.x, g.y); await wait(500); }
		const fold = await wheelOver(s3, "#s3-fold-list", "#s3-fold-list");
		check(NAME(FOLD, VIEWS.z200.name), fold.ok, J({ group: g, ...fold.detail }));
	});
});
