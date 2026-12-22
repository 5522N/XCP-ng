// fw-12-list-t.spec.mjs: Atlas phase 3 final fix wave, item 12 (Task 4 review M3): T pressed on a row of the map's list closes the list
// and KEEPS the keyboard's place: the focus goes to the toolbar's list control (or, while that control sits in the closed overflow
// menu, to the map itself), never to the page's body. PORT-ONLY checks (tools/port-only.json), written before the fix and seen
// failing first. At 1440 x 900 with the dock open (the list control on the bar) and at 200 % (where it may be in the overflow menu).
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, VIEWS, fresh } from "./fw-helpers.mjs";

const NAME = (v) => `FW 12 (T4 M3): ${v}: T on a row of the map's list closes the list and the focus stays in the map region (the list control, or the map when that control is in the closed overflow menu), never the page's body`;

for (const view of [VIEWS.dock1440, VIEWS.z200]) {
	test.describe(view.name, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`FW 12: T on a list row keeps the focus (${view.name})`, mockChecks(NAME(view.name)), async ({ s3, check }) => {
			const { ev, wait } = s3;
			await fresh(s3, view);
			await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(400);
			const open = await ev(`!document.getElementById("s3-list").hidden`);
			await ev(`(document.getElementById("s3-list-q").focus({ preventScroll: true }), true)`); await s3.key("ArrowDown"); await wait(150); await s3.key("ArrowDown"); await wait(150);
			const onRow = await ev(`Boolean(document.activeElement?.closest?.("#s3-list-body tr[data-sid]"))`);
			await s3.key("t"); await wait(400);
			const r = JSON.parse(await ev(`JSON.stringify({ closed: document.getElementById("s3-list").hidden, active: document.activeElement === document.body ? "body" : document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
				inRegion: Boolean(document.activeElement?.closest?.("#tab-3d")), listBtnShown: Boolean(document.getElementById("s3-list-btn")?.getClientRects().length) })`));
			const want = r.listBtnShown ? r.active === "s3-list-btn" : r.inRegion && r.active !== "body";
			check(NAME(view.name), open && onRow && r.closed && want, J({ open, onRow, ...r }));
		});
	});
}
