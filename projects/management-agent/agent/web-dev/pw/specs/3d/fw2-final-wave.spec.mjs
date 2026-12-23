// fw2-final-wave.spec.mjs: Atlas phase 3, the final fix wave (final-review-2). PORT-ONLY checks (tools/port-only.json), written before the change.
//
// Reads are driven the way production drives them: the scheduler's own jobs (window.__mock.runJob → poll.js runNow), "fleet" (app.js, every 60 s)
// and "scene" (scene3d.js, every 10 s; its own fleet read is due when the model is older than 150 s, so the clock is moved on). Never
// "vmh:refresh": only the mock-up and the checks send that, it makes the scene read for itself, and that hid I1.
//
//   I1  "could not refresh" goes when the VM list is back, whoever read it: failure and recovery by either job, and with the scene hidden
//       meanwhile; the scene's back-off ends too
//   M2  a row repaints when only its inventory entry's status, reason or detail changed      M3  an inventory never collected shows no zeros
//   M4, M5  a partly read guest names what was not read in the table, the Inspector and the network view      M6  the table's error stays
//   N2, N3  the heading of the last known list stays in view, and its scroll bar has its own room
import { test, mockChecks } from "../../lib/s3.mjs";
import { MOCK_NEVER } from "../../../fixtures.js";
import { J, until, uuidOf, inv, R14_VIEWS, load, click } from "./r14-helpers.mjs";

const N = {
	rec: (h) => `fw2 I1: ${h}: the map says could not refresh while the VM list fails, and as of again once it is back: the caption, its title, the freshness line and their colour; no word of it stays`,
	back: "fw2 I1: after the fleet job's recovery the scene's own back-off is over: a model older than 150 s is read again at the scene's next tick",
	note: "fw2 M6: the table's Could not load the VM list stays through a key, a filter and its reset while the list fails, and goes at the recovery",
	row: "fw2 M2: a guest whose inventory entry becomes skipped, with the same last good figures, says skipped in its row; a new reason or detail is in its title",
	never: "fw2 M3: an inventory never collected, as the broker answers it: not collected yet in the strip, the footer, the row, the map, the card, the Inspector and the network view; no zero",
	part: "fw2 M4: a partly read guest names security, reboot and failed units as not read in the table's row and the Inspector's overview; its processes tab does not say none",
	net: "fw2 M5: the network view's chip says what was not read of one guest and why another was skipped; a fully read guest's chip says neither",
	head: "fw2 N2, N3: the last known list scrolled to its end keeps its heading whole, on top and clear of the focused row, at every row by the arrow keys; its scroll bar has its own room",
};
const VMS = (s) => `window.__mock.failGet("/api/view/vms", ${s})`, V0 = R14_VIEWS[0];
/** Run a scheduler job and wait until a fleet read has ended (good or failed) and what follows it has been drawn. */
const job = async (s3, name, js = "") => { const r = await s3.ev(`new Promise((done) => { ${js}; const end = (e) => setTimeout(() => done(e.type), 600); for (const t of ["vmh:fleet", "vmh:fleet-failed"]) document.addEventListener(t, end, { once: true }); if (!window.__mock.runJob(${J(name)})) done("not started"); setTimeout(() => done("no fleet read"), 6000); })`); await s3.wait(150); return r; };
/** The scene's own read: the model made older than its limit, then the scene's tick. */
const own = (s3, js = "", ms = 700_000) => job(s3, "scene", `${js}; window.__mock.shiftClock(${ms})`);
const CAP = `(() => { const c = document.querySelector("#s3-caption"), f = document.querySelector("#s3-fresh"); return { cap: c.textContent, title: c.title, fresh: f.textContent, stale: [c, f].map((e) => e.classList.contains("stale")) }; })()`;
const failed = (x) => /data from \d\d:\d\d \(could not refresh\)/.test(x.cap) && /could not be re-read/.test(x.title) && /could not refresh/.test(x.fresh) && x.stale.every(Boolean);
const good = (x) => /as of|· \d\d:\d\d:\d\d ·/.test(x.cap) && /^as of \d\d:\d\d:\d\d/.test(x.fresh) && !/could not|re-read/.test(x.cap + x.title + x.fresh) && !x.stale.some(Boolean);
const HOW = {
	jobjob: ["fails and recovers in the fleet job", (s3) => job(s3, "fleet", VMS(502)), (s3) => job(s3, "fleet", VMS(0))],
	ownjob: ["fails in the scene's own read, recovers in the fleet job", (s3) => own(s3, VMS(502)), (s3) => job(s3, "fleet", VMS(0))],
	jobown: ["fails in the fleet job, recovers in the scene's own read", (s3) => job(s3, "fleet", VMS(502)), (s3) => own(s3, VMS(0))],
};
for (const [k, [words, down, up]] of Object.entries(HOW)) test(`fw2 I1: ${k}`, mockChecks(N.rec(words)), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3; await load(s3, V0); const a = await ev(CAP), d = await down(s3), b = await ev(CAP), u = await up(s3); await wait(1200); const c = await ev(CAP);
	check(N.rec(words), good(a) && d === "vmh:fleet-failed" && failed(b) && u === "vmh:fleet" && good(c), J({ d, u, a, b, c }));
});
test("fw2 I1: hidden", mockChecks(N.rec("the scene is hidden during the recovery"), N.back), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3, key = async (k, ms) => { await ev(`(document.activeElement?.blur?.(), true)`); await s3.key(k); await wait(ms); };
	await load(s3, V0); await own(s3, VMS(502)); await own(s3); const b = await ev(CAP);
	await key("v", 600); const u = await job(s3, "fleet", VMS(0)); await key("v", 1500); const c = await ev(CAP);
	check(N.rec("the scene is hidden during the recovery"), failed(b) && u === "vmh:fleet" && good(c), J({ u, b, c }));
	const r = await own(s3, "", 160_000);
	check(N.back, r === "vmh:fleet", J({ r }));
});
test("fw2 M6", mockChecks(N.note), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev, wait } = s3, note = () => ev(`(() => { const n = document.querySelector("#fleet-note"); return n.hidden ? null : n.textContent; })()`), T = [];
	await load(s3, V0); T.push(await note()); await job(s3, "fleet", VMS(502)); T.push(await note());
	await ev(`(document.activeElement?.blur?.(), true)`); await s3.key("j"); await wait(150); T.push(await note());
	await ev(`(document.querySelector('#fleet-strip .ctr[data-issue="security"]').click(), true)`); await wait(200); T.push(await note());
	await ev(`(document.querySelector("#fleet-reset").click(), true)`); await wait(300); T.push(await note());
	await job(s3, "fleet", VMS(0)); T.push(await note());
	check(N.note, T[0] === null && T.slice(1, 5).every((t) => /Could not load the VM list/.test(t ?? "")) && T[5] === null, J(T));
});
const ROW = (n) => `(() => { const r = [...document.querySelectorAll("#fleet-body tr.vrow")].find((x) => x.dataset.vm === ${J(n)}); return Object.fromEntries(["patch", "units"].map((c) => { const t = r.querySelector('td[data-col="' + c + '"]'); return [c, [...t.querySelectorAll("[title]")].map((e) => e.textContent + " = " + e.title).join(" | ")]; })); })()`;
test("fw2 M2", mockChecks(N.row), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3, G = "dns-01"; await load(s3, V0); await job(s3, "fleet", `(() => { const e = ${inv(G)}; e.status = "ok"; e.stale = false; })()`); const a = await ev(ROW(G));
	await job(s3, "fleet", `(() => { const e = ${inv(G)}, last = structuredClone(e); e.status = "skipped"; e.skipped_why = "not running (halted)"; e.last_ok = last; })()`); const b = await ev(ROW(G));
	await job(s3, "fleet", `${inv(G)}.skipped_why = "no address reported"`); const c = await ev(ROW(G));
	await job(s3, "fleet", `(() => { const e = ${inv(G)}; e.status = "unreachable"; e.detail = "first words"; })()`); await job(s3, "fleet", `${inv(G)}.detail = "second words"`); const d = await ev(ROW(G));
	check(N.row, !/skipped/.test(a.patch) && /skipped = not running \(halted\)/.test(b.patch) && /no address reported/.test(c.patch) && /second words/.test(d.patch), J({ a, b, c, d }));
});
const open = async (s3, n) => { await s3.ev(`(document.querySelector('#s3-labels .s3-lbl[data-key="vm:${uuidOf(n)}"]').click(), document.querySelector('[data-dock="inspector"], #dock-inspector')?.click(), true)`); await s3.wait(600); };
const tab = async (s3, id) => { await s3.ev(`(document.querySelector(${J(id)}).click(), true)`); await s3.wait(250); return s3.ev(`document.querySelector("#insp-body").textContent`); };
const chip = async (s3, ...names) => { await s3.ev(`(document.activeElement?.blur?.(), true)`); await s3.key("n"); await s3.wait(900); return s3.ev(`${J(names)}.map((n) => [...document.querySelectorAll("#tab-network .vm-chip")].find((e) => e.title.startsWith(n + " ·"))?.title ?? null)`); };
test("fw2 M3", mockChecks(N.never), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3; await load(s3, V0); await job(s3, "fleet", `window.__mock.bodyGet("/api/view/inventory", ${JSON.stringify(MOCK_NEVER)})`);
	const a = await ev(`({ n: [...document.querySelectorAll("#fleet-strip .ctr .v")].map((e) => e.textContent), sub: document.querySelector("#fleet-strip .ctr-info .sub").textContent, foot: document.querySelector("#fleet-updated").textContent, map: document.querySelector("#s3-unread").textContent, mapHidden: document.querySelector("#s3-unread").hidden, sum: document.querySelector("#s3-summary").textContent })`), row = await ev(ROW("dns-01"));
	await open(s3, "dns-01"); const card = await ev(`document.querySelector("#s3-card").textContent`), insp = await tab(s3, "#itab-overview"), patch = await tab(s3, "#itab-patch"), [c] = await chip(s3, "dns-01");
	check(N.never, a.n.length > 0 && a.n.every((x) => x === "—") && a.sub === "patched this month: not collected yet" && /inventory not collected yet/.test(a.foot) && !a.mapHidden && /inventory not collected yet · guest faults unknown/.test(a.map) && !/No VM needs|No other VM/.test(a.sum)
		&& /Not collected yet/.test(row.patch) && !/skipped/.test(row.patch) && /not collected yet/.test(card) && [insp, patch].every((t) => /Not collected yet/.test(t)) && /faults not collected yet/.test(c ?? ""), J({ ...a, sum: a.sum.slice(0, 10), row, card: card.slice(0, 160), insp: insp.slice(0, 120), patch: patch.slice(0, 120), c }));
});
test("fw2 M4, M5", mockChecks(N.part, N.net), async ({ s3, check }) => {
	test.setTimeout(60_000);
	const { ev } = s3, G = "dns-01"; await load(s3, V0);
	await job(s3, "fleet", `(() => { for (const n of ["dns-01", "mon-01", "media-01"]) { const e = window.__mock.inventory.vms.find((x) => x.vm === n); e.status = "ok"; e.stale = false; e.patch.manager = "dnf"; e.patch.security = 0; e.patch.reboot_needed = false; e.os.kernel_current = true; e.units = { failed: [], watched: [] }; }
		const p = ${inv(G)}, h = ${inv("mon-01")}; p.status = "incomplete"; p.detail = "read cut off by the 90 s limit"; p.patch.security = null; p.patch.reboot_needed = null; h.last_ok = structuredClone(h); h.status = "skipped"; h.skipped_why = "not running (halted)"; })()`);
	const row = await ev(ROW(G)), fit = await ev(`[...document.querySelectorAll('#fleet-body td[data-col="patch"], #fleet-body td[data-col="units"]')].filter((e) => e.scrollWidth > e.clientWidth + 1).length`);
	await open(s3, G); const over = await tab(s3, "#itab-overview"), procs = await tab(s3, "#itab-processes"), failedPart = /failed units.{0,30}/.exec(procs)?.[0] ?? "";
	check(N.part, /security, reboot not read/.test(row.patch) && /failed units not read/i.test(row.units) && fit === 0 && /Security, reboot, failed units not read/i.test(over) && /not read/.test(failedPart) && !/none/.test(failedPart), J({ row, fit, over: over.slice(0, 200), failedPart }));
	const c = await chip(s3, G, "mon-01", "media-01");
	check(N.net, /security, reboot, failed units not read/.test(c[0] ?? "") && /faults unknown \(not running\)/.test(c[1] ?? "") && Boolean(c[2]) && !/not read|unknown/.test(c[2]), J(c));
});
test("fw2 N2, N3", mockChecks(N.head), async ({ s3, check, page }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3, bad = []; await page.setViewportSize({ width: 1120, height: 560 }); await load(s3, { name: "low", w: 1120, h: 560, viewport: { width: 1120, height: 560 } });
	await job(s3, "fleet", `(() => { for (const e of [${["dns-01", "mon-01", "media-01", "orch-01", "build-arch-02", "web-01", "web-02", "web-04", "db-01"].map((n) => inv(n)).join(", ")}]) { e.status = "unreachable"; e.detail = "ssh: connect timed out after 8 s"; } })()`);
	await job(s3, "fleet", `window.__mock.failGet("/api/view/inventory", 502)`);
	const hit = await click(s3, "#s3-unread"); await s3.key("Home"); await wait(100);
	const AT = `(() => { const l = document.querySelector("#env-urgent-list"), h = l.querySelector(".env-urgent-head"), r = h.getBoundingClientRect(), m = l.getBoundingClientRect(), a = document.activeElement, b = a.getBoundingClientRect(), on = (x, y) => { const e = document.elementFromPoint(x, y); return e === h || h.contains(e); };
		return { text: h.textContent, id: a.dataset.id ?? null, scroll: l.scrollTop, over: l.scrollHeight - l.clientHeight, head: r.top >= m.top && r.bottom <= m.bottom && on(r.left + 8, r.top + 2) && on((r.left + r.right) / 2, (r.top + r.bottom) / 2) && on(r.left + 8, r.bottom - 2), gap: document.elementFromPoint((r.left + r.right) / 2, m.top + l.clientTop + 1)?.closest("button") ? "a row shows above the heading" : "", row: b.top >= r.bottom - 1 && b.bottom <= m.bottom, gutter: getComputedStyle(l).scrollbarGutter }; })()`;
	const ids = await ev(`[...document.querySelectorAll("#env-urgent-list button[data-id]")].map((b) => b.dataset.id)`); let end = null;
	for (const dir of ["ArrowDown", "ArrowUp"]) for (let i = 0; i < ids.length; i++) { const x = await ev(AT); if (!x.head || !x.row || x.gap || !x.id) bad.push([dir, i, x]); if (dir === "ArrowDown" && i === ids.length - 1) end = x; if (i < ids.length - 1) { await s3.key(dir); await wait(80); } }
	check(N.head, hit && ids.length >= 9 && end?.over > 40 && end.scroll > 0 && end.text === "last known urgent · not current" && !bad.length && end.gutter === "stable", J({ hit, n: ids.length, end, bads: bad.length, bad: bad.slice(0, 2) }));
});
