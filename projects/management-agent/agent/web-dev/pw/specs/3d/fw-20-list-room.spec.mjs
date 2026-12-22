// fw-20-list-room.spec.mjs: Atlas phase 3 final fix wave, re-review N1 follow-up (the lead's ruling, option 3). The first N1 fix bounded
// the map's list under the whole toolbar stack (bar, freshness strip, focus row); in the default band the strip always shows, so the list
// lost its rows (1120 x 768: 3 whole rows to 1; 200 %: a 40 px scroll area to 0). The ruling draws the strip and the focus row UNDER the
// list (the list keeps clear of the bar alone), and, since the open list may then cover the urgent chip, the list's head repeats the
// urgent count. PORT-ONLY checks (tools/port-only.json), written before the change and seen failing first at 0da2430.
//
//   rows 1120   1120 x 768, the freshness strip showing and a focus mode on (Show connections on db-01): at least 3 whole rows on show
//   rows 200    720 x 450 @2 (200 %), the same: the rows' scroll area at least 40 px high (what it had before the fix wave)
//   urgent      1440 x 900 with the dock open, Layers open on web-01 (a focus for the urgent accounting) and a new fault on dns-01: with
//               the list open over the urgent chip (elementFromPoint at the chip's centre is in the list), the list's head shows the
//               chip's count in the chip's words ("N urgent outside focus")
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, inv, VIEWS, fresh, urgent } from "./fw-helpers.mjs";

const ROWS = (v, what) => `FW 20 (re-review N1, option 3): ${v}, the freshness strip showing and a focus mode on: the open list ${what}`;
const URGENT = "FW 20 (re-review N1, option 3): 1440 x 900 dock open, Layers open and an urgent guest outside it: while the open list covers the urgent chip, the list's head shows the chip's count in its words ('N urgent outside focus')";

/** Show connections on db-01 (as the scene selects, then O on the map), then T: the list open. */
async function focusAndList(s3) {
	const { ev, wait } = s3;
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "db-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await wait(400);
	await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), document.getElementById("s3-stage").focus({ preventScroll: true }), true)`);
	await s3.key("o"); await wait(400);
	await ev(`(document.getElementById("s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(700);
}
/** The list's rows' scroll area and the rows whole inside it, with the strip and the focus row on show or not. */
const ROOM = `JSON.stringify((() => { const l = document.getElementById("s3-list"), sc = l?.querySelector(".s3-list-scroll"); if (!l || l.hidden || !sc) return { open: false };
	const s = sc.getBoundingClientRect(), shown = (q) => { const e = document.querySelector(q); return Boolean(e && !e.hidden && e.getClientRects().length); };
	const whole = [...l.querySelectorAll("tr[data-sid]")].filter((r) => { if (r.hidden) return false; const b = r.getBoundingClientRect(); return b.height > 0 && b.top >= s.top - 0.5 && b.bottom <= s.bottom + 0.5; }).length;
	return { open: true, scroll: sc.clientHeight, whole, fresh: shown("#s3-fresh"), focusRow: shown("#s3-focusrow"), top: Math.round(l.getBoundingClientRect().top) }; })())`;

test.describe(VIEWS.w1120.name, () => {
	test("FW 20: room for rows (1120 x 768)", mockChecks(ROWS("1120 x 768", "shows at least 3 whole rows")), async ({ s3, check }) => {
		await fresh(s3, VIEWS.w1120);
		await focusAndList(s3);
		const r = JSON.parse(await s3.ev(ROOM));
		check(ROWS("1120 x 768", "shows at least 3 whole rows"), r.open && r.fresh && r.focusRow && r.whole >= 3, J(r));
	});
});
test.describe(VIEWS.z200.name, () => {
	test.use({ viewport: VIEWS.z200.viewport, deviceScaleFactor: VIEWS.z200.dpr });
	test("FW 20: room for rows (200 %)", mockChecks(ROWS("720 x 450 @2 (200 %)", "has a rows' scroll area at least 40 px high")), async ({ s3, check }) => {
		await fresh(s3, VIEWS.z200);
		await focusAndList(s3);
		const r = JSON.parse(await s3.ev(ROOM));
		check(ROWS("720 x 450 @2 (200 %)", "has a rows' scroll area at least 40 px high"), r.open && r.fresh && r.focusRow && r.scroll >= 40, J(r));
	});
});

test("FW 20: the urgent count in the list's head", mockChecks(URGENT), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440);
	// Layers on web-01 (selected first), by key Y
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await wait(300);
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y");
	await until(wait, async () => (await ev(`window.__mock.sceneStats()?.layers?.open === true`)) || null, 6000);
	// a new fault outside the focus: the chip counts it (one more than before)
	const n0 = (await urgent(ev)).n;
	await ev(`(${inv("dns-01")}.status = "unreachable", ${inv("dns-01")}.detail = "ssh: connect timed out after 8 s", document.dispatchEvent(new Event("vmh:refresh")), true)`);
	await until(wait, async () => { const x = await urgent(ev); return x.n === n0 + 1 ? x : null; }, 10_000, 300);
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(700);
	const u = await urgent(ev); // (the chip as it stands with the list open: covered, still in the page)
	const r = JSON.parse(await ev(`JSON.stringify((() => { const l = document.getElementById("s3-list"), c = document.getElementById("env-urgent"), cr = c?.getBoundingClientRect();
		const at = cr ? document.elementFromPoint((cr.left + cr.right) / 2, (cr.top + cr.bottom) / 2) : null, hd = document.getElementById("s3-list-urgent");
		return { open: Boolean(l && !l.hidden), covered: Boolean(at && l?.contains(at)), hit: at ? (at.id || String(at.className) || at.tagName) : null,
			head: hd && !hd.hidden && hd.getClientRects().length ? hd.textContent : null, headTitle: hd?.title ?? null }; })())`));
	check(URGENT, u.n === n0 + 1 && r.open && r.covered && r.head === `${u.n} urgent outside focus`, J({ chip: u.text, n0, n: u.n, ...r }));
});
