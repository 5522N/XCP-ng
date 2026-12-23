// r16-02-lastknown-fr1.spec.mjs: Atlas phase 3, R16 fix round 1 (the review of 1115bbc): each fault with its own time, a long urgent list
// that scrolls inside the room it has, V with the list open, the list's spoken name, and guests the last good read did not answer for.
// PORT-ONLY checks (tools/port-only.json), written before the change and seen failing first.
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, uuidOf, inv, R14_VIEWS, testFor, load, openSurface, click } from "./r14-helpers.mjs";

const V0 = R14_VIEWS[0], Z = R14_VIEWS.slice(3);
const FAIL = `window.__mock.failGet("/api/view/inventory", 502)`, GOOD = `window.__mock.failGet("/api/view/inventory", 0)`;
const land = async (s3, js, wake = `new Event("vmh:refresh")`) => { await s3.ev(`new Promise((done) => { ${js}; document.addEventListener("vmh:fleet", () => setTimeout(() => done(true), 500), { once: true }); document.dispatchEvent(${wake}); })`); await s3.wait(150); };
const WAKE = `new Event("visibilitychange")`;
/** More faults (log-01 with two, the longest row): with log-01, cache-01 and web-03 eight in all, six of them outside the "backend" lane (what the chip then lists). */
const MANY = `(() => { for (const e of [${["dns-01", "mon-01", "media-01", "orch-01", "build-arch-02"].map((n) => inv(n)).join(", ")}]) { e.status = "unreachable"; e.detail = "ssh: connect timed out after 8 s"; } ${inv("log-01")}.last_ok.units = { failed: [], watched: [{ unit: "rsyslog.service", active: "failed" }] }; return true; })()`;
const N = {
	reach: (v, o) => `R16 fr1: ${v.name}, ${o}: with six or more urgent guests every row of the list can be brought whole into view by the wheel and by the arrow keys, inside the list; the band and the page do not scroll, and the last row can be clicked`,
	v: (v) => `R16 fr1: ${v.name}: V with the last known list open closes it and puts the focus on the statement of the new place, from the scene to the strip and back`,
	vChip: "R16 fr1: V with the chip's own list open closes it and puts the focus on the chip in the new place, from the scene to the strip and back",
	faults: "R16 fr1: a guest that could not be reached over an older service fault says each fault with its own time",
	name: "R16 fr1: the list is spoken as last known urgent guests, not current, while it holds them, and as before after the next good read",
	held: "R16 fr1: a guest held as urgent that the last good read skipped is still listed, with the time of the read that showed the fault",
};
/** The rows by id, whether row `id` is whole inside the list and on top, what has scrolled, and where the focus is. */
const AT = (id) => `(() => { const l = document.querySelector("#env-urgent-list"), b = l.querySelector('button[data-id="${id}"]'), a = document.activeElement, r = b?.getBoundingClientRect(), m = l.getBoundingClientRect(), f = r && !l.hidden ? document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) : null, box = l.closest("#tab-3d")?.getBoundingClientRect();
	return { open: !l.hidden, whole: Boolean(f && b.contains(f) && r.top >= m.top && r.bottom <= m.bottom && m.bottom <= Math.min(innerHeight, box?.bottom ?? innerHeight)), dy: r ? r.top - m.top : 0, at: a?.dataset?.id ?? a?.dataset?.key ?? a?.id ?? null, band: document.querySelector("#tab-3d").scrollTop, page: scrollY, x: (m.left + m.right) / 2, y: m.top + 40, list: [m.top, m.bottom].map(Math.round) }; })()`;

for (const view of Z) {
	const t = testFor(view);
	t.describe(`R16 fr1 ${view.name}`, () => {
		if (view.dpr) t.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		// [the place, the control that opens the list, is the inventory unread, a lane card open, the scene collapsed]
		for (const [o, opener, unread, lane, strip] of [
			["the statement on the map", "#s3-unread", true, false, false], ["the statement in a lane card", "#s3-card-unread", true, true, false], ["the statement in the strip", "#env-strip-unread", true, false, true],
			["the count in a lane card", "#s3-card-urgent", false, true, false], ["the chip in the strip", "#env-urgent", false, true, true]]) {
			t(`R16 fr1: ${o} (${view.name})`, mockChecks(N.reach(view, o)), async ({ s3, check }) => {
				t.setTimeout(120_000);
				const { ev, wait } = s3, bad = [];
				await load(s3, view); await ev(MANY); await land(s3, ""); if (lane) await openSurface(s3, "lane"); if (unread) await land(s3, FAIL);
				if (strip) { await ev(`(document.querySelector("#s3-stage").focus({ preventScroll: true }), true)`); await s3.key("v"); await wait(700); }
				const page0 = await ev(`scrollY`), hit = await click(s3, opener), ids = await ev(`[...document.querySelectorAll("#env-urgent-list button[data-id]")].map((b) => b.dataset.id)`), cut = await ev(`[...document.querySelectorAll("#env-urgent-list .env-urgent-name")].filter((e) => e.scrollWidth > e.clientWidth + 1 || !e.clientWidth).map((e) => e.textContent)`);
				const still = (x) => x.open && x.band === 0 && x.page === page0;
				for (const id of ids) { let x = await ev(AT(id)); await s3.page.mouse.move(x.x, x.y); for (let i = 0; i < 12 && !x.whole; i++) { await s3.page.mouse.wheel(0, x.dy > 40 ? 20 : -20); await wait(120); x = await ev(AT(id)); } if (!x.whole || !still(x)) bad.push(["wheel", ids.indexOf(id), x]); }
				await s3.key("Home"); await wait(100);
				for (const id of ids) { const x = await ev(AT(id)); if (!x.whole || !still(x) || x.at !== id) bad.push(["keys", ids.indexOf(id), x]); await s3.key("ArrowDown"); await wait(80); }
				await s3.key("End"); await wait(100); const last = ids.at(-1), c = await click(s3, `#env-urgent-list button[data-id="${last}"]`); await wait(1500); const z = await ev(AT(last));
				check(N.reach(view, o), hit && ids.length >= 6 && !cut.length && !bad.length && c && !z.open && z.at === `vm:${last}`, J({ hit, n: ids.length, cut, c, z: [z.open, z.at], bad: bad.slice(0, 3), bads: bad.length }));
			});
		}
	});
}
for (const view of [V0, ...Z]) {
	const t = testFor(view);
	t.describe(`R16 fr1 V ${view.name}`, () => {
		if (view.dpr) t.use({ viewport: view.viewport, deviceScaleFactor: view.dpr });
		t(`R16 fr1: V (${view.name})`, mockChecks(N.v(view)), async ({ s3, check }) => {
			t.setTimeout(60_000);
			const { ev, wait } = s3; await load(s3, view); await land(s3, FAIL); const hit = await click(s3, "#s3-unread"), o1 = await ev(AT("x"));
			await s3.key("v"); await wait(900); const a = await ev(AT("x")); await s3.key("Enter"); await wait(300); const o2 = await ev(AT("x"));
			await s3.key("v"); await wait(1500); const b = await ev(AT("x"));
			check(N.v(view), hit && o1.open && !a.open && a.at === "env-strip-unread" && o2.open && !b.open && b.at === "s3-unread", J({ hit, o1: o1.open, a: [a.open, a.at], o2: o2.open, b: [b.open, b.at] }));
		});
	});
}
test("R16 fr1: V, the chip", mockChecks(N.vChip), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3; await load(s3, V0); await openSurface(s3, "lane"); await click(s3, "#s3-card .s3-close"); await wait(400); const hit = await click(s3, "#env-urgent"), o1 = await ev(AT("x"));
	await s3.key("v"); await wait(900); const a = await ev(AT("x")); await s3.key("Enter"); await wait(300); const o2 = await ev(AT("x"));
	await s3.key("v"); await wait(1500); const b = await ev(AT("x"));
	check(N.vChip, hit && o1.open && !a.open && a.at === "env-urgent" && o2.open && !b.open && b.at === "env-urgent", J({ hit, o1: o1.open, a: [a.open, a.at], o2: o2.open, b: [b.open, b.at] }));
});
/** "seen …" for a time `h` hours ago, as the list says it. */
const SEEN = (h) => `(() => { const d = new Date(Date.now() - ${h} * 3600e3); return "seen " + (d.toDateString() === new Date().toDateString() ? "" : d.getDate() + " " + d.toLocaleString("en-GB", { month: "short" }).slice(0, 3) + " " + (d.getFullYear() === new Date().getFullYear() ? "" : d.getFullYear() + " ")) + d.toLocaleTimeString("en-GB").slice(0, 5); })()`;
const rowOf = (n) => `document.querySelector('#env-urgent-list button[data-id="${uuidOf(n)}"]')?.textContent ?? null`;
test("R16 fr1: two faults, and the name", mockChecks(N.faults, N.name), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3, label = `document.querySelector("#env-urgent-list").getAttribute("aria-label")`;
	await load(s3, V0); const l0 = await ev(label), want = [await ev(SEEN(1)), await ev(SEEN(30))];
	await ev(`(() => { const e = ${inv("log-01")}; e.collected_at = new Date(Date.now() - 3600e3).toISOString(); e.last_ok.collected_at = new Date(Date.now() - 30 * 3600e3).toISOString(); e.last_ok.units = { failed: [], watched: [{ unit: "rsyslog.service", active: "failed" }] }; return true; })()`);
	await land(s3, ""); await land(s3, FAIL); await click(s3, "#s3-unread"); const row = await ev(rowOf("log-01")), name = await ev(`document.querySelector('#env-urgent-list button[data-id="${uuidOf("log-01")}"]')?.getAttribute("aria-label") ?? ""`), l1 = await ev(label);
	// (the caret's room, for the record: the statement with and without it)
	const px = await ev(`(() => { const e = document.querySelector("#s3-unread"), w = e.getBoundingClientRect().width; e.removeAttribute("role"); const n = e.getBoundingClientRect().width; e.setAttribute("role", "button"); return [w, n, w - n]; })()`);
	await land(s3, GOOD); const l2 = await ev(label);
	check(N.faults, row === `log-01 · unreachable · ${want[0]} · service down · ${want[1]}` && want.every((w) => name.includes(w)), J({ row, want, name, px }));
	check(N.name, /urgent guests outside the focus/i.test(l0) && l1 === "Last known urgent guests, not current" && l2 === l0, J({ l0, l1, l2 }));
});
test("R16 fr1: held through a skipped read", mockChecks(N.held), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3; await load(s3, V0); const want = await ev(SEEN(3)); await ev(`(${inv("log-01")}.collected_at = new Date(Date.now() - 3 * 3600e3).toISOString(), true)`); await land(s3, "");
	await ev(`(() => { const e = ${inv("log-01")}; e.status = "skipped"; e.skipped_why = "patching in progress (an rb_patch or patch_vm plan is running)"; e.collected_at = null; e.detail = null; return true; })()`); await land(s3, ""); await land(s3, FAIL);
	await click(s3, "#s3-unread"); const row = await ev(rowOf("log-01"));
	check(N.held, row === `log-01 · unreachable · ${want}`, J({ row, want }));
});
