// r14-05-unread.spec.mjs: Atlas phase 3, R14 fix round 1 (the task review's three Important findings, all in web/fleet.js). PORT-ONLY
// checks (tools/port-only.json), written before the fixes and seen failing first.
//
//   first      the FIRST read of the VM list fails, or is still out: V (the band collapsed and back), a change of view and a press of
//              "reset" never make the table say the list is empty ("empty list", "0/0", an "xo" time); a failure's error stays. Read in the same
//              task as each action (before any new read can answer) and again later. The table is right once a read lands
//   inventory  only the inventory read fails, in a read the SCENE started: every inventory-based counter says "—" and is named "not read", and so
//              do the group rows, the patch and units cells, the "patched this month" words, the footer, and a filter that needs the inventory;
//              running n/N, which comes from Xen Orchestra, stays. The next good read brings every figure back. An inventory never collected
//              is not a zero either
//   steps      "]" and "[" in the Fleet view at 720 x 450 @2 keep the open row in the window and on top. In Environment they do so once the
//              map's top has been scrolled out of the window, and never move the page while it is in
import { test, mockChecks } from "../../lib/s3.mjs";
import { MOCK_NEVER } from "../../../fixtures.js";
import { J, until, VIEWS, fresh } from "./fw-helpers.mjs";

const N = {
	fail: "R14 fix round 1 (finding 1): the first read of the VM list fails: V, a change of view and reset keep the error on show and never say the list is empty or 0/0; the next good read shows the guests",
	pending: "R14 fix round 1 (finding 1): the first read of the VM list is still out: V, a change of view, reset and a filter never say the list is empty or 0/0; its answer shows the guests",
	inv: "R14 fix round 1 (finding 2): the inventory read fails in a read the scene started: every inventory counter says not read (never 0), and so do the cells, the group rows, the month's patching and the footer; running stays, and the next good read brings the numbers back",
	filter: "R14 fix round 1 (finding 2): with the inventory not read, a counter's filter or a policy filter says it cannot tell, not that no guest matches, and a policy group does not present a guess as the policy",
	never: "R14 fix round 1 (finding 2): an inventory that was never collected shows no zeros in the counters either",
	fleet: "R14 fix round 1 (finding 3): 720 x 450 @2, Fleet view: 20 presses of ] and 20 of [ keep the open row in the window and on top",
	env: "R14 fix round 1 (finding 3): 720 x 450 @2, Environment: ] never moves the page while the map's top is in the window, and keeps the open row in view once the map has been scrolled out",
};
const S = `(() => { const t = (s) => { const e = document.querySelector(s); return e && !e.hidden ? e.textContent : null; };
	return { body: (t("#fleet-body") ?? "").slice(0, 160), rows: document.querySelectorAll("#fleet-body tr.vrow").length, info: t("#fleet-strip .ctr-info"), foot: t("#fleet-updated"), note: t("#fleet-note"), hidden: document.querySelector("#tab-fleet").hidden }; })()`;
/** Does the table state an empty fleet? */
const lies = (x) => /empty list|No VM/.test(x.body) || /0\/0/.test(x.info ?? "") || /\bxo \d|0 vms/.test(x.foot ?? "");

for (const mode of ["fail", "pending"]) test(`R14 fr1: the first read ${mode === "fail" ? "fails" : "is out"}`, mockChecks(N[mode]), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait, page } = s3, seen = [];
	// (the mock's own hook, set the moment the mock exists: before the console's first read)
	await page.addInitScript((m) => { let k; Object.defineProperty(window, "__mock", { configurable: true, get: () => k, set: (v) => { k = v; if (m === "fail") v.failGet("/api/view/vms", 502); else v.delayGet("/api/view/vms", 9000); } }); }, mode);
	await s3.go("#theme=dark&tab=environment", 0, { frame: false });
	await until(wait, async () => (await ev(`Boolean(document.querySelector("#fleet-strip"))`)) || null, 5000, 50);
	if (mode === "fail") await until(wait, async () => /Could not load/.test((await ev(S)).note ?? "") || null, 5000);
	const act = async (name, js, settle = 350) => { seen.push([name, await ev(`(() => { ${js}; return ${S}; })()`)]); await wait(settle); seen.push([`${name}, later`, await ev(S)]); };
	const V = `document.activeElement?.blur?.(); document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true }))`, tab = (id) => `document.querySelector('.tabs.views [data-tab="${id}"]').click()`;
	seen.push(["at first", await ev(S)]);
	const band0 = await ev(`document.body.dataset.band`);
	await act("V", V); const band1 = await ev(`document.body.dataset.band`); await act("V again", V);
	await act("to Fleet", tab("fleet")); await act("to Watch", tab("watch")); await act("back to Environment", tab("environment"));
	if (mode === "pending") await act("a filter", `document.querySelector('#tab-fleet .seg-opt[data-k="linux"]').click(); document.querySelector('#tab-fleet .seg-opt[data-k="all"]').click()`);
	await act("reset", `document.querySelector("#fleet-reset").click()`);
	const bad = seen.filter(([, x]) => lies(x)), lost = mode === "fail" ? seen.filter(([, x]) => !x.hidden && !/Could not load the VM list/.test(x.note ?? "")) : [];
	const early = seen.every(([, x]) => x.rows === 0); // (still unread at every reading: the check measured what it says)
	await ev(`(window.__mock.failGet("/api/view/vms", 0), true)`);
	if (mode === "fail") await ev(`(${tab("fleet")}, true)`);
	const after = await until(wait, async () => { const x = await ev(S); return x.rows > 20 && x.note === null ? x : null; }, 15_000);
	check(N[mode], band0 !== band1 && early && !bad.length && !lost.length && Boolean(after), J({ band: [band0, band1], early, bad: bad.slice(0, 3), lost: lost.slice(0, 2), after: after?.rows ?? null }));
});

const INV = `(() => { const c = [...document.querySelectorAll("#fleet-strip .ctr")], row = document.querySelector("#fleet-body tr.vrow:not(.off)"), cell = (k) => { const e = row?.querySelector('[data-col="' + k + '"]'); return e ? [e.textContent, e.querySelector("[title]")?.title ?? ""] : null; };
	return { n: c.map((b) => b.querySelector(".v").textContent), name: c.map((b) => b.getAttribute("aria-label") ?? b.textContent), tone: c.filter((b) => /\\b(bad|warn)\\b/.test(b.className)).length, run: document.querySelector("#fleet-strip .ctr-info .v").textContent, sub: document.querySelector("#fleet-strip .ctr-info .sub").textContent,
		patch: cell("patch"), units: cell("units"), foot: document.querySelector("#fleet-updated").textContent, grp: [...document.querySelectorAll("#fleet-body tr.grp")].map((g) => g.textContent), empty: document.querySelector("#fleet-body tr.empty")?.textContent ?? null, rows: document.querySelectorAll("#fleet-body tr.vrow").length }; })()`;
/** A read by the scene, waited for. */
const land = (ev, js) => ev(`new Promise((done) => { ${js}; document.addEventListener("vmh:fleet", () => setTimeout(() => done(true), 60), { once: true }); document.dispatchEvent(new Event("vmh:refresh")); })`);
const FAIL = `window.__mock.failGet("/api/view/inventory", 502)`, GOOD = `window.__mock.failGet("/api/view/inventory", 0)`;
const pick = (label, v) => `(() => { const s = document.querySelector('#tab-fleet select[aria-label="${label}"]'); s.value = "${v}"; s.dispatchEvent(new Event("change")); return true; })()`;

test("R14 fr1: the inventory not read", mockChecks(N.inv, N.filter, N.never), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.full1440); await wait(900);
	await ev(pick("Group by", "network"));
	const a = await ev(INV); await land(ev, FAIL); const b = await ev(INV); await land(ev, GOOD); const c = await ev(INV);
	const noAge = (x) => J({ ...x, foot: x.foot.replace(/xo .*/, "") });
	check(N.inv, a.n.some((x) => Number(x) > 0) && a.grp.some((g) => /need.? attention/.test(g)) && b.n.every((x) => x === "—") && b.name.every((x) => /not read/.test(x)) && b.tone === 0 && b.run === a.run && b.rows === a.rows
		&& /not read/.test(b.sub) && [b.patch, b.units].every((x) => x[0] === "—" && /not read|did not load/.test(x[1])) && /inventory not read/.test(b.foot) && !/not collected/.test(b.foot) && b.grp.length > 0 && b.grp.every((g) => /attention not read/.test(g)) && noAge(a) === noAge(c), J({ a, b, back: noAge(a) === noAge(c) }));
	// a filter that needs the inventory, then the policy: with no inventory the console only guesses it from the guest's tags
	await ev(pick("Group by", "none")); await ev(`(document.querySelector('#fleet-strip .ctr[data-issue="security"]').click(), true)`);
	const f0 = await ev(INV); await land(ev, FAIL); const f1 = await ev(INV);
	await ev(`(document.querySelector('#fleet-strip .ctr[data-issue="security"]').click(), true)`); await ev(pick("Patch policy", "manual")); const f2 = await ev(INV);
	await ev(pick("Patch policy", "all")); await ev(pick("Group by", "policy")); const f3 = await ev(INV);
	await ev(pick("Group by", "none")); await land(ev, GOOD);
	const tells = (x) => x.rows === 0 && /inventory/.test(x.empty ?? "") && !/No VM matches/.test(x.empty ?? "");
	check(N.filter, f0.rows > 0 && tells(f1) && tells(f2) && f3.grp.some((g) => /policy not read/.test(g)) && !f3.grp.some((g) => /^.auto\b/.test(g)), J({ f0: f0.rows, f1: [f1.rows, f1.empty], f2: [f2.rows, f2.empty], f3: f3.grp }));
	await land(ev, `window.__mock.bodyGet("/api/view/inventory", ${JSON.stringify(MOCK_NEVER)})`); const v = await ev(INV);
	check(N.never, v.n.every((x) => x === "—") && v.name.every((x) => /not collected/.test(x)) && /not collected yet/.test(v.foot) && v.run === a.run, J({ n: v.n, name: v.name.slice(0, 2), foot: v.foot }));
});

// (under 1 px of tolerance: the browser scrolls by whole pixels, and a row stood at -0.42 px, wholly on top)
const ROW = `(() => { const r = document.querySelector("#fleet-body tr.is-open"); if (!r) return null; const q = r.getBoundingClientRect(), h = document.elementFromPoint(Math.min(innerWidth - 4, q.left + 90), (q.top + q.bottom) / 2);
	return { name: r.dataset.vm, top: Math.round(q.top), ok: q.top > -1 && q.bottom < innerHeight + 1 && Boolean(h && r.contains(h)), page: Math.round(scrollY), map: Math.round(document.querySelector("#tab-3d").getBoundingClientRect().top) }; })()`;
test.describe("R14 fr1 at 200 %", () => {
	test.use({ viewport: VIEWS.z200.viewport, deviceScaleFactor: 2 });
	test("R14 fr1: stepping in the Fleet view", mockChecks(N.fleet), async ({ s3, check }) => {
		const { ev, wait } = s3, out = [];
		await fresh(s3, VIEWS.z200, "#theme=dark&tab=fleet", { frame: false }); await wait(1200);
		await ev(`(document.querySelector("#fleet-body tr.vrow [data-col=name]").click(), true)`); await wait(300);
		const first = await ev(ROW);
		for (const k of ["]", "["]) for (let i = 0; i < 20; i++) { await s3.key(k); await wait(40); out.push(await ev(ROW)); }
		const last = out.at(-1), far = out[19];
		check(N.fleet, Boolean(first) && far?.name !== first.name && last?.name === first.name && far.page > 0 && out.every((x) => x?.ok), J({ first, far, last, out: out.filter((x) => !x?.ok).length, firstOut: out.find((x) => !x?.ok) ?? null }));
	});
	test("R14 fr1: stepping in Environment", mockChecks(N.env), async ({ s3, check }) => {
		const { ev, wait, page } = s3, near = [], away = [];
		await fresh(s3, VIEWS.z200); await wait(900);
		// (the selection made on the map: its first label on show, by a real click)
		const p = await ev(`(() => { for (const e of document.querySelectorAll("#s3-labels .s3-lbl.vm:not(.hid)")) { const r = e.getBoundingClientRect(), x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2, h = document.elementFromPoint(x, y); if (h && e.contains(h)) return { x, y }; } return null; })()`);
		await page.mouse.click(p.x, p.y); await wait(400); const picked = await ev(ROW);
		for (let i = 0; i < 6; i++) { await s3.key(i < 3 ? "]" : "["); await wait(60); near.push(await ev(ROW)); }
		await ev(`(window.scrollTo(0, document.querySelector("#tab-fleet").getBoundingClientRect().top + scrollY), true)`); await wait(100);
		await ev(`(document.querySelector("#fleet-body tr.vrow [data-col=name]").click(), true)`); await wait(200);
		for (let i = 0; i < 15; i++) { await s3.key("]"); await wait(40); away.push(await ev(ROW)); }
		check(N.env, picked?.page === 0 && near.every((x) => x?.page === 0) && away.every((x) => x?.ok), J({ picked, near: near.map((x) => x?.page), away: [away[0], away.at(-1)], out: away.filter((x) => !x?.ok).length }));
	});
});
