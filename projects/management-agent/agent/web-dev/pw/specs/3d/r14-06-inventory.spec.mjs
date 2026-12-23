// r14-06-inventory.spec.mjs: Atlas phase 3, item R14-5: when only the inventory read fails, the map and the Inspector say it was NOT READ, as
// the fleet table does since R14 fix round 1; they used to look like a fleet that had recovered. PORT-ONLY checks (tools/port-only.json),
// written before the change and seen failing first.
//
// Every read here is one the scene starts ("vmh:refresh"); only /api/view/inventory fails (502). Known faults before: the fixtures' own
// (log-01 unreachable, web-03 and cache-01 service down) and dns-01, made unreachable first.
//   map      (1440 full width and 720 x 450 @2) at each step, good, failed, good: the statement, the fault markers and words, the urgent count,
//            the spoken summary, the change feed; one read each, the camera and the selection as they were. A halted guest and the host's
//            failed disk, which do not come from the inventory, stay. A fault that really cleared during the gap is announced afterwards
//   words    a guest's card, its row in the list and the Inspector's overview and patch tab at each step
//   readable the statement whole, in the window and on top, with each of the four surfaces open, at the five views (a lane's card scrolled to
//            its "pull forward"), and with nothing open and no focus mode on
//   focus    the keyboard on the urgent chip when it goes: on the statement that takes its place, and back on the chip after recovery
//   search   the fleet search does not match a policy that is only a guess
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, inv, R14_VIEWS, SURFACES, PANEL, testFor, load, openSurface, urgent } from "./r14-helpers.mjs";

const V2 = [R14_VIEWS[0], R14_VIEWS[3]];
const N = {
	map: (v) => `R14-5: ${v.name}: a failed inventory read: the map says "inventory not read · guest faults unknown", shows no fault and no count as if recovered, announces no recovery, keeps what comes from the VM list and the host; the next good read brings the faults back unannounced`,
	words: (v) => `R14-5: ${v.name}: a failed inventory read: a guest's card, its row in the list and the Inspector say not read or unknown, never "no open issues", "no issue" or "not collected"; the next good read restores them`,
	read: (v) => `R14-5: ${v.name}: the statement is whole, in the window and on top with nothing open and no focus mode, and with a lane card scrolled, a guest card, a fold list and the list open`,
	focus: "R14-5: the keyboard on the urgent chip when the inventory read fails goes to the statement in its place, and back to the chip after the next good read",
	search: "R14-5: with the inventory not read, the fleet search for auto does not match guests whose policy is only a guess, and says the policies could not be searched",
};
const FAIL = `window.__mock.failGet("/api/view/inventory", 502)`, GOOD = `window.__mock.failGet("/api/view/inventory", 0)`;
/** One read by the scene, waited for with its draw. → how many times the VM list was asked for */
const land = async (s3, js) => { const n = await s3.ev(`new Promise((done) => { ${js}; window.__mock.calls.length = 0; document.addEventListener("vmh:fleet", () => setTimeout(() => done(window.__mock.callCounts()["/api/view/vms"] ?? 0), 500), { once: true }); document.dispatchEvent(new Event("vmh:refresh")); })`); await s3.wait(150); return n; };
const MAP = `(() => { const t = (s) => { const e = document.querySelector(s); return e && !e.hidden && e.getClientRects().length ? e.textContent.replace(/\\s+/g, " ").trim() : null; }, L = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")], s = window.__mock.sceneStats();
	return { note: t("#s3-unread"), coral: document.querySelectorAll("#s3-labels .s3-lbl.vm.lvl-fault").length, faults: L.filter((e) => /unreachable|service down|◆|○|■/.test(e.textContent)).length, unknown: L.filter((e) => /faults unknown/.test(e.textContent)).length, spoken: L.filter((e) => /faults unknown/.test(e.getAttribute("aria-label"))).length, all: L.length,
		halted: L.filter((e) => /halted/.test(e.textContent)).length, disk: /Failed/.test(document.querySelector("#s3-host-plate")?.textContent ?? ""), chip: t("#env-urgent"), sum: document.querySelector("#s3-summary").textContent.match(/(Needing attention|No VM needs attention|Guest faults)[^.]*\\./)?.[0].slice(0, 90) ?? null,
		feed: [...document.querySelectorAll("#s3-changes .s3-chg")].map((e) => e.textContent.replace(/^\\d\\d:\\d\\d /, "")), live: document.querySelector("#s3-live").textContent, still: JSON.stringify([s.camera, window.__mock.selection()?.uuid ?? null]) }; })()`;

for (const view of V2) {
	test.describe(`R14-5 ${view.name}`, () => {
		if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		test(`R14-5: the map (${view.name})`, mockChecks(N.map(view)), async ({ s3, check }) => {
			test.setTimeout(120_000);
			const { ev, wait } = s3;
			await load(s3, view); await openSurface(s3, "lane"); await ev(`(document.querySelector("#s3-card .s3-close")?.click(), true)`); await wait(400);
			await land(s3, `${inv("dns-01")}.status = "unreachable"`);
			const a = await ev(MAP), n1 = await land(s3, FAIL), b = await ev(MAP), n2 = await land(s3, FAIL), b2 = await ev(MAP), n3 = await land(s3, GOOD), c = await ev(MAP);
			await land(s3, `${FAIL}; ${inv("dns-01")}.status = "ok"`); await land(s3, GOOD); const d = await ev(MAP);
			const bad = (x) => x.feed.filter((f) => /cleared/.test(f)).length, says = (x, re) => x.feed.filter((f) => re.test(f)).length;
			check(N.map(view), a.note === null && a.coral >= 2 && /urgent/.test(a.chip ?? "") && /Needing/.test(a.sum)
				&& [b, b2].every((x) => /inventory not read · guest faults unknown/.test(x.note ?? "") && x.coral === 0 && x.faults === 0 && x.unknown === 0 /* (015-02: said in its accessible name, not drawn) */ && x.spoken === x.all && x.chip === null && /Guest faults unknown/.test(x.sum ?? "") && x.halted === a.halted && x.halted > 0 && x.disk === a.disk && a.disk && bad(x) === bad(a) && !/cleared/.test(x.live))
				&& says(b2, /inventory not read/) === 1
				&& c.note === null && c.coral === a.coral && c.faults === a.faults && c.unknown === 0 && c.chip === a.chip && c.sum === a.sum && bad(c) === bad(a) && says(c, /inventory read again/) === 1 && says(c, /unreachable|service down|security|reboot|failed|stale/) <= says(a, /unreachable|service down|security|reboot|failed|stale/) && !/unreachable|service down|security/.test(c.live)
				&& says(d, /dns-01 issue cleared/) === 1 && bad(d) === bad(a) + 1 && [n1, n2, n3].every((n) => n === 1) && [b, b2, c, d].every((x) => x.still === a.still), J({ n: [n1, n2, n3], a, b, c, d: d.feed }));
		});
		test(`R14-5: the words (${view.name})`, mockChecks(N.words(view)), async ({ s3, check }) => {
			test.setTimeout(120_000);
			const { ev, wait } = s3;
			await load(s3, view); const id = uuidOf("log-01");
			await ev(`(document.querySelector('#s3-labels .s3-lbl[data-key="vm:${id}"]').click(), document.querySelector('[data-dock="inspector"], #dock-inspector')?.click(), true)`); await wait(500);
			const W = `(() => { const c = document.querySelector("#s3-card"), i = document.querySelector("#inspector"); return { card: c.hidden ? null : [...c.children].filter((e) => !e.hidden).map((e) => e.textContent).join(" "), insp: i.textContent }; })()`; // (what is shown: a hidden pinned head keeps its last words)
			const list = async () => { await ev(`(document.querySelector("#s3-list").hidden && document.querySelector("#s3-list-btn").click(), true)`); await wait(300); const t = await ev(`document.querySelector('#s3-list-body tr[data-uuid="${id}"]').textContent`); await ev(`(document.querySelector("#s3-list .s3-close").click(), true)`); await wait(200); return t; };
			const patch = async () => { await ev(`(document.querySelector("#itab-patch").click(), true)`); await wait(200); const t = await ev(`document.querySelector("#insp-body").textContent`); await ev(`(document.querySelector("#itab-overview").click(), true)`); await wait(200); return t; };
			const read = async () => ({ ...(await ev(W)), list: await list(), patch: await patch() });
			const a = await read(); await land(s3, FAIL); const b = await read(); await land(s3, GOOD); const c = await read();
			const LIE = /no open issues|no issue|not collected|no inventory|none listed|policy.{0,3}auto/i, cut = (x) => Object.fromEntries(Object.entries(x).map(([k, t]) => [k, (t ?? "").slice(0, 330)]));
			check(N.words(view), /unreachable/.test(a.card ?? "") && /unreachable/.test(a.list) && /could not reach/.test(a.insp) && Object.values(b).every((t) => t && !LIE.test(t)) && /not read/.test(b.card) && /faults unknown/.test(b.list) && [b.insp, b.patch].every((t) => /not read/i.test(t) && /did not load \(/.test(t))
				&& /unreachable/.test(c.card ?? "") && !/not read/.test(c.card) && /unreachable/.test(c.list) && /could not reach/.test(c.insp) && !/did not load/.test(c.insp + c.patch), J({ lies: Object.entries(b).filter(([, t]) => LIE.test(t ?? "")).map(([k, t]) => [k, LIE.exec(t)[0]]), before: [/unreachable/.test(a.card ?? ""), a.list, /could not reach/.test(a.insp)], after: [c.card?.slice(0, 60), c.list, /could not reach/.test(c.insp), /did not load/.test(c.insp + c.patch)], b: cut(b) }));
		});
	});
}

/** Every copy of the statement on show, with whether it is whole and on top. */
const NOTES = `[...document.querySelectorAll(".s3-unread")].filter((e) => !e.hidden && e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(), i = 3, my = (r.top + r.bottom) / 2;
	const pts = [[(r.left + r.right) / 2, my], [r.left + i, my], [r.right - i, my], [r.left + 12, r.top + i], [r.right - 12, r.bottom - i]];
	return { id: e.id, ok: /inventory not read · guest faults unknown/.test(e.textContent) && e.scrollWidth <= e.clientWidth + 1 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && pts.every(([x, y]) => { const h = document.elementFromPoint(x, y); return h && (h === e || e.contains(h)); }), r: [r.left, r.top, r.right, r.bottom].map(Math.round) }; })`;
for (const view of R14_VIEWS) {
	const t = testFor(view);
	t.describe(`R14-5 readable ${view.name}`, () => {
		if (view.dpr) t.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		t(`R14-5: the statement with the surfaces (${view.name})`, mockChecks(N.read(view)), async ({ s3, check }) => {
			t.setTimeout(150_000);
			const out = {};
			await load(s3, view); await land(s3, FAIL); out.none = { open: true, notes: await s3.ev(NOTES) };
			for (const s of Object.keys(SURFACES)) {
				await load(s3, view); const o = await openSurface(s3, s); await land(s3, FAIL);
				let open = o.open && (await s3.ev(`!document.querySelector(${J(PANEL[s])}).hidden`));
				if (s === "fold" && !open) open = (await openSurface(s3, s, true)).open; // (the labels' new words may dissolve the group)
				out[s] = { open, notes: await s3.ev(NOTES) };
			}
			check(N.read(view), Object.values(out).every((x) => x.open && x.notes.some((n) => n.ok)), J(out));
		});
	});
}

test("R14-5: the focus", mockChecks(N.focus), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3, at = () => ev(`document.activeElement?.id || document.activeElement?.tagName`);
	await load(s3, R14_VIEWS[0]); await openSurface(s3, "lane");
	await ev(`(document.querySelector("#s3-card .s3-close")?.click(), document.querySelector("#env-urgent").focus(), true)`);
	const a = await at(); await land(s3, FAIL); const b = await at(); await land(s3, GOOD); const c = await at();
	check(N.focus, a === "env-urgent" && b === "s3-unread" && c === "env-urgent" && (await urgent(ev)).n > 0, J({ a, b, c }));
});
test("R14-5: the fleet search", mockChecks(N.search), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, R14_VIEWS[0]);
	const q = async (v) => { await ev(`(() => { const e = document.querySelector("#fleet-q"); e.value = ${J(v)}; e.dispatchEvent(new Event("input")); return true; })()`); await wait(150); return ev(`({ rows: [...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm), empty: document.querySelector("#fleet-body tr.empty")?.textContent ?? null })`); };
	const a = await q("auto"); await land(s3, FAIL); const b = await q("auto"), tag = await q("no-auto-patch"), name = await q("web-01"); await land(s3, GOOD); const c = await q("auto");
	const none = await (async () => { await land(s3, FAIL); return q("zzz auto"); })();
	check(N.search, a.rows.length > 5 && b.rows.length > 0 && b.rows.length < 5 && J(b.rows) === J(tag.rows) && name.rows.length === 1 && c.rows.length === a.rows.length && none.rows.length === 0 && /policies could not be searched/.test(none.empty ?? ""), J({ a: a.rows.length, b: b.rows, tag: tag.rows, c: c.rows.length, none: none.empty }));
});
