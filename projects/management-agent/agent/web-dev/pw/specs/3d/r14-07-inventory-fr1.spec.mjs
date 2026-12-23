// r14-07-inventory-fr1.spec.mjs: Atlas phase 3, item R14-5, fix round 1 (review r014-5-review.md): the places where a failed inventory read
// was still silent, or still read as an answer. PORT-ONLY checks (tools/port-only.json), written before the fix and seen failing first,
// except the two named "also" below, which guard behaviour that was right but had no check.
//
//   focus     the keyboard on each surface's urgent count when the read fails: on the statement in that surface, still there after a second
//             failure, back on the count after the good read (the guest's card and the fold list dropped it to the page's body)
//   filter    a fleet filter that asks the inventory: the map says it cannot tell and dims nothing; one that does not works as before
//   list      the map list's own filter, with no match while unread
//   strip     the collapsed band: the statement in the strip, the keyboard handed over there and back
//   network   the network view: one statement, "faults not read" in each chip's title, no attention class
//   flow      a collection: never "no longer running" or "no collection is running" from an inventory that was not read
//   verify    a plan's verification time: the reason, only when the inventory is the reason
//   first     never collected: its own words on the map (also), and the first collection is "inventory read", not "read again"
//   gap       a fault that starts while the inventory is unread is announced once, at the next good read (also)
import { test, mockChecks } from "../../lib/s3.mjs";
import { MOCK_NEVER } from "../../../fixtures.js";
import { J, uuidOf, inv, R14_VIEWS, SURFACES, load, openSurface, click, isOpen } from "./r14-helpers.mjs";
import { fresh } from "./fw-helpers.mjs";

const V0 = R14_VIEWS[0], V2 = [R14_VIEWS[0], R14_VIEWS[3]];
const REP = { lane: "s3-card", card: "s3-card", fold: "s3-fold", list: "s3-list" };
const N = {
	focus: (s) => `R14-5 fr1: ${SURFACES[s]}: the keyboard on its urgent count goes to the statement there when the inventory read fails, stays through a second failure, and is back on the count after the next good read`,
	filter: (v) => `R14-5 fr1: ${v.name}: with the inventory not read, a fleet filter by issue or by a policy only the inventory knows dims no guest and the map says it cannot tell which match, whole on show; the next good read applies it again`,
	plain: "R14-5 fr1: with the inventory not read, a fleet filter by text, power or a tagged policy dims the map as before, alone and beside an issue filter",
	list: "R14-5 fr1: with the inventory not read, the map list's filter with no match says faults could not be searched, not only that no guest matches",
	strip: "R14-5 fr1: the scene collapsed: the strip says the inventory was not read, takes the keyboard from the urgent chip, keeps it through a second failure and hands it back; showing the scene hands it to the map's statement",
	stripNone: "R14-5 fr1: a page loaded with the scene collapsed and no filter on says in the strip that the inventory was not read, and stops saying it after the next good read",
	net: "R14-5 fr1: the network view with the inventory not read: one statement, faults not read in every guest's title, no guest marked or cleared; the next good read marks them again",
	flow: "R14-5 fr1: with the inventory not read, an open collection's card and the spoken summary say a collection is unknown, never that none is running; the other flows' words stay",
	verify: "R14-5 fr1: with the inventory not read, a plan's verification time is unknown because of it, in the reviews and the runtime evidence; a plan with no end time gives no such reason",
	first: "R14-5 fr1: an inventory never collected says so on the map, and its first collection is announced as read, not as read again; after a failed read it is read again",
	gap: "R14-5 fr1: a fault that starts while the inventory is not read is announced once, at the next good read",
};
const FAIL = `window.__mock.failGet("/api/view/inventory", 502)`, GOOD = `window.__mock.failGet("/api/view/inventory", 0)`;
/** One fleet read with its draw. "vmh:refresh" is the scene's own; with the scene hidden the page's wake (visibilitychange) reads instead. */
const land = async (s3, js, wake = `new Event("vmh:refresh")`) => { await s3.ev(`new Promise((done) => { ${js}; document.addEventListener("vmh:fleet", () => setTimeout(() => done(true), 500), { once: true }); document.dispatchEvent(${wake}); })`); await s3.wait(150); };
const WAKE = `new Event("visibilitychange")`;
const at = (ev) => ev(`(() => { const a = document.activeElement; return a?.getClientRects().length ? a.id || a.tagName : "none"; })()`);

// The fold list is tried at three sizes. Through both failures it must stay open on the statement at each (since 015-02 no label grows). At the
// recovery dns-01 is a REAL new fault here, whose label is never folded: its group may dissolve, and the focus then goes to a guest (R14-2).
for (const s of Object.keys(SURFACES)) test(`R14-5 fr1: focus, ${s}`, mockChecks(N.focus(s)), async ({ s3, check }) => {
	test.setTimeout(150_000);
	const { ev } = s3, count = `${REP[s]}-urgent`, note = `${REP[s]}-unread`, out = [];
	for (const view of s === "fold" ? R14_VIEWS.slice(0, 3) : [V0]) {
		await load(s3, view); await land(s3, `${GOOD}; ${inv("dns-01")}.status = "ok"`); const o = await openSurface(s3, s), read = async () => [await at(ev), await isOpen(ev, s)];
		await ev(`(document.getElementById(${J(count)})?.focus(), true)`);
		const a = await read(); await land(s3, FAIL); const b = await read();
		await land(s3, `${inv("dns-01")}.status = "unreachable"`); const b2 = await read(); // (a second failure: what the mock holds meanwhile must not show)
		await land(s3, GOOD); const c = await read(), steps = [a, b, b2, c];
		out.push({ view: view.name, full: J(steps.map((x) => x[0])) === J([count, note, note, count]) && steps.every((x) => x[1]), kept: a[0] === count && steps.every(([f, open]) => f !== "none" && f !== "BODY" && (open || s === "fold")), steps, open: o.open });
	}
	check(N.focus(s), out.some((x) => x.full) && out.every((x) => x.kept && x.steps[1][0] === note && x.steps[2][0] === note), J(out));
});

/** The map's dim, its focus line and whether the line's words are whole. */
const DIM = `(() => { const l = document.querySelector("#s3-focus"), t = l?.querySelector(".s3-focus-t"), on = l && !l.hidden && l.getClientRects().length, r = on ? t.getBoundingClientRect() : null, h = r && document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
	return { whole: on ? t.scrollWidth <= t.clientWidth + 1 && r.left >= 0 && r.right <= innerWidth && l.contains(h) : null, dim: [...document.querySelectorAll("#s3-labels .s3-lbl.vm.dim")].map((e) => e.dataset.key).sort(), blocks: window.__mock.sceneStats()?.focus?.dimmed ?? null, line: on ? t.textContent : null, title: l?.title ?? null }; })()`;
const setQ = (ev, v) => ev(`(() => { const e = document.querySelector("#fleet-q"); e.value = ${J(v)}; e.dispatchEvent(new Event("input")); return true; })()`);
const setIssue = (ev) => ev(`(document.querySelector('#fleet-strip [data-issue="unreachable"]').click(), true)`);
const setSel = (ev, value) => ev(`(() => { const s = [...document.querySelectorAll("#tab-fleet select")].find((x) => [...x.options].some((o) => o.value === ${J(value)})); s.value = ${J(value)}; s.dispatchEvent(new Event("change")); return true; })()`);
const setSeg = (ev, label, k) => ev(`(document.querySelector('#tab-fleet .seg[aria-label=${J(label)}] [data-k=${J(k)}]').click(), true)`);
const reset = (ev) => ev(`(document.querySelector("#fleet-reset").click(), true)`);
for (const view of V2) test.describe(`R14-5 fr1 ${view.name}`, () => {
	if (view.dpr) test.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
	test(`R14-5 fr1: the filter (${view.name})`, mockChecks(N.filter(view)), async ({ s3, check }) => {
		test.setTimeout(120_000);
		const { ev, wait } = s3, out = {};
		await load(s3, view);
		for (const [k, set] of [["issue", () => setIssue(ev)], ["auto", () => setSel(ev, "auto")], ["manual", () => setSel(ev, "manual")]]) {
			await set(); await wait(400);
			const a = await ev(DIM); await land(s3, FAIL); const b = await ev(DIM); await land(s3, GOOD); const c = await ev(DIM);
			await reset(ev); await wait(300);
			out[k] = { ok: a.dim.length > 0 && /\d+ of \d+ guests/.test(a.line ?? "") && b.dim.length === 0 && /fleet filter: cannot tell which guests match/.test(b.line ?? "") && !/\d+ of/.test(b.line ?? "") && b.whole === true && /did not load/.test(b.title ?? "") && J(c.dim) === J(a.dim) && c.line === a.line, a: [a.dim.length, a.line], b: [b.dim.length, b.line, b.whole, b.title], c: [c.dim.length, c.line] };
		}
		check(N.filter(view), Object.values(out).every((x) => x.ok), J(out));
	});
});
test("R14-5 fr1: the filters that do not need it", mockChecks(N.plain), async ({ s3, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = s3, out = {};
	await load(s3, V0);
	for (const [k, set] of [["text", () => setQ(ev, "web")], ["power", () => setSeg(ev, "Power state", "halted")], ["sandbox", () => setSel(ev, "sandbox")], ["tagged", () => setSel(ev, "no-auto-patch")]]) {
		await set(); await wait(400);
		// (urgent guests are never dimmed; unread, none is known to be urgent, so the ones the filter hides join the dim: compare the line's count)
		const a = await ev(DIM); await land(s3, FAIL); const b = await ev(DIM); await setIssue(ev); await wait(400); const both = await ev(DIM); await setIssue(ev); await land(s3, GOOD); await reset(ev); await wait(300);
		const n = (x) => /(\d+) of \d+ guests/.exec(x.line ?? "")?.[1] ?? null;
		out[k] = { ok: a.dim.length > 0 && n(a) !== null && n(b) === n(a) && a.dim.every((x) => b.dim.includes(x)) && !/cannot tell/.test(b.line) && J(both.dim) === J(b.dim) && n(both) === n(a) && /cannot tell which of them match/.test(both.line ?? ""), a: [a.dim.length, a.line], b: [b.dim.length, b.line], both: [both.dim.length, both.line] };
	}
	check(N.plain, Object.values(out).every((x) => x.ok), J(out));
});
test("R14-5 fr1: the map list's filter", mockChecks(N.list), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0); await click(s3, "#s3-list-btn");
	const q = async (v) => { await ev(`(() => { const e = document.querySelector("#s3-list-q"); e.value = ${J(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await wait(200); return ev(`(() => { const e = document.querySelector("#s3-list-empty"); return e.hidden ? null : e.textContent; })()`); };
	const a = await q("unreachable"), a2 = await q("zzz"); await q("unreachable"); await land(s3, FAIL); const b = await ev(`document.querySelector("#s3-list-empty").hidden ? null : document.querySelector("#s3-list-empty").textContent`), b2 = await q("web"); await q("unreachable"); await land(s3, GOOD); const c = await q("unreachable"), c2 = await q("zzz");
	check(N.list, a === null && a2 === "no guest matches the filter" && /inventory was not read/.test(b ?? "") && /faults could not be searched/.test(b ?? "") && b2 === null && c === null && c2 === a2, J({ a, a2, b, b2, c, c2 }));
});

const STRIP = `(() => { const n = [...document.querySelectorAll("#env-strip .s3-unread")].filter((e) => !e.hidden && e.getClientRects().length), e = n[0], r = e?.getBoundingClientRect(), h = r && document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2), a = document.activeElement;
	return { n: n.length, text: e?.textContent ?? null, title: e?.title ?? null, whole: e ? e.scrollWidth <= e.clientWidth + 1 && r.left >= 0 && r.right <= innerWidth && e.contains(h) : null, chip: document.querySelector("#env-urgent").hidden, at: a?.getClientRects().length ? a.closest("#env-strip") && a.classList.contains("s3-unread") ? "note" : a.id || a.tagName : "none" }; })()`;
test("R14-5 fr1: the strip", mockChecks(N.strip), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await load(s3, V0); await setQ(ev, "web-01"); await wait(400);
	await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("v"); await wait(900);
	await ev(`(document.querySelector("#env-urgent").focus(), true)`);
	const a = await ev(STRIP); await land(s3, FAIL, WAKE); const b = await ev(STRIP); await land(s3, "", WAKE); const b2 = await ev(STRIP); await land(s3, GOOD, WAKE); const c = await ev(STRIP);
	await land(s3, FAIL, WAKE); await s3.key("v"); await wait(1500); const d = await at(ev);
	await s3.key("v"); await wait(900); const e = await ev(STRIP);
	const said = (x) => x.n === 1 && x.text === "△inventory not read · guest faults unknown" && /did not load/.test(x.title) && x.whole && x.chip && x.at === "note";
	check(N.strip, a.n === 0 && !a.chip && a.at === "env-urgent" && said(b) && said(b2) && c.n === 0 && !c.chip && c.at === "env-urgent" && d === "s3-unread" && said(e), J({ a, b, b2, c, d, e }));
});
test("R14-5 fr1: the strip from the load", mockChecks(N.stripNone), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3;
	await fresh(s3, V0, "#theme=dark&tab=environment&band=collapsed", { frame: false }); await s3.wait(1200);
	const a = await ev(STRIP); await land(s3, FAIL, WAKE); const b = await ev(STRIP); await land(s3, GOOD, WAKE); const c = await ev(STRIP);
	check(N.stripNone, a.n === 0 && b.n === 1 && b.whole && c.n === 0, J({ a, b, c }));
});
test("R14-5 fr1: the network view", mockChecks(N.net), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0);
	const net = async (js) => { await land(s3, js, WAKE); await s3.key("n"); await wait(500); const o = await ev(`(() => { const t = document.querySelector("#tab-network"), c = [...t.querySelectorAll(".vm-chip")], n = [...t.querySelectorAll(".s3-unread")].filter((e) => e.getClientRects().length); return { notes: n.map((e) => [e.textContent, e.title]), chips: c.length, attn: c.filter((e) => e.classList.contains("attn")).length, says: c.filter((e) => /needs attention/.test(e.title)).length, unread: c.filter((e) => /faults not read/.test(e.title)).length }; })()`); await s3.key("e"); await wait(500); return o; };
	const a = await net(""), b = await net(FAIL), c = await net(GOOD);
	check(N.net, a.notes.length === 0 && a.attn > 0 && a.says === a.attn && a.unread === 0 && b.notes.length === 1 && b.notes[0][0] === "△inventory not read · guest faults unknown" && /did not load/.test(b.notes[0][1]) && b.attn === 0 && b.says === 0 && b.unread === b.chips && b.chips === a.chips && J(c) === J(a), J({ a, b, c }));
});
test("R14-5 fr1: a collection", mockChecks(N.flow), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await load(s3, V0); await ev(`(window.__mock.collectEnd(), true)`); await land(s3, "");
	const SUM = `document.querySelector("#s3-summary").textContent.match(/(Active now|No plan, backup)[^.]*\\.( [^.]*collection[^.]*\\.)?/)?.[0] ?? null`;
	const idle = await ev(SUM); await land(s3, FAIL); const idleF = await ev(SUM); await land(s3, `${GOOD}; window.__mock.collect(120000)`); await wait(300);
	const run = await ev(SUM);
	// the flow's card by a real click on its line, wherever the picker finds it
	const pt = JSON.parse(await ev(`JSON.stringify((() => { const st = document.querySelector("#s3-stage").getBoundingClientRect(), c = document.querySelector("#s3-stage canvas"); for (let y = st.top + 60; y < Math.min(st.bottom, innerHeight) - 4; y += 3) for (let x = st.left + 6; x < st.right - 6; x += 4) if (document.elementFromPoint(x, y) === c && window.__mock.scenePickAt(x, y) === "flow:inventory") return { x, y }; return null; })())`));
	if (pt) { await s3.page.mouse.click(pt.x, pt.y); await wait(500); }
	const CARD = `(() => { const c = document.querySelector("#s3-card"); return c.hidden ? null : [...c.children].filter((e) => !e.hidden).map((e) => e.textContent).join(" "); })()`;
	const a = await ev(CARD); await land(s3, FAIL); const b = await ev(CARD), sum = await ev(SUM); await land(s3, GOOD); const c = await ev(CARD);
	await land(s3, `window.__mock.collectEnd()`); const end = await ev(CARD);
	const none = (t) => /or collection is running|no longer running/.test(t ?? "");
	check(N.flow, Boolean(pt) && /collection/i.test(run ?? "") && !none(idleF) && /Whether a collection is running is unknown: the inventory is not read\./.test(idleF ?? "") && (/^No plan/.test(idle) ? /^No plan, backup or patch run is running\./.test(idleF) : idleF.startsWith(idle))
		&& /running now/.test(a ?? "") && !none(b) && /unknown/.test(b ?? "") && /not read/.test(b ?? "") && !none(sum) && /Whether a collection is running is unknown/.test(sum ?? "") && c === a && /no longer running/.test(end ?? ""), J({ pt, idle, idleF, run, a, b, sum, c, end }));
});
test("R14-5 fr1: the verification time", mockChecks(N.verify), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await load(s3, V0);
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-r14fr1done1", verb: "vm_clean_reboot", status: "done", summary: "R14 reboot web-03", created: new Date(Date.now() - 9e6).toISOString(), decision: { at: new Date(Date.now() - 9e6).toISOString() }, final_at: new Date(Date.now() - 9e6).toISOString() }, { id: "p-r14fr1notim", verb: "snapshot_create", status: "done", summary: "R14 snapshot with no time", created: null }), true)`);
	const READ = `(() => { const p = (s) => [...document.querySelectorAll("#evidence .ev-plan")].find((e) => e.textContent.includes(s))?.textContent.split(" · ").pop() ?? null, r = (s) => [...document.querySelectorAll("#reviews-tray .rv-lines")].find((e) => e.__plan?.summary?.includes(s))?.querySelector(".rv-verify")?.textContent ?? null; return { ev: p("R14 reboot"), evNo: p("no time"), tray: r("R14 reboot"), trayNo: r("no time") }; })()`;
	const read = async (js) => { await land(s3, js, WAKE); await wait(1500);
		await ev(`(document.querySelector("#runtime-btn").click(), true)`); await wait(400); const e = await ev(READ); await s3.key("Escape"); await wait(200);
		await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(700); const t = await ev(READ); await s3.key("Escape"); await wait(200); return { ev: e.ev, evNo: e.evNo, tray: t.tray, trayNo: t.trayNo }; };
	const a = await read(""), b = await read(FAIL), c = await read(GOOD);
	const why = "verification time unknown: inventory not read", bare = "verification time unknown", after = /^inventory read after it \(\d\d:\d\d\)$/;
	check(N.verify, [a, c].every((x) => after.test(x.ev ?? "") && after.test(x.tray ?? "")) && b.ev === why && b.tray === why && [a, b, c].every((x) => x.evNo === bare && x.trayNo === bare), J({ a, b, c }));
});
const FEED = `[...document.querySelectorAll("#s3-changes .s3-chg")].map((e) => e.textContent.replace(/^\\d\\d:\\d\\d /, ""))`;
test("R14-5 fr1: never collected", mockChecks(N.first), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev } = s3, MAP = `(() => { const L = [...document.querySelectorAll("#s3-labels .s3-lbl.vm")]; return { note: document.querySelector("#s3-unread").hidden ? null : document.querySelector("#s3-unread").textContent, unknown: L.filter((e) => /faults unknown/.test(e.getAttribute("aria-label")) && !/unknown/.test(e.textContent)).length /* (015-02: in the accessible name, not drawn) */, all: L.length, feed: ${FEED}, live: document.querySelector("#s3-live").textContent }; })()`;
	await load(s3, V0);
	await land(s3, `window.__mock.bodyGet("/api/view/inventory", ${JSON.stringify(MOCK_NEVER)})`); const a = await ev(MAP);
	await land(s3, `window.__mock.bodyGet("/api/view/inventory")`); const b = await ev(MAP);
	await land(s3, FAIL); await land(s3, GOOD); const c = await ev(MAP);
	check(N.first, a.note === "△inventory not collected yet · guest faults unknown" && a.unknown === a.all && a.all > 0 && b.note === null && b.feed.includes("inventory read") && !b.feed.some((f) => /read again/.test(f)) && c.feed.filter((f) => f === "inventory read again").length === 1, J({ a, b, c }));
});
test("R14-5 fr1: a fault in the gap", mockChecks(N.gap), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3;
	await load(s3, V0); await land(s3, FAIL); await land(s3, `${inv("dns-01")}.status = "unreachable"`); const a = await ev(FEED); await land(s3, GOOD); const b = await ev(FEED); await land(s3, ""); const c = await ev(FEED);
	const n = (x) => x.filter((f) => /^dns-01 unreachable/.test(f)).length;
	check(N.gap, uuidOf("dns-01") && n(a) === 0 && n(b) === 1 && n(c) === 1, J({ a, b, c }));
});
