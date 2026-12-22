// r13-fr1.spec.mjs: Atlas phase 3, R13 fix round 1 (the task review's three Important findings, r013-review.md). PORT-ONLY checks
// (tools/port-only.json), written before the fixes.
//
// I1  The urgent chip comes back into the Tab order after the band collapses: at 1120 x 768, with Show connections on web-01 (the chip
//     shows) an open panel covers the chip, so the covered-control sync takes it out of the Tab order: the map's list (T) first, else
//     (it does not reach the chip at this size: seen in the first run) the card of the guest label nearest the chip, by a real click.
//     Then V collapses the band and the chip moves into the collapsed strip, where nothing covers it: it must carry no covered mark,
//     have its tabindex back (>= 0) and be the element Tab lands on from the focusable just before it. Then V shows the band again, the
//     panel is closed (its ×), and the same must hold for the chip back in the focus row.
// I2  The stage itself (#s3-stage, the map's own keyboard target) never leaves the Tab order because a panel covers its centre: at
//     720 x 450 @2, with a guest card, a fold list (with the band full: in the shown band a fold list sits beside its group, past the
//     centre; seen in the first run) or the map's list covering the stage's centre (checked first: a panel that does not cover it fails
//     the check, never passes it), the stage carries no covered mark, keeps tabindex 0 and is reached by Tab from the
//     focusable just before it.
// I3  The wheel over an overlay that does NOT overflow leaves the camera alone (before R13-2 the card was exempt whatever its content):
//     at 1440 x 900 full width with the band full (in the shown band the card and the box overflow: seen in the first run), a guest card, the Layers box, the compare picker's results (narrowed to one guest) and a fold list, each
//     checked not to overflow first (an overlay that overflows here fails the check as "overflows": that case is R13-2's), then the REAL
//     wheel at a point inside it on top: the camera matrix is unchanged after the zoom's settling time.
//
// "Reached by Tab" is measured, not assumed: the page lists the sequentially focusable elements in document order (tabIndex >= 0, not
// disabled, rendered, not visibility hidden), focuses the one just before the target, and one real Tab must land on the target. A Tab
// walk alone cannot see an element that went missing from the order, so the tabindex and the mark are asserted too.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, VIEWS, fresh, onTop, keyOnLabel, vmKey } from "./fw-helpers.mjs";

const N1 = {
	strip: "R13 fix round 1 (review I1): 1120 x 768: the urgent chip covered by an open panel (the list, else a guest card), then the band collapsed (V): the chip in the collapsed strip has its tabindex back and is reached by Tab",
	row: "R13 fix round 1 (review I1): 1120 x 768: the band shown again (V) and the panel closed: the chip in the focus row has its tabindex back and is reached by Tab",
};
const SURF2 = { card: "a guest card", fold: "a fold list", list: "the map's list" };
const N2 = (s) => `R13 fix round 1 (review I2): 720 x 450 @2 (200 %): with ${SURF2[s]} covering the stage's centre, the stage keeps tabindex 0, carries no covered mark and is reached by Tab`;
const SURF3 = { card: "a guest card", box: "the Layers box", pick: "the compare picker's results (one guest)", fold: "a fold list" };
const N3 = (s) => `R13 fix round 1 (review I3): 1440 x 900 full width: the real wheel over ${SURF3[s]} that does not overflow leaves the camera unchanged`;
const SETTLE = 700; // the zoom's settling time (ms), as R13-2's spec
const CAM = `JSON.stringify(window.__mock.sceneStats?.()?.camera?.matrix ?? null)`;

/** Focus the sequentially focusable element just before `sel` (document order), so one Tab should land on `sel`. → the target's state */
const PREP = (sel) => `JSON.stringify((() => { const t = document.querySelector(${J(sel)});
	if (!t) return { exists: false };
	const ok = (e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden" && !e.closest("[hidden], [inert]");
	const all = [...document.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]")].filter((e) => e === t || ok(e));
	const i = all.indexOf(t), prev = i > 0 ? all[i - 1] : null;
	prev?.focus({ preventScroll: true });
	return { exists: true, tabIndex: t.tabIndex, marked: t.dataset.s3Covered !== undefined, shown: t.getClientRects().length > 0, inList: i >= 0 && ok(t),
		prev: prev ? (prev.id || String(prev.className)).slice(0, 30) : null, focusedPrev: Boolean(prev && document.activeElement === prev) }; })())`;
/** The target's tab state, then one real Tab from the element before it. → { ...state, reached } */
async function tabProbe(s3, sel) {
	const st = JSON.parse(await s3.ev(PREP(sel)));
	if (!st.exists) return st;
	await s3.key("Tab"); await s3.wait(60);
	const reached = await s3.ev(`document.activeElement === document.querySelector(${J(sel)})`);
	return { ...st, reached, ok: st.tabIndex >= 0 && !st.marked && st.shown && Boolean(reached) };
}

test("R13 fix round 1, I1: the urgent chip back in the Tab order after a collapse (1120 x 768)", mockChecks(N1.strip, N1.row), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.w1120);
	await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(900);
	// Show connections on web-01 (selected first: O acts on the selection), so the chip shows
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`); await wait(300);
	const wk = String(await vmKey(ev, "web-01"));
	await keyOnLabel(s3, wk.startsWith("vm:") ? wk : `vm:${wk}`, "o"); await wait(600);
	// a panel over the chip: the list (T) first; if it does not cover the chip's centre at this size, the card of the guest label nearest
	// the chip (a real click), as R13-1's checks found at 1120 x 768. The panel used is said in the detail.
	const CHIP = `JSON.stringify((() => { const c = document.getElementById("env-urgent"), r = c?.getBoundingClientRect(); const P = ["#s3-list", "#s3-card"].map((q) => document.querySelector(q)).find((p) => p && !p.hidden && p.getClientRects().length);
		return { shown: Boolean(c && !c.hidden && c.getClientRects().length), marked: c?.dataset.s3Covered !== undefined, tabIndex: c?.tabIndex ?? null, list: Boolean(document.querySelector("#s3-list:not([hidden])")), card: Boolean(document.querySelector("#s3-card:not([hidden])")),
			chip: r ? [r.left, r.top, r.right, r.bottom].map(Math.round) : null, panel: P ? [P.id, ...(() => { const q = P.getBoundingClientRect(); return [q.left, q.top, q.right, q.bottom].map(Math.round); })()] : null }; })())`;
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); await wait(900);
	let before = JSON.parse(await ev(CHIP)), via = "list";
	// (R14-4 moved the labels a little: the nearest label's card may open on its other side, clear of the chip; then the next nearest is tried,
	// up to six. A set-up only: the case under test still needs a panel that really marked the chip, `pre` below)
	for (let i = 0; i < 6 && !before.marked; i++) {
		await ev(`(document.querySelector("#s3-card:not([hidden]) .s3-close")?.click(), true)`); await wait(200);
		await ev(`(document.querySelector("#s3-list:not([hidden]) .s3-close")?.click(), true)`); await wait(500);
		const lbl = JSON.parse(await ev(`JSON.stringify((() => { const c = document.getElementById("env-urgent").getBoundingClientRect(), cx = (c.left + c.right) / 2, cy = (c.top + c.bottom) / 2;
			const els = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")].filter((e) => !e.hidden && !e.classList.contains("hid") && e.getClientRects().length);
			const d = (e) => { const r = e.getBoundingClientRect(); return Math.hypot((r.left + r.right) / 2 - cx, (r.top + r.bottom) / 2 - cy); };
			els.sort((a, b) => d(a) - d(b)); for (const e of els) delete e.dataset.r13f; if (!els[${i}]) return null; els[${i}].dataset.r13f = "1"; return true; })())`));
		const top = lbl ? await onTop(ev, `#s3-labels .s3-lbl.vm[data-r13f="1"]`) : { shown: false };
		if (top.shown && top.top) await s3.page.mouse.click(top.x, top.y); else await ev(`(document.querySelector('#s3-labels .s3-lbl.vm[data-r13f="1"]')?.click(), true)`);
		await wait(900); before = JSON.parse(await ev(CHIP)); via = "card";
	}
	// V on the stage: the band collapses and the chip moves into the strip
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("v"); await wait(1000);
	const inStrip = await ev(`Boolean(document.getElementById("env-urgent")?.closest("#env-strip"))`);
	const strip = await tabProbe(s3, "#env-urgent");
	// V again (from the page itself: the stage is hidden while collapsed): the band comes back; then the list is closed by its ×
	await ev(`(document.activeElement?.blur?.(), true)`); await s3.key("v"); await wait(1500);
	const listAgain = await ev(`Boolean(document.querySelector("#s3-list:not([hidden]), #s3-card:not([hidden])"))`);
	await ev(`(document.querySelector("#s3-list:not([hidden]) .s3-close")?.click(), document.querySelector("#s3-card:not([hidden]) .s3-close")?.click(), true)`); await wait(900);
	const inRow = await ev(`Boolean(document.getElementById("env-urgent")?.closest("#s3-focusrow, #s3-urgent-slot"))`);
	const row = await tabProbe(s3, "#env-urgent");
	const pre = before.shown && before.marked && (before.list || before.card); // (the case under test: a panel really took the chip out of the order)
	check(N1.strip, pre && inStrip && Boolean(strip.ok), J({ via, before, inStrip, strip }));
	check(N1.row, pre && inRow && Boolean(row.ok), J({ before, listAgain, inRow, row }));
});

test.describe(VIEWS.z200.name, () => {
	test.use({ viewport: VIEWS.z200.viewport, deviceScaleFactor: VIEWS.z200.dpr });
	for (const s of ["card", "fold", "list"]) {
		test(`R13 fix round 1, I2: the stage stays in the Tab order with ${SURF2[s]} over its centre`, mockChecks(N2(s)), async ({ s3, check }) => {
			test.setTimeout(90_000);
			const { ev, wait, page } = s3;
			// (the fold list with the band full: in the shown band at this size a fold list sits beside its group, past the stage's centre)
			await fresh(s3, VIEWS.z200, s === "fold" ? "#theme=dark&tab=environment&band=full" : undefined);
			await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(1200);
			let how = null;
			if (s === "list") { await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("t"); how = "T"; }
			else {
				// the guest label (or the fold group: the one folding the most) nearest the stage's centre, opened by a real click
				const sel = s === "card" ? "#s3-labels .s3-lbl.vm" : "#s3-stage .s3-fold";
				const t = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), cx = (st.left + st.right) / 2, cy = (st.top + st.bottom) / 2;
					const els = [...document.querySelectorAll(${J(sel)})].filter((e) => !e.hidden && !e.classList.contains("hid") && e.getClientRects().length);
					const d = (e) => { const r = e.getBoundingClientRect(); return Math.hypot((r.left + r.right) / 2 - cx, (r.top + r.bottom) / 2 - cy); };
					els.sort((a, b) => d(a) - d(b)); for (const e of els) delete e.dataset.r13f; if (els[0]) els[0].dataset.r13f = "1"; return els[0] ? { n: els.length } : null; })())`));
				const top = t ? await onTop(ev, `${sel}[data-r13f="1"]`) : { shown: false };
				if (top.shown && top.top) { await page.mouse.click(top.x, top.y); how = "pointer"; } else if (t) { await ev(`(document.querySelector(${J(`${sel}[data-r13f="1"]`)})?.click(), true)`); how = `script (covered: ${top.hit})`; }
			}
			await wait(900);
			const panel = { card: "#s3-card", fold: "#s3-fold-list", list: "#s3-list" }[s];
			const COVER = `JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), P = document.querySelector(${J(panel)});
				if (!P || P.hidden || !P.getClientRects().length) return { open: false };
				const q = P.getBoundingClientRect(), x = (st.left + st.right) / 2, y = (st.top + st.bottom) / 2;
				return { open: true, centre: x >= q.left && x <= q.right && y >= q.top && y <= q.bottom, at: [x, y].map(Math.round), panel: [q.left, q.top, q.right, q.bottom].map(Math.round) }; })())`;
			let cover = JSON.parse(await ev(COVER));
			// (a fold list sits beside its group: the nearest group's list may miss the centre. The other groups are opened in turn, by a
			// real click each, until one list covers the centre; how many were tried is in the detail)
			for (let i = 1; s === "fold" && !cover.centre && i < 8; i++) {
				const next = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), cx = (st.left + st.right) / 2, cy = (st.top + st.bottom) / 2;
					const els = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((e) => !e.hidden && e.getClientRects().length);
					const d = (e) => { const r = e.getBoundingClientRect(); return Math.hypot((r.left + r.right) / 2 - cx, (r.top + r.bottom) / 2 - cy); };
					els.sort((a, b) => d(a) - d(b)); const e = els[${i}]; if (!e) return null; const r = e.getBoundingClientRect(); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }; })())`));
				if (!next) break;
				await s3.key("Escape"); await wait(300);
				await page.mouse.click(next.x, next.y); await wait(700);
				cover = JSON.parse(await ev(COVER)); how = `pointer, group ${i + 1}`;
			}
			await wait(300); // (a few drawn frames: the sync runs on each)
			const stage = await tabProbe(s3, "#s3-stage");
			check(N2(s), cover.open && cover.centre && Boolean(stage.ok), J({ how, cover, stage }));
		});
	}
});

/** One wheel over a point of `region` that is on top, after checking `scroller` does not overflow. → { ok, detail } */
async function wheelStill(s3, scroller, region = scroller) {
	const { ev, wait, page } = s3;
	const g = JSON.parse(await ev(`JSON.stringify((() => { const s = document.querySelector(${J(scroller)}), g = document.querySelector(${J(region)});
		if (!s || !g || s.hidden || !g.getClientRects().length) return null;
		const r = g.getBoundingClientRect(), x = Math.min(r.left + Math.min(30, r.width / 3), innerWidth - 2), y = Math.min((r.top + r.bottom) / 2, innerHeight - 2), hit = document.elementFromPoint(x, y);
		return { sh: s.scrollHeight, ch: s.clientHeight, x, y, inside: Boolean(hit && g.contains(hit)), hit: hit ? (hit.id || String(hit.className)).slice(0, 40) : null }; })())`));
	if (!g) return { ok: false, detail: { shown: false } };
	if (g.sh > g.ch + 1) return { ok: false, detail: { overflows: true, sh: g.sh, ch: g.ch } };
	const c0 = await ev(CAM);
	await page.mouse.move(g.x, g.y); await page.mouse.wheel(0, 120); await wait(SETTLE);
	const camSame = (await ev(CAM)) === c0;
	return { ok: g.inside && camSame, detail: { sh: g.sh, ch: g.ch, inside: g.inside, hit: g.hit, camSame } };
}

test("R13 fix round 1, I3: the wheel over overlays that do not overflow (1440 x 900 full width)", mockChecks(...Object.keys(SURF3).map(N3)), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const { ev, wait, page } = s3;
	// (the band full: the stage at its tallest, so a card and the Layers box have room not to overflow)
	await fresh(s3, VIEWS.full1440, "#theme=dark&tab=environment&band=full");
	await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(900);
	const wk = String(await vmKey(ev, "web-01")), key = wk.startsWith("vm:") ? wk : `vm:${wk}`;
	// a guest card: web-01's label, a real click
	const lbl = await onTop(ev, `.s3-lbl[data-key="${key}"]`);
	if (lbl.shown && lbl.top) await page.mouse.click(lbl.x, lbl.y); else await ev(`(document.querySelector('.s3-lbl[data-key="${key}"]')?.click(), true)`);
	await wait(800);
	const card = await wheelStill(s3, "#s3-card");
	check(N3("card"), card.ok, J({ via: lbl.top ? "pointer" : "script", ...card.detail }));
	await ev(`(document.querySelector("#s3-card:not([hidden]) .s3-close")?.click(), true)`); await wait(400);
	// the Layers box on web-01 (selected, Y on the map)
	await ev(`(() => { const b = window.__mock.sceneStats().blocks.find((x) => x.name === "web-01"); window.__mock.select({ uuid: b.uuid, name: b.name }); return true; })()`);
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("y");
	await until(wait, async () => (await ev(`window.__mock.sceneStats()?.layers?.open === true`)) || null, 6000); await wait(900);
	const box = await wheelStill(s3, "#s3-layers .s3-lbox");
	check(N3("box"), box.ok, J(box.detail));
	// the compare picker, its results narrowed to one guest by its search
	await ev(`(document.getElementById("s3-layers-compare")?.click(), true)`); await wait(500);
	await ev(`(() => { const q = document.getElementById("s3-layers-pick-q"); if (!q) return false; q.focus(); q.value = "web-02"; q.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(500);
	const n = await ev(`document.querySelectorAll("#s3-layers-pick-list li").length`);
	const pick = await wheelStill(s3, "#s3-layers-pick-list");
	check(N3("pick"), pick.ok, J({ results: n, ...pick.detail }));
	// a fold list: a fresh load in the SHOWN band (with the band full no label is folded at this size: seen in the first run), the group
	// folding the FEWEST labels (so its list is short), a real click
	await fresh(s3, VIEWS.full1440);
	await ev(`(document.querySelector("#tab-3d")?.scrollIntoView({ block: "start" }), true)`); await wait(900);
	const fg = JSON.parse(await ev(`JSON.stringify((() => { const n = (b) => Number((b.textContent.match(/\\d+/) ?? ["0"])[0]); const gs = [...document.querySelectorAll("#s3-stage .s3-fold")].filter((g) => !g.hidden && g.getClientRects().length).sort((a, b) => n(a) - n(b));
		const b = gs[0]; if (!b) return null; const r = b.getBoundingClientRect(); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, n: gs.length, folds: n(b) }; })())`));
	if (fg) { await page.mouse.click(fg.x, fg.y); await wait(500); }
	const fold = await wheelStill(s3, "#s3-fold-list");
	check(N3("fold"), fold.ok, J({ group: fg, ...fold.detail }));
});
