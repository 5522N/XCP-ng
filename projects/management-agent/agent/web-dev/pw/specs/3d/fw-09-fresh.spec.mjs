// fw-09-fresh.spec.mjs: Atlas phase 3 final fix wave, item 9 (final review M2, Task 8 fix round 1): the as-of strip (#s3-fresh, the
// freshness words hanging under the bar's left end while the caption is cut short) takes no pointer: a guest's block under it is
// clickable through it. PORT-ONLY check (tools/port-only.json), written before the fix and seen failing first.
//
// At 1440 x 900 with the dock open (the 960 px band, where the caption is cut short and the strip shows), the map is panned (Shift and
// the arrow keys, as the owner would) until a guest's block lies under the strip at a point where, the strip aside, the canvas is the
// topmost element (no label there). A real click at that point must select that guest (the selection ring sits on its block), and the
// strip must not be what the pointer hits there.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const NAME = "FW 9 (M2): the as-of strip takes no pointer: a guest's block under the freshness line (the 960 px band) is selected by a click through it";

/** A point inside the strip over a guest's block where, the strip aside, the canvas is on top; with the strip's own hit there. */
const UNDER = `JSON.stringify((() => { const f = document.getElementById("s3-fresh"), st = document.getElementById("s3-stage"), cv = st?.querySelector("canvas");
	if (!f || f.hidden || !f.getClientRects().length || !cv) return { strip: false };
	const fr = f.getBoundingClientRect(), sr = st.getBoundingClientRect();
	for (const b of window.__mock.sceneStats()?.blocks ?? []) {
		if (!b.rect || b.missing) continue;
		const x0 = Math.max(fr.left, sr.left + b.rect.x0) + 2, x1 = Math.min(fr.right, sr.left + b.rect.x1) - 2, y0 = Math.max(fr.top, sr.top + b.rect.y0) + 2, y1 = Math.min(fr.bottom, sr.top + b.rect.y1) - 2;
		if (x0 >= x1 || y0 >= y1) continue;
		for (const fx of [0.5, 0.3, 0.7]) for (const fy of [0.5, 0.3, 0.7]) {
			const x = x0 + (x1 - x0) * fx, y = y0 + (y1 - y0) * fy, stack = document.elementsFromPoint(x, y).filter((e) => e !== f && !f.contains(e));
			if (stack[0] === cv) { const hit = document.elementFromPoint(x, y); return { strip: true, name: b.name, key: b.key, x, y, hit: hit === cv ? "canvas" : hit === f || f.contains(hit) ? "strip" : hit?.id || hit?.className || hit?.tagName }; }
		}
	}
	return { strip: true, name: null }; })())`;

test("FW 9: a block under the as-of strip is clickable", mockChecks(NAME), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440);
	await until(wait, async () => (await ev(`Boolean(document.querySelector("#s3-fresh:not([hidden])"))`)) || null, 8000);
	// pan the map (Shift and the arrows) until a block lies under the strip: the fleet's top row starts a little under the strip's height
	// and right of the stage's middle, so a step or two down (each moves the scene up about 17 px), then right (each moves it left about
	// 40 px) brings a block under the strip; then a step further down and back the other way, in case the first row passed it
	let u = JSON.parse(await ev(UNDER));
	const moves = [["ArrowDown", 2], ["ArrowRight", 16], ["ArrowDown", 2], ["ArrowLeft", 16]];
	for (const [k, n] of moves) {
		for (let i = 0; i < n && u.strip && !u.name; i++) {
			await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`);
			await s3.key(k, 8); await wait(160);
			u = JSON.parse(await ev(UNDER));
		}
		if (!u.strip || u.name) break;
	}
	let ring = null;
	if (u.name) {
		await s3.click(u.x, u.y);
		ring = await until(wait, async () => { const s = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.() ?? null)`)); return s?.ring?.visible && s.ring.key === `vm:${u.key}` ? s.ring.key : null; }, 3000);
	}
	check(NAME, Boolean(u.strip && u.name && u.hit === "canvas" && ring), J({ under: u, ring }));
});
