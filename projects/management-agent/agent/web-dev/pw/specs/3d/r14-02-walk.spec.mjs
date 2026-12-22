// r14-02-walk.spec.mjs: Atlas phase 3 fix round after Codex 014, item R14-2 (014-02, Major; the residual of 013-01). PORT-ONLY checks
// (tools/port-only.json), written before the fix and seen failing first.
//
// FULL Tab circuits, forwards and backwards, with each of four surfaces open over the map (opened by real input, a new fault in:
// r14-helpers.mjs), at the five views. A circuit ends when a stop comes round again. At every stop:
//   covered    the focused element is outside the surface and the surface is on top at its centre (outside the window, where there is no
//              hit test, the rectangles decide); a guest's or a network's label must be clear of the surface with its WHOLE rectangle,
//              since a name half under a card does not say where the keyboard is. Read right after the press (25 ms: one drawn frame) and
//              again 400 ms after it. In the suite the second reading is taken at every fifth label (and wherever the first was covered);
//              with R14_FULL=1 at every stop
//   refresh    on three labels of the forward circuit (R14_FULL=1: every fourth) a fleet read lands ("vmh:refresh", waited for): the
//              keyboard is still on that label and it is still clear
// And over the whole circuit: the selection and the camera are as they were, the map's stage was never scrolled inside itself, the stage
// and the surface's own controls were reached, and if the surface closed by itself the focus survived that. The detail gives the distinct
// guests reached (labels and fold groups' guests apart), so a walk made clean by taking guests out of it shows.
import { test as base, mockChecks } from "../../lib/s3.mjs";
import { J, until, R14_VIEWS, SURFACES, PANEL, isOpen, surfaceWithFault, testFor } from "./r14-helpers.mjs";
import { appendFileSync } from "node:fs";

const FULL = process.env.R14_FULL === "1";
const NAME = (v, s) => `R14-2 (Codex 014-02): ${v.name}, ${SURFACES[s]} open: a full Tab circuit each way never puts the focus behind the surface (right after the press, 400 ms later, and after a fleet read lands on a focused label), and leaves the selection and the camera as they were`;
const URG = ["env-urgent", "s3-list-urgent", "s3-card-urgent", "s3-fold-urgent"];

/** The focused element now, against the surface. */
const STOP = (panel) => `JSON.stringify((() => { const P = document.querySelector(${J(panel)}), a = document.activeElement; window.__r14 ??= new Map();
	if (!a || a === document.body || a === document.documentElement) return { name: "(page body)", idx: -1 };
	if (!window.__r14.has(a)) window.__r14.set(a, window.__r14.size);
	const r = a.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, inW = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight, h = inW ? document.elementFromPoint(x, y) : null;
	const q = P && !P.hidden && P.getClientRects().length ? P.getBoundingClientRect() : null, inP = Boolean(P?.contains(a)), label = a.classList.contains("s3-lbl");
	const geo = Boolean(q && x >= q.left && x <= q.right && y >= q.top && y <= q.bottom), touch = Boolean(q && r.left < q.right - 1 && r.right > q.left + 1 && r.top < q.bottom - 1 && r.bottom > q.top + 1);
	return { idx: window.__r14.get(a), key: a.dataset?.key ?? null, label, fold: a.classList.contains("s3-fold") ? a.dataset.keys : null, name: a.id || (a.dataset?.key ? a.textContent.replace(/\\s+/g, " ").trim().slice(0, 24) : (a.getAttribute("aria-label") || a.textContent || a.tagName).replace(/\\s+/g, " ").trim().slice(0, 30)),
		inP, map: Boolean(a.closest("#tab-3d")), covered: !inP && a.id !== "s3-stage" && ((inW ? Boolean(h && P?.contains(h)) : geo) || (label && touch)), centre: !inP && a.id !== "s3-stage" && (inW ? Boolean(h && P?.contains(h)) : geo) }; })())`;
/** What a walk must leave alone. */
const STILL = `JSON.stringify((() => { const s = window.__mock.sceneStats(), st = document.querySelector("#s3-stage"); return { sel: window.__mock.selection?.()?.uuid ?? null, cam: s.camera, scroll: [st.scrollLeft, st.scrollTop] }; })())`;

/** One circuit. */
async function circuit(s3, s, dir, refreshAt) {
	const { ev, wait, page } = s3, read = async () => JSON.parse(await ev(STOP(PANEL[s])));
	const out = { dir, presses: 0, wrapped: false, covered: [], centre: 0, stay: 0, refreshed: 0, refreshBad: [], closedAt: null, focusLost: [], guests: new Set(), folded: new Set(), stage: false, own: 0, urgent: [] };
	await ev(`(window.__r14 = new Map(), true)`);
	const seen = new Set();
	let labels = 0, open = await isOpen(ev, s);
	for (let i = 0; i < 320; i++) {
		await page.keyboard.press(dir); await wait(25);
		const x = await read();
		if (x.idx >= 0 && seen.has(x.idx)) { out.wrapped = true; break; }
		if (x.idx >= 0) seen.add(x.idx);
		out.presses++;
		if (x.label) { labels++; if (x.key.startsWith("vm:")) out.guests.add(x.key.slice(3)); }
		for (const k of (x.fold ?? "").split(" ")) if (k) out.folded.add(k.slice(3));
		if (x.name === "s3-stage") out.stage = true;
		if (x.inP) out.own++;
		if (URG.includes(x.name)) out.urgent.push(x.name);
		// (a surface that closed by itself: where, and is the keyboard still on something?)
		if (open && !(await isOpen(ev, s))) { open = false; await wait(100); const y = await read(); out.closedAt = `${i + 1}: ${x.name}`; if (y.idx < 0) out.focusLost.push(x.name); }
		let y = null;
		if (x.covered || FULL || (x.label && labels % 5 === 0)) { await wait(x.covered || FULL || x.label ? 375 : 0); y = await read(); if (x.idx >= 0 && y.idx < 0) out.focusLost.push(x.name); }
		if (x.covered || y?.covered) { out.covered.push(`${x.name}${x.centre || y?.centre ? "" : " (part)"}`); if (x.centre || y?.centre) out.centre++; if (y?.covered) out.stay++; }
		if (x.label && refreshAt(labels)) {
			await ev(`(window.__r14land = 0, document.addEventListener("vmh:fleet", () => { window.__r14land++; }, { once: true }), document.dispatchEvent(new Event("vmh:refresh")), true)`);
			if (await until(wait, async () => (await ev(`window.__r14land`)) || null, 6000, 50)) out.refreshed++;
			await wait(350);
			const z = await read();
			if (z.key !== x.key || z.covered) out.refreshBad.push(`${x.name} -> ${z.name}${z.covered ? " covered" : ""}`);
		}
	}
	return out;
}

for (const view of R14_VIEWS) {
	const test = testFor(view);
	test.describe(`R14-2 ${view.name}`, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		for (const s of Object.keys(SURFACES)) {
			test(`R14-2: the walk with ${SURFACES[s]} (${view.name})`, mockChecks(NAME(view, s)), async ({ s3, check }) => {
				test.setTimeout(FULL ? 400_000 : 150_000);
				const { ev } = s3;
				const st = await surfaceWithFault(s3, view, s);
				const before = JSON.parse(await ev(STILL));
				const fwd = await circuit(s3, s, "Tab", FULL ? (n) => n % 4 === 2 : (n) => n === 1 || n === 9 || n === 17);
				let reloaded = false, mid = JSON.parse(await ev(STILL)), b2 = before;
				if (!(await isOpen(ev, s))) { reloaded = true; await surfaceWithFault(s3, view, s); b2 = JSON.parse(await ev(STILL)); }
				const back = await circuit(s3, s, "Shift+Tab", () => false);
				const after = JSON.parse(await ev(STILL));
				const still = J(before) === J(mid) && J(b2) === J(after) && [...mid.scroll, ...after.scroll].every((x) => x === 0);
				const row = { view: view.name, s, open: st.open, fault: st.fault?.name ?? null, still, scroll: [mid.scroll, after.scroll], reloaded,
					w: [fwd, back].map((w) => ({ presses: w.presses, wrapped: w.wrapped, covered: w.covered, centre: w.centre, stay: w.stay, guests: w.guests.size, all: new Set([...w.guests, ...w.folded]).size, closed: w.closedAt, lost: w.focusLost, refreshed: w.refreshed, bad: w.refreshBad, urgent: w.urgent, stage: w.stage })) };
				if (process.env.R14_TABLE) appendFileSync(process.env.R14_TABLE, `${J(row)}\n`);
				const ok = st.open && Boolean(st.fault) && still && [fwd, back].every((w) => w.wrapped && w.covered.length === 0 && w.refreshBad.length === 0 && w.focusLost.length === 0 && w.stage && w.own > 0 && w.urgent.length > 0) && fwd.refreshed >= 1;
				const moved = still ? undefined : [[before, mid], [b2, after]].map(([x, y]) => ({ sel: x.sel === y.sel, scroll: y.scroll, cam: J(x.cam) === J(y.cam) ? true : [x.cam, y.cam].map((c) => J(c).slice(0, 90)) }));
				check(NAME(view, s), ok, J({ still, moved, w: row.w.map((w) => [w.presses, w.covered.length, w.stay, `guests ${w.guests}/${w.all}`, w.covered.slice(0, 5), w.closed, w.lost, w.bad.slice(0, 3)]), reloaded }));
			});
		}
	});
}

// (found by this round's own full gate: 1 walk in 60 read "backups" as covered for one reading) A vm-stats sample rewrites a folded guest's
// line, the open list grows and moves over the focused label, and only the next frame seated the label again. Read at the microtask after
// each change of the list, which is before any frame: it does not depend on when a reading happens to fall.
const STEP = `R14-2 (Codex 014-02): 1120 x 768, a fold list open and the keyboard on the backups label: when a guest's new sample refills and moves the list, the label is clear of it in the same step, not one frame later`;
base("R14-2: the list moves under a focused label", mockChecks(STEP), async ({ s3, check }) => {
	base.setTimeout(120_000);
	const { ev, wait } = s3, st = await surfaceWithFault(s3, R14_VIEWS[2], "fold");
	await ev(`(() => { const L = document.querySelector("#s3-fold-list"), a = document.querySelector('.s3-lbl[data-key="c:backups"]'), R = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
		window.__r14m = []; a.focus({ preventScroll: true }); let last = R(L).join();
		new MutationObserver(() => { const q = R(L), r = R(a); if (q.join() === last || L.hidden) return; last = q.join(); window.__r14m.push({ list: q, label: r, on: document.activeElement === a, over: r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1] }); }).observe(L, { attributes: true, childList: true, subtree: true });
		return true; })()`);
	// (one guest is sampled every 10 s, in the scene's own order: the first folded one comes round after about 20 s)
	const moves = await until(wait, async () => { const m = JSON.parse(await ev(`JSON.stringify(window.__r14m)`)); return m.length ? m : null; }, 60_000, 250);
	check(STEP, st.open && Boolean(moves?.length) && moves.every((m) => m.on && !m.over), J(moves));
});
