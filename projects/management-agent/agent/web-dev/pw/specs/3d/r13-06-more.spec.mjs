// r13-06-more.spec.mjs: Atlas phase 3 fix round after Codex 013, item R13-6 (Codex 013 section 3, "More stays open after choosing
// legend"; 010-04's residual): a choice in the toolbar's overflow menu CLOSES the menu. PORT-ONLY checks (tools/port-only.json), written
// before the fix and seen failing first.
//   pointer   fresh preferences; "more" clicked, then "legend" in the menu, both by the real pointer at their centres: the menu is closed
//             and the legend on show; then the legend's × is clicked AT ONCE by the real pointer (no Esc, no other click first): it must
//             be on top at its centre (Codex 013 saw the open menu over it) and the legend closes
//   keyboard  the same by keys: focus on "more", Enter, Tab to "legend", Enter: the menu is closed and the focus is inside the opened
//             legend (on its ×); Enter there closes the legend. Then a TOGGLE (labels): "more", Enter, Tab to "labels", Enter: the
//             menu is closed, the labels' mode moved on, and the focus is back on "more"
// At 1120 x 768 and at 720 x 450 @2 (200 %), where the legend control lives in the menu.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const N = {
	pointer: (v) => `R13-6 (Codex 013): ${v}: choosing legend in the More menu by the real pointer closes the menu and opens the legend, and the legend's × is then on top and closes it at the first real click`,
	keyboard: (v) => `R13-6 (Codex 013): ${v}: by keyboard, Enter on legend in the More menu closes the menu and puts the focus on the opened legend's ×; Enter on labels (a toggle) closes the menu and gives the focus back to More`,
};
/** Where an element is and whether it is on top at its centre (the page scrolled to the stage first). */
const AT = (sel) => `JSON.stringify((() => { const b = document.querySelector(${J(sel)}); if (!b || !b.getClientRects().length) return { shown: false };
	const r = b.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, hit = document.elementFromPoint(x, y);
	return { shown: true, x, y, top: Boolean(hit && (hit === b || b.contains(hit))), hit: hit ? (hit.id || String(hit.className)) : null }; })())`;
const STATE = `JSON.stringify({ menuOpen: Boolean(document.querySelector("#s3-more-menu:not([hidden])")), legend: Boolean(document.querySelector("#s3-legend:not([hidden])")),
	inMenu: { legend: Boolean(document.querySelector("#s3-more-menu #s3-legend-btn")), labels: Boolean(document.querySelector("#s3-more-menu #s3-labels-btn")) },
	active: document.activeElement?.id || String(document.activeElement?.className ?? ""), inLegend: Boolean(document.activeElement?.closest?.("#s3-legend")),
	labels: document.getElementById("s3-labels-btn")?.textContent ?? null })`;

for (const view of [VIEWS.w1120, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`R13-6: a More menu choice closes the menu (${view.name})`, mockChecks(N.pointer(view.name), N.keyboard(view.name)), async ({ s3, check }) => {
			test.setTimeout(90_000);
			const { ev, wait } = s3;
			await fresh(s3, view);
			await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(600);
			const st = async () => JSON.parse(await ev(STATE));
			const at = async (sel) => JSON.parse(await ev(AT(sel)));
			// pointer: more, then legend, then the legend's × at once
			const s0 = await st();
			const more = await at("#s3-more");
			if (more.top) await s3.page.mouse.click(more.x, more.y);
			await wait(250);
			const item = await at("#s3-legend-btn");
			if (item.top) await s3.page.mouse.click(item.x, item.y);
			await wait(350);
			const s1 = await st();
			const x = await at("#s3-legend .s3-legend-x");
			if (x.top) await s3.page.mouse.click(x.x, x.y);
			await wait(300);
			const s2 = await st();
			check(N.pointer(view.name), s0.inMenu.legend && more.top && item.top && !s1.menuOpen && s1.legend && x.top && !s2.legend && !s2.menuOpen,
				J({ inMenu: s0.inMenu, more: more.top, item: item.top, afterChoice: s1, x: { top: x.top, hit: x.hit }, afterX: { legend: s2.legend, menuOpen: s2.menuOpen } }));
			// tidy (so a red pointer part does not cascade): the menu closed (Esc in it) and the legend closed (its × pressed)
			if ((await st()).menuOpen) { await ev(`(document.querySelector("#s3-more-menu button")?.focus(), true)`); await s3.key("Escape"); await wait(150); }
			if ((await st()).legend) { await ev(`(document.querySelector("#s3-legend .s3-legend-x")?.click(), true)`); await wait(200); }
			// keyboard: more, Enter, Tab until legend, Enter
			const tabTo = async (id) => { for (let i = 0; i < 12; i++) { if ((await ev(`document.activeElement?.id ?? ""`)) === id) return true; await s3.key("Tab"); await wait(40); } return false; };
			await ev(`(document.getElementById("s3-more").focus(), true)`); await s3.key("Enter"); await wait(200);
			const k0 = await tabTo("s3-legend-btn");
			await s3.key("Enter"); await wait(350);
			const k1 = await st();
			const kx = k1.active.includes("s3-legend-x");
			if (kx) { await s3.key("Enter"); await wait(250); }
			const k2 = await st();
			// a toggle: labels
			await ev(`(document.getElementById("s3-more").focus(), true)`); await s3.key("Enter"); await wait(200);
			const k3 = await tabTo("s3-labels-btn");
			const before = (await st()).labels;
			await s3.key("Enter"); await wait(300);
			const k4 = await st();
			check(N.keyboard(view.name), k0 && !k1.menuOpen && k1.legend && k1.inLegend && kx && !k2.legend && k3 && !k4.menuOpen && k4.labels !== before && k4.active === "s3-more",
				J({ reachedLegend: k0, afterLegend: k1, closedByEnter: !k2.legend, reachedLabels: k3, labels: [before, k4.labels], afterToggle: { menuOpen: k4.menuOpen, active: k4.active } }));
		});
	});
}
