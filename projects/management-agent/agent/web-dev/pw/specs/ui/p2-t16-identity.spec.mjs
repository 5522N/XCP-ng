// p2-t16-identity.spec.mjs: ui-test.mjs 3304-3460, Atlas Task 16: guest identity by uuid (Codex 003-02; spec §12 001-01 "find, not
// identity", 001-03 "four independent identities") and its carried fixes (ST-5's read time limit, the reviews tray's stale
// failure). #dup=web-01 (mock-sim.js) adds a second guest named web-01 with its own uuid and identical data, so every check reads
// uuids. One test per old t3section; each loads its own pages.
import { test, expect, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120, t4, netQuiet } from "./p2-helpers.mjs";

// The scheduler jobs view (the tabs' 60 s refresh), bios-run and inspector-stats read with the opt-in time limit (READ_TIMEOUT_MS):
// mock-api.js logs `limited` for a call that came with core.js api()'s abort signal, which exists only when a limit was given.
const t16unlimited = async (ev) => JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.method === "GET" && !c.limited).map((c) => c.path.split("?")[0]))`));

test("Task 16 carry: the view, BIOS and inspector-stats jobs read with a time limit", mockChecks(
	"Task 16 carry (ST-5): every GET of the tabs' 60 s refresh (host, watch, backups, digest, audit, memory) carries the read time limit",
	"Task 16 carry (ST-5): the running BIOS card's job reads the BIOS block with the time limit",
	"Task 16 carry (ST-5): the inspector's performance job reads vm-stats with the time limit"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con), { t4counts } = t4(con, check);
	const views = {};
	for (const v of ["host", "watch", "backups", "digest", "audit", "memory"]) {
		await con.go(`#theme=atlas&tab=${v}&dock=agent`);
		await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
		await ev(`(window.__mock.calls.length = 0, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500); // measures: every GET of one wake (the view job runs once), counted
		views[v] = { runs: (await t4counts()), unlimited: await t16unlimited(ev) };
	}
	const viewOk = Object.values(views).every((x) => x.unlimited.length === 0 && Object.keys(x.runs).some((p) => p.startsWith("/api/view/") || p === "/api/watch"));
	check("Task 16 carry (ST-5): every GET of the tabs' 60 s refresh (host, watch, backups, digest, audit, memory) carries the read time limit",
		viewOk, JSON.stringify(Object.fromEntries(Object.entries(views).map(([k, x]) => [k, x.unlimited]))));
	// bios-run: the running card's job re-reads the BIOS block once REFRESH_MS (30 s) has passed since its last read (the clock shifted).
	await ev(`(window.__mock.biosVariant.v = "cycle", true)`);
	await con.go("#theme=atlas&tab=host&dock=agent");
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	const card = await ev(`!!document.querySelector("#bx-run")`);
	// (a bare visibilitychange runs every active job once: the view job's renderHost reads the BIOS block, and bios-run reads it
	// again; so at least 2 reads, the job's own included)
	await ev(`(window.__mock.calls.length = 0, window.__mock.shiftClock(31_000), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500); // measures: the reads of one wake
	const biosCalls = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.path.startsWith("/api/view/bios")).map((c) => c.limited))`));
	await ev(`(window.__mock.biosVariant.v = "ok", true)`);
	check("Task 16 carry (ST-5): the running BIOS card's job reads the BIOS block with the time limit", card && biosCalls.length >= 2 && biosCalls.every(Boolean), JSON.stringify({ card, biosCalls }));
	// inspector-stats: the performance section's 10 s job (the inspector on show).
	await con.go("#theme=atlas&tab=fleet&dock=inspector");
	await ev(`document.querySelector('tr.vrow[data-vm="db-01"]').click(), true`); await wait(500); await h.blur(); await key("4"); await wait(800);
	await ev(`(window.__mock.calls.length = 0, true)`); await wait(11_000); // measures: one 10 s tick of the performance job
	const stats = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => c.path.startsWith("/api/view/vm-stats")).map((c) => c.limited))`));
	check("Task 16 carry (ST-5): the inspector's performance job reads vm-stats with the time limit", stats.length >= 1 && stats.every(Boolean), JSON.stringify(stats));
});

test("Task 16 carry: an older failed reviews read is not reported once a newer read is good", mockChecks("Task 16 carry: an older reviews read failing after a newer good one is not reported; the card is focused as current"), async ({ con, check }) => {
	const { ev, wait } = con, key = key120(con);
	// openReview's own re-read (A) is slow and FAILS after a newer read (B) answered well: the list on show is B's, current; the tray
	// must not say "could not be read" (with a 01:00:00 epoch stamp) and must focus the card.
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await ev(`window.__mock.setHidden(true)`); await wait(300); // (no scheduler read in between: only A and B run)
	const pid = await ev(`window.__mock.misc.approvals.pending[0].id`);
	await ev(`(window.__mock.delayGet("/api/approvals", 1500), window.__d16open = window.__mock.openReview(${JSON.stringify(pid)}), true)`); await wait(300);
	await ev(`(window.__mock.delayGet("/api/approvals", 0), true)`);
	await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	await ev(`(window.__mock.failGet("/api/approvals", 502), true)`);
	await ev(`window.__d16open.then(() => true)`); await wait(200);
	const r = { note: await ev(`document.querySelector("#reviews-tray .reviews-note")?.textContent ?? null`), focus: await ev(`document.activeElement?.dataset?.plan ?? null`) };
	await ev(`(window.__mock.failGet("/api/approvals", 0), true)`);
	await ev(`window.__mock.setHidden(false)`); await wait(300); await key("Escape");
	check("Task 16 carry: an older reviews read failing after a newer good one is not reported; the card is focused as current",
		!/could not be read/.test(r.note ?? "") && r.focus === pid, JSON.stringify({ ...r, pid }));
});

test("Task 16: two guests named web-01 are two rows, each selected, ticked and opened by its own uuid", mockChecks(
	"Task 16: #dup=web-01 renders both rows (30 in all), each carrying its own uuid",
	"Task 16: a click selects that row's own uuid, and the cursor sits on that row alone",
	"Task 16: Enter on a row opens that row's guest (selection, inspector and the open row on its uuid); k then Enter opens the other",
	"Task 16: ticking one web-01 ticks that row alone",
	"Task 16: the selection, the ticks and the Ask context stay independent (select u1 with u0 ticked; Ask names the ticked guest)",
	"Task 16: renaming one guest: its row, its tick, the selection and the inspector follow its uuid (the other keeps its own)",
	"Task 16: a new guest built under the old name inherits no selection, tick, cursor, open row or inspector"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait, dockMode, inspTitle } = con, key = key120(con);
	const { t16rows, t16row, t16sel, t16insp, t16wake } = h;
	await con.go("#theme=atlas&tab=fleet&dock=agent&dup=web-01");
	const want = JSON.parse(await ev(`JSON.stringify(window.__mock.inventory.vms.filter((e) => e.vm === "web-01").map((e) => e.uuid))`));
	const all = await t16rows(), dups = all.filter((r) => r.name === "web-01");
	check("Task 16: #dup=web-01 renders both rows (30 in all), each carrying its own uuid", all.length === 30 && dups.length === 2 && want.length === 2 && dups.every((r) => want.includes(r.uuid)) && dups[0].uuid !== dups[1].uuid, JSON.stringify({ n: all.length, dups, want }));
	const [u0, u1] = dups.map((r) => r.uuid);
	// (a chain on one page: each step's selection, cursor, ticks and inspector are the state the next step starts from; the small
	// waits after each click or key are kept, the reads after them being intermediate values)
	// Pointer: a click selects THAT row's uuid (and moves the cursor onto that row only).
	await ev(`${t16row(u0)}.click(), true`); await wait(300);
	const p0 = { sel: (await t16sel())?.uuid, cur: (await t16rows()).filter((r) => r.cursor).map((r) => r.uuid) };
	await ev(`${t16row(u1)}.click(), true`); await wait(300);
	const p1 = { sel: (await t16sel())?.uuid, cur: (await t16rows()).filter((r) => r.cursor).map((r) => r.uuid) };
	check("Task 16: a click selects that row's own uuid, and the cursor sits on that row alone", p0.sel === u0 && p0.cur.join() === u0 && p1.sel === u1 && p1.cur.join() === u1, JSON.stringify({ p0, p1, u0, u1 }));
	// Keyboard: Enter on the cursor row opens THAT guest (the dock switches to the Inspector on its uuid); k/j move between the two.
	await ev(`${t16row(u1)}.focus(), true`); await key("Enter"); await wait(600);
	const e1 = { sel: (await t16sel())?.uuid, insp: await t16insp(), dock: await dockMode(), open: (await t16rows()).filter((r) => r.open).map((r) => r.uuid) };
	await ev(`${t16row(u1)}.focus(), true`); await key("k"); await wait(200); await key("Enter"); await wait(600);
	const e0 = { sel: (await t16sel())?.uuid, insp: await t16insp(), cur: (await t16rows()).filter((r) => r.cursor).map((r) => r.uuid), open: (await t16rows()).filter((r) => r.open).map((r) => r.uuid) };
	check("Task 16: Enter on a row opens that row's guest (selection, inspector and the open row on its uuid); k then Enter opens the other",
		e1.sel === u1 && e1.insp === u1 && e1.dock === "inspector" && e1.open.join() === u1 && e0.sel === u0 && e0.insp === u0 && e0.cur.join() === u0 && e0.open.join() === u0, JSON.stringify({ e1, e0, u0, u1 }));
	// Ticks: ticking one ticks one (the other web-01 stays unticked; the bar counts one).
	await ev(`(${t16row(u0)}.querySelector("input").click(), true)`); await wait(300);
	const t = { rows: (await t16rows()).filter((r) => r.ticked || r.box).map((r) => r.uuid), count: await ev(`document.querySelector("#fleet-selcount")?.textContent ?? null`) };
	check("Task 16: ticking one web-01 ticks that row alone", t.rows.join() === u0 && t.count === "1 selected", JSON.stringify({ t, u0 }));
	// Independence: select the OTHER one; the tick stays on u0, the inspector follows the selection; Ask takes the ticked rows (by uuid since Task 20)
	// and changes neither the selection nor the inspector.
	await ev(`${t16row(u1)}.click(), true`); await wait(400);
	await ev(`([...document.querySelectorAll("#fleet-selbar button")].find((b) => /ask the agent/.test(b.textContent)).click(), true)`); await wait(400);
	const ind = { sel: (await t16sel())?.uuid, insp: await t16insp(), ticked: (await t16rows()).filter((r) => r.ticked).map((r) => r.uuid), chips: await con.ctxChips() };
	await con.clearComposer();
	check("Task 16: the selection, the ticks and the Ask context stay independent (select u1 with u0 ticked; Ask names the ticked guest)",
		ind.sel === u1 && ind.insp === u1 && ind.ticked.join() === u0 && JSON.stringify(ind.chips) === JSON.stringify(["web-01"]), JSON.stringify({ ind, u0, u1 }));
	// Rename: tick u1 too, select it, then rename it in Xen Orchestra: the row, its tick, the selection and the inspector follow its uuid.
	await ev(`(${t16row(u1)}.querySelector("input").click(), true)`); await wait(200);
	await ev(`window.__mock.renameVmUuid(${JSON.stringify(u1)}, "web-01b")`);
	const renamed = await t16wake(async () => (await t16rows()).some((r) => r.uuid === u1 && r.name === "web-01b"));
	const rn = { rows: (await t16rows()).filter((r) => r.uuid === u0 || r.uuid === u1), sel: await t16sel(), insp: await t16insp(), title: await inspTitle() };
	check("Task 16: renaming one guest: its row, its tick, the selection and the inspector follow its uuid (the other keeps its own)",
		renamed && rn.rows.find((r) => r.uuid === u1)?.name === "web-01b" && rn.rows.find((r) => r.uuid === u1)?.ticked && rn.rows.find((r) => r.uuid === u0)?.ticked
		&& rn.rows.find((r) => r.uuid === u0)?.name === "web-01" && rn.sel?.uuid === u1 && rn.sel?.name === "web-01b" && rn.insp === u1 && rn.title === "web-01b", JSON.stringify({ renamed, rn }));
	// Replace: the renamed guest is destroyed and a NEW one is built under its name: it inherits no selection, tick, cursor or inspector.
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	const replaced = await t16wake(async () => (await t16rows()).some((r) => r.uuid === u2) && !(await t16rows()).some((r) => r.uuid === u1));
	await wait(400); // (kept: a "keeps no state" read after the new row has drawn: the 400 ms lets a late repaint undo it, as before)
	const rp = { row: (await t16rows()).find((r) => r.uuid === u2), sel: await t16sel(), insp: await t16insp(), count: await ev(`document.querySelector("#fleet-selcount")?.textContent ?? null`) };
	check("Task 16: a new guest built under the old name inherits no selection, tick, cursor, open row or inspector",
		replaced && typeof u2 === "string" && u2 !== u1 && rp.row?.name === "web-01b" && !rp.row.ticked && !rp.row.box && !rp.row.cursor && !rp.row.open
		&& rp.sel?.uuid !== u2 && rp.insp !== u2 && rp.count === "1 selected", JSON.stringify({ replaced, u2, rp }));
});

test("Task 16: a bare name opens a guest only when it is unique; otherwise nothing, and the reason", mockChecks(
	"Task 16: &vm=<shared name> selects and opens nothing, and the notice line says '2 guests named web-01'",
	"Task 16: &vm=<unique name> still opens that guest",
	"Task 16: a network chip of a shared name opens a guest of that name by its uuid (never by the name)",
	"Task 16: the inspector's performance section of a shared name asks nothing by that name and says '2 guests named web-01'"), async ({ con, context, check, checkPoll }) => {
	const h = uiHelpers(con, { context }), { ev, wait, inspTitle } = con, key = key120(con), { t16row, t16sel, t16insp } = h;
	// The mock-up's &vm= is the one name-only open (mock-shim.js): unique opens, shared opens nothing and says why.
	await con.go("#theme=atlas&tab=fleet&dock=agent&dup=web-01&vm=web-01");
	// (the old 2.5 s settle, as a "keeps" read: wait for the notice, then give a late open the rest of the old settle, then read once)
	await expect.poll(() => ev(`/2 guests named web-01/.test(document.querySelector("#panel-notice")?.textContent ?? "")`), { timeout: 10_000 }).toBe(true);
	await wait(1000); // measures: a NEGATIVE read ("selects and opens nothing"): a late open has had its chance
	const shared = { sel: await t16sel(), insp: await t16insp(), notice: await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`) };
	await con.go("#theme=atlas&tab=fleet&dock=agent&dup=web-01&vm=db-01");
	// (the old 2.5 s settle: the name-only open lands by itself, so the check polls)
	await checkPoll("Task 16: &vm=<unique name> still opens that guest", async () => ({ sel: await t16sel(), title: await inspTitle() }),
		(u) => u.sel?.name === "db-01" && typeof u.sel?.uuid === "string" && u.title === "db-01", { detail: (u) => JSON.stringify(u) });
	check("Task 16: &vm=<shared name> selects and opens nothing, and the notice line says '2 guests named web-01'",
		shared.sel === null && shared.insp === null && /2 guests named web-01/.test(shared.notice), JSON.stringify(shared));
	// A network chip opens by uuid (netmap.js): the second web-01's chip opens the second web-01.
	await con.go("#theme=atlas&tab=network&dock=agent&dup=web-01");
	const want = JSON.parse(await ev(`JSON.stringify(window.__mock.inventory.vms.filter((e) => e.vm === "web-01").map((e) => e.uuid))`));
	const chips = await ev(`[...document.querySelectorAll("#tab-network .vm-chip")].filter((b) => b.textContent.replace("⇄", "") === "web-01").length`);
	await ev(`([...document.querySelectorAll("#tab-network .vm-chip")].filter((b) => b.textContent.replace("⇄", "") === "web-01").at(-1).click(), true)`); await wait(800);
	const net = { sel: (await t16sel())?.uuid ?? null, insp: await t16insp() };
	check("Task 16: a network chip of a shared name opens a guest of that name by its uuid (never by the name)", chips >= 2 && want.includes(net.sel) && net.insp === net.sel, JSON.stringify({ chips, net, want }));
	// The inspector's name-keyed sections (the broker reads vm-stats, vm and vm-activity BY NAME and answers 409 for a shared name):
	// for a guest whose name is shared they say why and ask nothing.
	await con.go("#theme=atlas&tab=fleet&dock=inspector&dup=web-01");
	const u = await ev(`document.querySelector('#fleet-body tr.vrow[data-vm="web-01"]').dataset.uuid ?? ""`);
	await ev(`(window.__mock.calls.length = 0, ${t16row(u)}?.click(), true)`); await wait(500); await h.blur(); await key("4");
	await wait(900); // measures: a NEGATIVE check ("asks nothing by that name"): the section had 900 ms to ask, as before
	const perf = { body: await ev(`document.querySelector("#insp-body")?.textContent ?? ""`), asked: JSON.parse(await ev(`JSON.stringify(window.__mock.calls.filter((c) => /^\\/api\\/view\\/(vm-stats|vm|vm-activity)\\?name=web-01/.test(c.path)).length)`)) };
	check("Task 16: the inspector's performance section of a shared name asks nothing by that name and says '2 guests named web-01'", u && perf.asked === 0 && /2 guests named web-01/.test(perf.body), JSON.stringify({ u, perf }));
});

test("Task 16: the scene's per-guest stats are keyed by uuid", mockChecks(
	"Task 16: the scene's stats round never asks by the shared name web-01 (its candidates are other running guests, by uuid)",
	"Task 16: a new guest under an old name shows no sample until its own read (the stats cache is keyed by uuid)"), async ({ con, context, check }) => {
	test.setTimeout(120_000);
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con), { t16wake } = h;
	// A shared name is never asked for (the broker answers 409 for it; the figures could belong to either guest): the scene's
	// round robin (hooks.sceneStats, the test view of scene3d.js's candidates and cache keys) leaves both web-01 out.
	await con.go("#theme=atlas&tab=environment&dock=agent&dup=web-01");
	// (the old 4.5 s settle: the scene's round robin has its candidates once the fleet is drawn; then the round is read once)
	await expect.poll(() => ev(`(window.__mock.sceneStats?.()?.candidates?.length ?? 0) >= 1`), { timeout: 15_000 }).toBe(true);
	const st = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.() ?? null)`));
	check("Task 16: the scene's stats round never asks by the shared name web-01 (its candidates are other running guests, by uuid)",
		!!st && st.candidates.length >= 1 && !st.candidates.some((c) => c.name === "web-01") && st.candidates.every((c) => typeof c.id === "string" && c.id !== c.name), JSON.stringify(st));
	// A guest replaced by a new one of the same name shows no sample until its own read. To get db-01's own figures quickly, every
	// other guest leaves the fleet (the round robin then has db-01 alone); then the reads fail, so only a cached figure could show.
	await con.go("#theme=atlas&tab=environment&dock=agent");
	await ev(`(window.__mock.inventory.vms.map((e) => e.vm).filter((n) => n !== "db-01").forEach((n) => window.__mock.removeVm(n)), true)`);
	await t16wake(async () => (await ev(`document.querySelectorAll(".s3-lbl.vm").length`)) === 1, 8000);
	const card = async () => { await ev(`([...document.querySelectorAll(".s3-lbl.vm")].find((b) => b.querySelector(".n")?.textContent === "db-01")?.click(), true)`); await wait(400); const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""`); await key("Escape"); await wait(150); return t; };
	let before = "";
	for (let t0 = Date.now(); Date.now() - t0 < 30_000; await wait(2000)) { before = await card(); if (/cpu \(1 min\)/.test(before)) break; }
	const u1 = await ev(`window.__mock.inventory.vms.find((e) => e.vm === "db-01").uuid`);
	await ev(`window.__mock.failGet("/api/view/vm-stats", 502)`);
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`);
	await t16wake(async () => (await ev(`[...document.querySelectorAll(".s3-lbl.vm")].length`)) === 1 && !!(await ev(`(() => { const s = window.__mock.sceneStats?.(); return !s || s.rows.includes(${JSON.stringify(u2)}); })()`)), 8000);
	await wait(1500); // measures: a NEGATIVE read ("no sample until its own read"): the scene had 1.5 s to show a cached figure, as before
	const after = await card();
	await ev(`window.__mock.failGet("/api/view/vm-stats", 0)`);
	check("Task 16: a new guest under an old name shows no sample until its own read (the stats cache is keyed by uuid)",
		/cpu \(1 min\)/.test(before) && /no stats yet/.test(after) && !/cpu \(1 min\)/.test(after), JSON.stringify({ u1, u2, before: before.slice(0, 200), after: after.slice(0, 300) }));
});
