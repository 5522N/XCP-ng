// r14-01-count.spec.mjs: Atlas phase 3 fix round after Codex 014, item R14-1 (014-01, Major; the residual of 013-01). PORT-ONLY checks
// (tools/port-only.json), written before the fix and seen failing first.
//
// Five views by four surfaces. The surface is opened by real input (r14-helpers.mjs: a lane's card is scrolled by the wheel to "pull
// forward", which is pressed, and the card is measured as it then stands), a new fault arrives, and NOTHING is scrolled before the reading:
//   complete   at least one urgent count (the chip, or the count the surface repeats) says the new number, has its WHOLE rectangle inside
//              the window, and is on top at its centre, its edges' middles and its four corners (4 px in: the pill's ends are round)
//   operable   a real click on that control opens the urgent list above the surface (every entry on top at its centre), and the
//              surface is still open
//   200 %      selecting a guest on the map did not scroll the page (the cause of the counts lying above the window there)
//   content    the card or the fold list scrolled to its end: the count is still complete, and at least 60 px of content is on show under it (a list
//              short enough to fit whole needs no scrolling and passes as it is)
import { mockChecks } from "../../lib/s3.mjs";
import { J, until, urgent, R14_VIEWS, SURFACES, PANEL, isOpen, surfaceWithFault, testFor } from "./r14-helpers.mjs";

const NAME = (v, s) => `R14-1 (Codex 014-01): ${v.name}, ${SURFACES[s]} open and a new fault: with no scrolling first, one urgent count is complete (its whole rectangle in the window and on top) and says the new number, also with the surface scrolled to its end; a real click on it opens the urgent list above the surface, which stays open`;
/** Every urgent count on show, with whether it is complete. */
const COUNTS = (panel) => `JSON.stringify((() => { const P = document.querySelector(${J(panel)});
	const read = (el, num) => { if (!el || el.hidden || !el.getClientRects().length) return null; const r = el.getBoundingClientRect(), i = 4, mx = (r.left + r.right) / 2, my = (r.top + r.bottom) / 2;
		const inWindow = r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
		const pts = [[mx, my], [r.left + i, r.top + i], [r.right - i, r.top + i], [r.left + i, r.bottom - i], [r.right - i, r.bottom - i], [r.left + 2, my], [r.right - 2, my], [mx, r.top + 1.5], [mx, r.bottom - 1.5]];
		const onTop = pts.filter(([x, y]) => { const h = document.elementFromPoint(x, y); return h && (h === el || el.contains(h)); }).length;
		return { id: el.id, n: Number(num?.textContent), complete: inWindow && onTop === pts.length, onTop: onTop + "/" + pts.length, rect: [r.left, r.top, r.right, r.bottom].map(Math.round), x: mx, y: my }; };
	const chip = document.getElementById("env-urgent"), rep = [...(P?.querySelectorAll(".s3-urgent-rep") ?? [])].find((e) => !e.hidden && e.getClientRects().length);
	return [read(chip, chip?.querySelector(".env-urgent-n")), read(rep, rep?.querySelector(".n"))].filter(Boolean); })())`;

for (const view of R14_VIEWS) {
	const test = testFor(view);
	test.describe(`R14-1 ${view.name}`, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		for (const s of Object.keys(SURFACES)) {
			test(`R14-1: the count with ${SURFACES[s]} (${view.name})`, mockChecks(NAME(view, s)), async ({ s3, check }) => {
				test.setTimeout(120_000);
				const { ev, wait, page } = s3;
				const st = await surfaceWithFault(s3, view, s), n = st.fault?.n ?? null;
				const counts = JSON.parse(await ev(COUNTS(PANEL[s]))), good = counts.find((c) => c.complete && c.n === n) ?? null;
				// the surface scrolled to its end by script (its own scroller), read, and put back where it stood
				const SCR = `(document.querySelector(${J(s === "list" ? "#s3-list .s3-list-scroll" : PANEL[s])}))`;
				const end = JSON.parse(await ev(`JSON.stringify((() => { const p = ${SCR}; if (!p) return null; const t = p.scrollTop; p.scrollTop = p.scrollHeight; return { was: t, now: p.scrollTop, view: p.clientHeight }; })())`));
				await wait(200);
				const atEnd = JSON.parse(await ev(COUNTS(PANEL[s]))).some((c) => c.complete && c.n === n);
				// what the pinned head takes from the surface's own view, and what is left for the content
				const pin = await ev(`Math.round(document.querySelector(${J(`${PANEL[s]} .s3-pin:not([hidden])`)})?.getBoundingClientRect().height ?? 0)`);
				const room = (end?.view ?? 0) - pin;
				await ev(`(${SCR}.scrollTop = ${end?.was ?? 0}, true)`); await wait(150);
				let listOver = false, entries = null;
				if (good) {
					const again = JSON.parse(await ev(COUNTS(PANEL[s]))).find((c) => c.id === good.id);
					await page.mouse.click(again.x, again.y);
					await until(wait, async () => (await urgent(ev)).open || null, 2000);
					entries = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#env-urgent-list button[data-id]")].map((b) => { const r = b.getBoundingClientRect(), h = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return Boolean(h && b.contains(h)); }))`));
					listOver = (await urgent(ev)).open && entries.length === n && entries.every(Boolean) && (await isOpen(ev, s));
				}
				check(NAME(view, s), st.open && Boolean(st.fault) && Boolean(good) && atEnd && (s === "list" || room >= 60 || (end.now === 0 && end.was === 0)) && listOver && st.setup.pageScroll === 0,
					J({ open: st.open, fault: st.fault?.name, n, by: good?.id ?? null, counts: counts.map((c) => [c.id, c.n, c.complete, c.onTop, c.rect]), scrolled: st.setup.scrolled, page: st.setup.pageScroll, atEnd, pin, room, listOver, entries, reopened: st.reopened }));
			});
		}
	});
}
