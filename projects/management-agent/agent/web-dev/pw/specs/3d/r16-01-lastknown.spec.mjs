// r16-01-lastknown.spec.mjs: Atlas phase 3, item R16 (the owner's decision after Codex 015): while the inventory is not read, its statement offers the
// guests that were urgent at the last good read, as history: the fault in words and the time it was seen, never as a current fault.
// PORT-ONLY checks (tools/port-only.json), written before the change and seen failing first.
//
// Fixtures: log-01 unreachable (seen three hours ago), web-03 service down (seen thirty hours ago, so its date is said), cache-01 service down
// with no usable time. The times are the inventory entries' own; the read itself is "now", so a list of receipt times would show.
import { test, mockChecks } from "../../lib/s3.mjs";
import { MOCK_VMS } from "../../../fixtures.js";
import { J, uuidOf, inv, R14_VIEWS, testFor, load, openSurface, click, isOpen, PANEL } from "./r14-helpers.mjs";
import { fresh } from "./fw-helpers.mjs";

const V0 = R14_VIEWS[0];
const N = {
	list: (v) => `R16: ${v.name}, a lane card open: the statement in it opens the last known urgent guests by a click and by the keyboard, each with its fault and the time it was seen (not the read's), whole on show; Esc gives the focus back; a second failure changes nothing; the next good read closes it with the focus on the count`,
	muted: "R16: the last known urgent guests are drawn as history: no error colour, no fault glyph, no number in the statement; no fault marker on the map; opening them asks the agent for nothing",
	row: "R16: a last known guest chosen from the list is located by its uuid: the focus on its label, the camera and the selection as they were",
	xo: "R16: during the failure a renamed guest keeps its record under its new name, a rebuilt one does not inherit it, a removed one leaves the open list, and a halted one says now halted",
	none: "R16: with nothing urgent at the last good read no list is offered, and the title, the strip and the spoken summary say none urgent at the last read, with that read's time",
	loaded: "R16: a page loaded while the inventory fails offers no list and says that no earlier read is known",
	strip: "R16: the scene collapsed: the strip's statement opens the same list by a click and by the keyboard, whole on show; the next good read closes it and the focus is on a control of the strip",
	last: "R16: an open list of last known guests whose guests have all left the list closes, with the focus on the statement, which is no button any more",
	net: "R16: the network view says the last known urgent guests as text, with fault and time, and drops them at the next good read",
};
const FAIL = `window.__mock.failGet("/api/view/inventory", 502)`, GOOD = `window.__mock.failGet("/api/view/inventory", 0)`, WAKE = `new Event("visibilitychange")`;
const land = async (s3, js, wake = `new Event("vmh:refresh")`) => { await s3.ev(`new Promise((done) => { ${js}; document.addEventListener("vmh:fleet", () => setTimeout(() => done(true), 500), { once: true }); document.dispatchEvent(${wake}); })`); await s3.wait(150); };
/** The three urgent guests with their own collection times. → the words each row must say */
const SEEN = `(() => { const at = (h) => new Date(Date.now() - h * 3600e3), l = ${inv("log-01")}, w = ${inv("web-03")}, c = ${inv("cache-01")}; l.collected_at = at(3).toISOString(); w.collected_at = at(30).toISOString(); c.collected_at = null; w.stale = c.stale = false;
	const t = (d) => d.toLocaleTimeString("en-GB").slice(0, 5), day = (d) => (d.toDateString() === new Date().toDateString() ? "" : d.getDate() + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()] + " ");
	return ["cache-01 · service down · time unknown", "log-01 · unreachable · seen " + day(at(3)) + t(at(3)), "web-03 · service down · seen " + day(at(30)) + t(at(30))]; })()`;
const vms = (f) => `window.__mock.bodyGet("/api/view/vms", ${J(MOCK_VMS.flatMap(f))})`;
/** The list as shown: its heading, its rows, whether each is whole and on top, and where the focus is. */
const LIST = `(() => { const l = document.querySelector("#env-urgent-list"), on = !l.hidden && l.getClientRects().length > 0, a = document.activeElement, top = (e) => { const r = e.getBoundingClientRect(), h = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && (h === e || e.contains(h)); };
	const st = [...document.querySelectorAll("#s3-unread, #env-strip-unread")].find((e) => !e.hidden && e.getClientRects().length)?.getBoundingClientRect(), m = l.getBoundingClientRect(); // (the header's statement: the list hangs under it, not over it)
	return { clear: on && Boolean(st) && m.top >= st.bottom && m.left < st.right && m.right > st.left, open: on, head: on ? l.querySelector(".env-urgent-head").textContent : null, rows: on ? [...l.querySelectorAll("button[data-id]")].map((b) => b.textContent) : [], ids: on ? [...l.querySelectorAll("button[data-id]")].map((b) => b.dataset.id) : [], whole: on && [...l.querySelectorAll("button[data-id]")].every((b) => top(b) && b.scrollWidth <= b.clientWidth + 1), bad: on ? [...l.querySelectorAll("button[data-id]")].map((b) => { const r = b.getBoundingClientRect(), h = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return [[r.left, r.top, r.right, r.bottom].map(Math.round), b.scrollWidth - b.clientWidth, h?.id || h?.className || h?.tagName].join(); }) : [], at: a?.getClientRects().length ? a.id || (a.dataset.id ? "row:" + a.dataset.id : a.dataset.key ?? a.tagName) : "none" }; })()`;
const same = (x, want) => x.open && x.head === "last known urgent · not current" && J(x.rows) === J(want) && x.whole && x.clear;
const role = (ev, id) => ev(`(() => { const e = document.getElementById(${J(id)}); return { role: e.getAttribute("role"), exp: e.getAttribute("aria-expanded"), tab: e.tabIndex, name: e.getAttribute("aria-label"), title: e.title, text: e.textContent }; })()`);

for (const view of R14_VIEWS) {
	const t = testFor(view);
	t.describe(`R16 ${view.name}`, () => {
		if (view.dpr) t.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		t(`R16: the list (${view.name})`, mockChecks(N.list(view)), async ({ s3, check }) => {
			t.setTimeout(120_000);
			const { ev, wait } = s3;
			await load(s3, view); const want = await ev(SEEN); await land(s3, ""); const o = await openSurface(s3, "lane"); await land(s3, FAIL);
			const st = await role(ev, "s3-card-unread"), hit = await click(s3, "#s3-card-unread"), a = await ev(LIST);
			await s3.key("Escape"); await wait(200); const esc = await ev(LIST);
			await s3.key("Enter"); await wait(250); const b = await ev(LIST); await land(s3, ""); const b2 = await ev(LIST);
			await land(s3, GOOD); const c = await ev(LIST);
			check(N.list(view), o.open && st.role === "button" && st.exp === "false" && st.tab === 0 && /last known urgent/.test(st.name ?? "") && hit && [a, b, b2].every((x) => same(x, want) && /^row:/.test(x.at)) && !esc.open && esc.at === "s3-card-unread" && !c.open && c.at === "s3-card-urgent" && (await isOpen(ev, "lane")), J({ a, esc: [esc.open, esc.at], b: [b.whole, b.at], b2: [b2.open, b2.whole, b2.at], c: [c.open, c.at], hit, want, st }));
		});
	});
}
test("R16: history, not a fault", mockChecks(N.muted), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0); await ev(SEEN); await land(s3, ""); await land(s3, FAIL); await ev(`(window.__mock.calls.length = 0, true)`); await click(s3, "#s3-unread"); await wait(300);
	const o = await ev(`(() => { const l = document.querySelector("#env-urgent-list"), probe = document.createElement("i"); probe.style.color = "var(--error)"; document.body.append(probe); const err = getComputedStyle(probe).color; probe.style.color = "var(--error-text)"; const err2 = getComputedStyle(probe).color; probe.remove();
		const red = [l, ...l.querySelectorAll("*")].filter((e) => { const s = getComputedStyle(e); return [s.color, s.borderLeftColor, s.backgroundColor].some((c) => c === err || c === err2); }).length;
		return { open: !l.hidden, red, glyph: /[✕▼]/.test(l.textContent), num: /\\d/.test(document.querySelector("#s3-unread").textContent), chip: document.querySelector("#env-urgent").hidden, map: document.querySelectorAll("#s3-labels .vm.lvl-fault").length, asked: window.__mock.calls.map(String).filter((c) => /inventory|\\/vms/.test(c)).length }; })()`);
	check(N.muted, o.open && o.red === 0 && !o.glyph && !o.num && o.chip && o.map === 0 && o.asked === 0, J(o));
});
test("R16: a row", mockChecks(N.row), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3, STILL = `JSON.stringify([window.__mock.sceneStats().camera, window.__mock.selection()?.uuid ?? null])`;
	await load(s3, V0); await ev(SEEN); await land(s3, ""); await land(s3, FAIL); const a = await ev(STILL); await click(s3, "#s3-unread"); const hit = await click(s3, `#env-urgent-list button[data-id="${uuidOf("log-01")}"]`); await wait(900);
	const l = await ev(LIST), b = await ev(STILL), live = await ev(`document.querySelector("#s3-live").textContent`);
	check(N.row, hit && !l.open && l.at === `vm:${uuidOf("log-01")}` && a === b && /Located log-01/.test(live), J({ hit, l, same: a === b, live }));
});
test("R16: what XO says meanwhile", mockChecks(N.xo), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0); const want = await ev(SEEN); await land(s3, ""); await land(s3, FAIL); await click(s3, "#s3-unread"); await wait(200);
	const time = want.map((w) => w.split(" · ").pop());
	await land(s3, vms((v) => (v.name === "log-01" ? [{ ...v, name: "log-09" }] : v.name === "web-03" ? [{ ...v, uuid: "0000beef-0000-4000-8000-00000000beef" }] : v.name === "cache-01" ? [{ ...v, power_state: "Halted", ip: null }] : [v]))); const a = await ev(LIST);
	await land(s3, vms((v) => (v.name === "log-01" ? [] : [v]))); const b = await ev(LIST);
	check(N.xo, same(a, [`cache-01 · service down · ${time[0]} · now halted`, `log-09 · unreachable · ${time[1]}`]) && J(a.ids) === J([uuidOf("cache-01"), uuidOf("log-01")]) && same(b, [want[0], want[2]]) && /^row:/.test(b.at), J({ a, b }));
});
const HEAL = `for (const e of window.__mock.inventory.vms) { if (e.status === "unreachable" || (e.status === "ok" && e.stale) /* (fw2 N1: a stale entry is not an answer) */) Object.assign(e, { status: "ok", stale: false, collected_at: new Date().toISOString() }); /* (a fresh read: an old entry clears no fault, as in the feed) */ for (const u of e.units?.watched ?? []) u.active = "active"; }`;
test("R16: nothing urgent", mockChecks(N.none), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0); await land(s3, `${HEAL} window.__mock.inventory.generated_at = new Date(Date.now() - 2 * 3600e3).toISOString()`);
	const re = await ev(`(() => { const d = new Date(Date.now() - 2 * 3600e3); return d.toLocaleTimeString("en-GB").slice(0, 5); })()`);
	await land(s3, FAIL); const st = await role(ev, "s3-unread"), sum = await ev(`document.querySelector("#s3-summary").textContent`); await click(s3, "#s3-unread"); const l = await ev(LIST);
	await ev(`(document.querySelector("#s3-stage").focus(), true)`); await s3.key("v"); await wait(900); const strip = await ev(`document.querySelector("#env-strip").innerText`), sr = await role(ev, "env-strip-unread");
	// (fix round 1, the lead's ruling) the read skipped the halted guests, so it does not speak for them
	const left = await ev(`window.__mock.inventory.vms.filter((e) => e.status === "skipped" && !/^sandbox/.test(e.skipped_why)).length`);
	const ok = (x) => new RegExp(`none known urgent at the last read, (\\d+ \\w+ )?${re}; ${left} guests not read then`, "i").test(x);
	check(N.none, st.role === null && st.tab === -1 && ok(st.title) && ok(sum) && ok(strip) && sr.role === null && !l.open, J({ re, st, strip, sum: /[^.]*last read[^.]*/i.exec(sum)?.[0], l: l.open }));
});
test("R16: loaded during the failure", mockChecks(N.loaded), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	// (the mock-up's hook object is caught as the page makes it, so the first inventory read already fails)
	await s3.page.addInitScript(() => { let m; Object.defineProperty(window, "__mock", { configurable: true, get: () => m, set: (v) => { m = v; m.failGet("/api/view/inventory", 502); } }); });
	await fresh(s3, V0); await wait(900);
	const st = await role(ev, "s3-unread"), sum = await ev(`document.querySelector("#s3-summary").textContent`); await ev(`(document.querySelector("#s3-stage").focus(), true)`); await s3.key("v"); await wait(900); const strip = await ev(`document.querySelector("#env-strip").innerText`);
	check(N.loaded, st.role === null && [st.title, sum, strip].every((x) => /no earlier read is known/i.test(x)) && !/none urgent/i.test(strip + sum), J({ st, strip }));
});
test("R16: the strip", mockChecks(N.strip), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await fresh(s3, V0, "#theme=dark&tab=environment&band=collapsed", { frame: false }); await wait(1000); const want = await ev(SEEN); await land(s3, "", WAKE); await land(s3, FAIL, WAKE);
	const st = await role(ev, "env-strip-unread"), hit = await click(s3, "#env-strip-unread"), a = await ev(LIST), exp = await role(ev, "env-strip-unread"); await s3.key("Escape"); await wait(200); const esc = await ev(LIST); await s3.key(" "); await wait(250); const b = await ev(LIST);
	// a longer row (halted meanwhile) in a window half as wide: still whole, and under the statement
	await s3.page.setViewportSize({ width: 720, height: 450 }); await land(s3, vms((v) => [v.name === "cache-01" ? { ...v, power_state: "Halted", ip: null } : v]), WAKE); const w = await ev(LIST), long = want.map((x) => (x.startsWith("cache-01") ? `${x} · now halted` : x));
	await land(s3, GOOD, WAKE); const c = await ev(LIST), inStrip = await ev(`Boolean(document.activeElement?.closest("#env-strip"))`);
	check(N.strip, st.role === "button" && !/\d/.test(st.text) && hit && exp.exp === "true" && same(a, want) && !esc.open && esc.at === "env-strip-unread" && same(b, want) && /^row:/.test(b.at) && same(w, long) && !c.open && inStrip, J({ w, a, hit, exp: exp.exp, esc: esc.at, b: b.at, c: [c.open, c.at], st }));
});
test("R16: all of them gone", mockChecks(N.last), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0); await ev(SEEN); await land(s3, ""); await land(s3, FAIL); await click(s3, "#s3-unread"); await wait(200); const a = await ev(LIST);
	await land(s3, vms((v) => (["log-01", "web-03", "cache-01"].includes(v.name) ? [] : [v]))); const b = await ev(LIST), st = await role(ev, "s3-unread");
	check(N.last, a.open && !b.open && b.at === "s3-unread" && st.role === null && /no longer in the list/.test(st.title), J({ a: a.open, b, st }));
});
test("R16: the network view", mockChecks(N.net), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3;
	await load(s3, V0); const want = await ev(SEEN); await land(s3, ""); await land(s3, FAIL); await s3.key("n"); await wait(600); const a = await ev(`document.querySelector("#net-last")?.textContent ?? null`), tag = await ev(`document.querySelectorAll("#net-last button").length`);
	await s3.key("e"); await wait(300); await land(s3, GOOD); await s3.key("n"); await wait(600); const b = await ev(`document.querySelector("#net-last")?.textContent ?? null`);
	check(N.net, a !== null && /^last known urgent · not current: /.test(a) && want.every((w) => a.includes(w.replaceAll(" · ", ", ").replace(", ", " "))) && tag === 0 && b === null, J({ want, a, b }));
});
