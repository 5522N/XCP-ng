// fw-18-focus-aria.spec.mjs: Atlas phase 3 final fix wave, re-review N3 and N7 (accessibility, Minor). PORT-ONLY checks
// (tools/port-only.json), written before the fix and seen failing first at da49b1d.
//
//   N3  a toolbar control holds the keyboard's focus and the window narrows until it moves into the CLOSED overflow menu (syncOverflow):
//       the focus goes to the menu's button "more", never to the page's body. Driven from 1440 x 900 with the dock open (every control on
//       the bar) to 1120 x 768 (the last controls move into the menu), with the legend control focused (the first to move).
//   N7  the compare picker's search field (role combobox) says aria-expanded "false" while the picker is hidden and "true" while a
//       "Compare with…" pick shows it, and "false" again once Esc ends the pick.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const N3 = "FW 18 (re-review N3): a focused toolbar control that moves into the closed overflow menu (the window narrowed) hands the focus to the menu's button 'more', never to the page's body";
const N7 = "FW 18 (re-review N7): the compare picker's combobox says aria-expanded 'false' while the picker is hidden, 'true' while a pick shows it, and 'false' again after Esc";

const ACTIVE = `document.activeElement === document.body ? "body" : (document.activeElement?.id || String(document.activeElement?.className) || document.activeElement?.tagName)`;

test("FW 18: the focus follows a control into the overflow menu", mockChecks(N3), async ({ s3, check }) => {
	const { ev, wait, page } = s3;
	await fresh(s3, VIEWS.dock1440);
	const before = JSON.parse(await ev(`JSON.stringify({ onBar: document.getElementById("s3-legend-btn")?.parentElement?.classList.contains("s3-bar") ?? false, more: !document.getElementById("s3-more-wrap")?.hidden })`));
	await ev(`(document.getElementById("s3-legend-btn")?.focus(), true)`);
	const focused = await ev(ACTIVE);
	await page.setViewportSize(VIEWS.w1120.viewport);
	// the bar's ResizeObserver moves the controls; wait until the legend control is in the menu
	await until(wait, async () => (await ev(`Boolean(document.getElementById("s3-legend-btn")?.closest("#s3-more-menu"))`)) || null, 5000);
	await wait(300);
	const r = JSON.parse(await ev(`JSON.stringify({ inMenu: Boolean(document.getElementById("s3-legend-btn")?.closest("#s3-more-menu")), menuOpen: !document.getElementById("s3-more-menu")?.hidden, active: ${ACTIVE} })`));
	check(N3, before.onBar && focused === "s3-legend-btn" && r.inMenu && !r.menuOpen && r.active === "s3-more", J({ before, focused, ...r }));
});

test("FW 18: the picker's combobox says whether it is expanded", mockChecks(N7), async ({ s3, check }) => {
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.full1440);
	const aria = async () => JSON.parse(await ev(`JSON.stringify((() => { const q = document.getElementById("s3-layers-pick-q"), pk = document.getElementById("s3-layers-pick");
		return { expanded: q?.getAttribute("aria-expanded") ?? null, shown: Boolean(pk && !pk.hidden && pk.getClientRects().length) }; })())`));
	// web-01 selected (as the scene selects), then Layers by key Y
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await wait(400);
	await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y");
	await until(wait, async () => (await ev(`Boolean(document.getElementById("s3-layers-compare")?.getClientRects().length)`)) || null, 5000);
	const closed = await aria();
	await ev(`(document.getElementById("s3-layers-compare").focus(), true)`); await s3.key("Enter"); await wait(500);
	const open = await aria();
	await ev(`(document.getElementById("s3-layers-pick-q")?.focus(), true)`); await s3.key("Escape"); await wait(500);
	const after = await aria();
	check(N7, !closed.shown && closed.expanded === "false" && open.shown && open.expanded === "true" && !after.shown && after.expanded === "false", J({ closed, open, after }));
});
