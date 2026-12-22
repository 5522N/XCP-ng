// fw-17-panels-below-toolbar.spec.mjs: Atlas phase 3 final fix wave, re-review N1 (Important). Commit 4ae452d drew the toolbar at
// z-index 6 (above every stage panel, so the urgent chip stays above the Layers box: item 1). Since then the toolbar, the freshness strip
// and the focus row that hang from it painted over the panels that open under them: the guest card, a fold list and the map's list.
// PORT-ONLY checks (tools/port-only.json), written before the fix and seen failing first at 1d45244.
// The lead's ruling (option 3, after the first fix left the list no room for a row at 200 %): the strip and the focus row are no longer
// children of the bar; they are drawn UNDER these panels (and above the Layers box), and the panels keep clear of the bar alone. The
// checks follow the ruling: below the bar, and on top of the strip and the row.
//
// With a focus mode on (Show connections on db-01: the focus row shows), at 1440 x 900 with the dock open (the 960 px band) and at
// 200 % (720 x 450 at device scale 2), each panel opened in turn:
//   list       T on the map
//   card       Enter on the label nearest the stage's top (the card is placed beside its guest, so near the top: where it was covered)
//   fold list  the fold group nearest the stage's top, clicked (its list is placed beside the group)
// and for each:
//   1. the panel's top is at or below the BAR's bottom, from the bar's own rectangle (never from the CSS variable under test);
//   2. elementFromPoint at the centre of the panel's × (the fold list has none: its first guest button) and of its head (the fold list:
//      its "N guests folded here" line) is the panel itself or inside it, with the strip and the focus row made hit-testable for the
//      reading (pointer-events auto on them and their children, a test-only style removed after): the strip lets the pointer through,
//      so without that a hit test could not see the strip painted over the panel.
// A panel that cannot be opened near the top in a view (no fold group shows) fails the check with "not opened": never a silent pass.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, VIEWS, fresh } from "./fw-helpers.mjs";

const NAME = (panel, v) => `FW 17 (re-review N1): ${v}: with a focus mode on, the ${panel} opens below the bar and over the freshness strip and the focus row: its × and head are on top`;
const PANELS = ["list", "card", "fold list"];

/** The panel's rectangle, the toolbar stack's bottom and the two hit tests, read in ONE evaluate. `sel` = the panel, `x` its × (or
 *  first control), `head` its head. */
const MEASURE = (sel, x, head) => `JSON.stringify((() => {
	// (a stacked page at 200 %: the map region brought to the window's top first, as the owner would scroll to it)
	document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" });
	const R = (e) => (e && !e.hidden && e.getClientRects().length ? e.getBoundingClientRect() : null);
	const p = document.querySelector(${J(sel)}), pr = R(p);
	const parts = { bar: R(document.querySelector("#tab-3d .s3-bar")), fresh: R(document.querySelector("#s3-fresh")), row: R(document.querySelector("#s3-focusrow")) };
	const barBottom = parts.bar.bottom;
	const css = document.createElement("style"); css.textContent = "#s3-fresh, #s3-fresh *, #s3-focusrow, #s3-focusrow * { pointer-events: auto !important; }"; document.head.append(css);
	const hit = (q) => { const e = p?.querySelector(q), r = R(e); if (!r) return { shown: false };
		const at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
		return { shown: true, own: Boolean(at && p.contains(at)), hit: at ? (at.id || String(at.className) || at.tagName) : null }; };
	const out = { open: Boolean(pr), top: pr ? Math.round(pr.top * 10) / 10 : null, barBottom: Math.round(barBottom * 10) / 10,
		parts: Object.fromEntries(Object.entries(parts).map(([k, r]) => [k, r ? [r.left, r.top, r.right, r.bottom].map(Math.round) : null])),
		x: hit(${J(x)}), head: hit(${J(head)}) };
	css.remove();
	return out;
})())`;
const judge = (m) => m.open && m.top >= m.barBottom - 0.5 && m.x.shown && m.x.own && m.head.shown && m.head.own;

for (const view of [VIEWS.dock1440, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`FW 17: the card, fold list and list open below the toolbar stack (${view.name})`, mockChecks(...PANELS.map((p) => NAME(p, view.name))), async ({ s3, check }) => {
			test.setTimeout(90_000);
			const { ev, wait } = s3;
			await fresh(s3, view);
			// a focus mode: Show connections on db-01 (selected as the scene selects, then O on the map)
			await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "db-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
			await wait(400);
			await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), document.getElementById("s3-stage").focus({ preventScroll: true }), true)`);
			await s3.key("o"); await wait(400);
			const focusOn = await ev(`Boolean(document.querySelector("#s3-focusrow") && !document.querySelector("#s3-focusrow").hidden)`);

			// the list: T on the map
			await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(700);
			const list = JSON.parse(await ev(MEASURE("#s3-list", ".s3-list-head .s3-close", ".s3-list-head")));
			check(NAME("list", view.name), focusOn && judge(list), J({ focusOn, ...list }));
			await ev(`(document.getElementById("s3-list").hidden || document.querySelector("#s3-list .s3-close")?.click(), true)`); await wait(300);

			// the card: Enter on the guest label nearest the stage's top (shown, not the toolbar's)
			const key = await ev(`(() => { const ls = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")].filter((b) => b.getClientRects().length && getComputedStyle(b).opacity !== "0");
				ls.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top); return ls[0]?.dataset.key ?? null; })()`);
			await ev(`(document.querySelector('.s3-lbl[data-key="${key}"]')?.focus({ preventScroll: true }), true)`); await s3.key("Enter"); await wait(700);
			const card = JSON.parse(await ev(MEASURE("#s3-card", ".s3-card-head .s3-close", ".s3-card-title")));
			check(NAME("card", view.name), focusOn && judge(card), J({ focusOn, key, ...card }));
			await ev(`(document.getElementById("s3-card").hidden || document.querySelector("#s3-card .s3-close")?.click(), true)`); await wait(300);

			// a fold list: the fold group nearest the stage's top (the groups follow the labels' layout, which settles after the card
			// closed: a group may be re-formed under the click, so up to three tries, each measured as soon as its list shows)
			let fold = null, fl = null;
			await wait(800);
			for (let i = 0; i < 3 && !fl?.open; i++) {
				fold = await ev(`(() => { const gs = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden && g.getClientRects().length);
					gs.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top); if (!gs[0]) return null; gs[0].click(); return gs[0].textContent; })()`);
				await wait(250);
				// (R13-1: the fold list's first button may now be its repeated urgent count, hidden unless an urgent guest lies outside the
				// focus; the first GUEST entry is what this check meant by "its first guest button")
				fl = JSON.parse(await ev(MEASURE("#s3-fold-list", ".s3-fold-item", ".label")));
				if (!fl.open) await wait(500);
			}
			check(NAME("fold list", view.name), focusOn && fold !== null && judge(fl), J({ focusOn, fold: fold ?? "not opened: no fold group shows", ...fl }));
		});
	});
}
