// r14-03-fleet.spec.mjs: Atlas phase 3 fix round after Codex 014, item R14-3 (014-03, Major): the map's urgent list named two unreachable
// guests while the fleet strip above the table still said one. PORT-ONLY checks (tools/port-only.json), written before the fix and seen
// failing first.
//
// 1440 x 900, dock open, Environment. Each fleet read here is one the SCENE started ("vmh:refresh"), except where the check says so.
//   trace     one unreachable guest, a second one (dns-01) injected, then recovered. At the FIRST frame after each read lands: the strip's
//             "unreachable" counter, the rows whose patch cell says "unreach" and the model agree (n, n + 1, n); with the filter on web-01
//             (below) lifted, the map's urgent list names the same guests
//   requests  each of those reads is one /api/view/vms, one inventory and one networks request, and nothing else of the fleet's; the table
//             painted once per read (counted by its own notice, "vmh:fleet-view")
//   kept      across a read that changes a row: the table's scroll and the page's, the focused row and the cursor, the open row, the ticks,
//             the sort, the filter and the half-typed search with its caret (the search holds the focus in a second pass)
//   hidden    with the map at full height (no table on show) a read paints nothing in the table; brought back, the table is right at once,
//             before any new read answers (the mock's reads are held)
import { test, mockChecks } from "../../lib/s3.mjs";
import { J, until, uuidOf, inv, urgent, VIEWS, fresh } from "./fw-helpers.mjs";

const N = {
	trace: "R14-3 (Codex 014-03): a second guest turns unreachable and recovers: at the first frame after each fleet read the scene started, the fleet strip, the table's rows and the map's urgent list say 1, 2, 1",
	requests: "R14-3 (Codex 014-03): the fleet table's repaint on a read asks for nothing (one vms, one inventory and one networks request per read, the scene's) and paints once per read",
	kept: "R14-3 (Codex 014-03): the repaint keeps the table's and the page's scroll, the focused row, the cursor, the open row, the ticks, the sort, the filter and a half-typed search with its caret",
	hidden: "R14-3 (Codex 014-03): with the table not on show a read paints nothing in it, and brought back it is right at once, before any new read answers",
};
const SECOND = "dns-01";
/** The strip, the rows and the model, as they stand. */
const READ = `JSON.stringify((() => { const c = document.querySelector('#fleet-strip .ctr[data-issue="unreachable"] .v');
	return { strip: c ? Number(c.textContent) : null, rows: [...document.querySelectorAll("#fleet-body tr.vrow")].filter((r) => /unreach/.test(r.querySelector('[data-col="patch"]')?.textContent ?? "")).map((r) => r.dataset.vm).sort(),
		urgent: [...document.querySelectorAll("#env-urgent-list button[data-id] .env-urgent-name")].map((e) => e.textContent).sort() }; })())`;
/** Set dns-01's inventory status, start a read by the scene, and read the page at the first frame after it landed. */
const change = (status) => `new Promise((done) => { ${inv(SECOND)}.status = ${J(status)}; ${inv(SECOND)}.detail = "ssh: connect timed out after 8 s"; window.__mock.calls.length = 0; window.__r14paints = 0;
	const count = () => { window.__r14paints++; }; document.addEventListener("vmh:fleet-view", count);
	document.addEventListener("vmh:fleet", () => requestAnimationFrame(() => { const first = ${READ}; setTimeout(() => { document.removeEventListener("vmh:fleet-view", count); done(JSON.stringify({ first: JSON.parse(first), paints: window.__r14paints, calls: window.__mock.callCounts() })); }, 900); }), { once: true });
	document.dispatchEvent(new Event("vmh:refresh")); })`;

test("R14-3: the fleet strip and table follow the scene's reads", mockChecks(N.trace, N.requests), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440); await wait(900);
	// a focus mode that leaves every unreachable guest outside, so the map's urgent list names them all: connections of a guest on its own
	// networks would keep some in focus, so the backend lane is pulled only if both stand outside it; read from the page, not assumed
	const base = JSON.parse(await ev(READ));
	const lane = await ev(`(() => { const l = document.querySelector('.s3-lbl[data-key="net:0000000d-0000-4000-8000-00000000000d"]'); l?.focus({ preventScroll: true }); return Boolean(l); })()`);
	await s3.key("u"); await wait(900);
	const u0 = await urgent(ev);
	const r = [];
	for (const st of ["unreachable", "ok"]) { r.push(JSON.parse(await ev(change(st)))); await wait(400); }
	const [up, down] = r, n0 = base.strip;
	const okAt = (x, n, has) => x.first.strip === n && x.first.rows.length === n && x.first.rows.includes(SECOND) === has && x.first.urgent.length === (has ? u0.n + 1 : u0.n) && x.first.urgent.includes(SECOND) === has;
	check(N.trace, lane && n0 === 1 && base.rows.length === 1 && u0.n >= 1 && okAt(up, 2, true) && okAt(down, 1, false), J({ base, urgent0: u0.n, up: up.first, down: down.first }));
	const one = (x) => ["vms", "inventory", "networks"].every((k) => x.calls[`/api/view/${k}`] === 1) && !Object.keys(x.calls).some((k) => /^\/api\/view\/availability/.test(k));
	check(N.requests, r.every((x) => one(x) && x.paints === 1), J(r.map((x) => ({ paints: x.paints, calls: Object.fromEntries(Object.entries(x.calls).filter(([k]) => /vms|inventory|networks|availability/.test(k))) }))));
});

test("R14-3: what the repaint keeps", mockChecks(N.kept), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait, page } = s3;
	await fresh(s3, VIEWS.dock1440); await wait(900);
	const KEEP = `JSON.stringify((() => { const a = document.activeElement, q = document.querySelector("#fleet-q"), sc = document.querySelector("#fleet-scroll");
		return { top: sc.scrollTop, page: scrollY, active: a?.id || a?.dataset?.vm || a?.tagName, cursor: document.querySelector("#fleet-body tr.is-cursor")?.dataset.vm ?? null, open: document.querySelector("#fleet-body tr.is-open")?.dataset.vm ?? null,
			ticks: [...document.querySelectorAll("#fleet-body tr.vrow[aria-selected=true]")].map((r) => r.dataset.vm), sort: [...document.querySelectorAll("#tab-fleet th[aria-sort]")].map((t) => t.getAttribute("aria-sort")).join(), q: q.value, caret: q.selectionStart, filter: document.querySelector('#fleet-strip .ctr.on')?.dataset.issue ?? null,
			shown: [...document.querySelectorAll("#fleet-body tr.vrow")].map((r) => r.dataset.vm).join() }; })())`;
	// sorted by name downwards (the OS word itself changes when a guest turns unreachable, so that order may rightly move), two rows ticked, the table scrolled, a row far down open and focused: dns-01 itself, whose row the read rebuilds
	await ev(`(document.querySelector('.th-btn[data-sort="name"]').click(), true)`); await wait(200);
	await ev(`(() => { for (const n of ["web-01", "db-01"]) document.querySelector('#fleet-body tr[data-vm="' + n + '"] input').click(); const r = document.querySelector('#fleet-body tr[data-vm="${SECOND}"]'); r.scrollIntoView({ block: "center" }); r.querySelector('[data-col="os"]').click(); return true; })()`); await wait(500);
	const old = await ev(`(window.__r14row = document.querySelector('#fleet-body tr[data-vm="${SECOND}"]'), Boolean(window.__r14row))`);
	const a0 = JSON.parse(await ev(KEEP)), t1 = JSON.parse(await ev(change("unreachable"))), a1 = JSON.parse(await ev(KEEP));
	const rebuilt = await ev(`!window.__r14row.isConnected`);
	// then the search half typed, its caret in the middle, and a counter's filter on
	await ev(`(document.querySelector("#fleet-q").focus(), true)`); await page.keyboard.type("01"); await page.keyboard.press("ArrowLeft"); await wait(200);
	const b0 = JSON.parse(await ev(KEEP)); await ev(change("ok")); const b1 = JSON.parse(await ev(KEEP));
	await ev(`(document.querySelector("#fleet-reset").click(), document.querySelector('#fleet-strip .ctr[data-issue="security"]').click(), true)`); await wait(200);
	const c0 = JSON.parse(await ev(KEEP)); await ev(change("unreachable")); const c1 = JSON.parse(await ev(KEEP));
	check(N.kept, old && rebuilt && t1.first.strip === 2 && a0.top > 0 && a0.active === SECOND && a0.cursor === SECOND && a0.open === SECOND && a0.ticks.length === 2 && J(a0) === J(a1)
		&& b0.q === "01" && b0.caret === 1 && b0.active === "fleet-q" && J(b0) === J(b1) && c0.filter === "security" && J(c0) === J(c1), J({ rebuilt, strip: t1.first.strip, diff: [[a0, a1], [b0, b1], [c0, c1]].map(([x, y]) => Object.keys(x).filter((k) => J(x[k]) !== J(y[k])).map((k) => [k, x[k], y[k]])), a: [a0.top, a0.active, a0.cursor, a0.open, a0.ticks], b: [b0.q, b0.caret, b0.active], c: c0.filter }));
});

test("R14-3: a table not on show", mockChecks(N.hidden), async ({ s3, check }) => {
	test.setTimeout(90_000);
	const { ev, wait } = s3;
	await fresh(s3, VIEWS.dock1440); await wait(900);
	const base = JSON.parse(await ev(READ));
	await ev(`(document.querySelector("#s3-full").click(), true)`); await wait(500);
	const hid = await ev(`document.querySelector("#tab-fleet").hidden`);
	const away = JSON.parse(await ev(change("unreachable")));
	// back: read in the same task as the press, so no answer of the read that showing the table starts can have landed
	const back = JSON.parse(await ev(`(() => { document.querySelector("#s3-full").click(); return ${READ}; })()`));
	await until(wait, async () => (await ev(`!document.querySelector("#tab-fleet").hidden`)) || null, 2000);
	check(N.hidden, hid && base.strip === 1 && away.paints === 0 && away.first.strip === 1 && back.strip === 2 && back.rows.includes(SECOND), J({ hid, base: base.strip, away: { paints: away.paints, strip: away.first.strip }, back }));
});
