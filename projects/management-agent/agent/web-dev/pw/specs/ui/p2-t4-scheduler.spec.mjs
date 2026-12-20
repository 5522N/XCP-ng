// p2-t4-scheduler.spec.mjs: ui-test.mjs 1892-2163, Atlas phase 1 Task 4: one poll scheduler, the header chips, runtime evidence
// and the idle budget (spec §12, 001-07). The budget is measured on REAL 60 s windows (the brief allows it when virtual time is
// flaky: Emulation.setVirtualTimePolicy cannot be switched back to real time on a page, and the scene's WebGL frame loop runs on
// requestAnimationFrame). Every call the mock answers is in window.__mock.calls ({ path, method, at }); callCounts() counts them per
// path. Those windows are MEASURED waits and stay; parallel workers hide them. One test per old t3section.
import { test, expect, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120, t4, netQuiet } from "./p2-helpers.mjs";

test("budget: Environment, band shown", mockChecks(
	"budget: idle and visible on Environment, at most 30 requests in a 60 s window",
	"motion: . during the budget window does not change the request count",
	"budget: 0 requests while hidden for 60 s, and the stream is not closed",
	"budget: becoming visible re-reads each job exactly once"), async ({ con, context, check }) => {
	test.setTimeout(330_000); // three real 60 s windows and their settles
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con);
	const { t4counts, t4sum, t4show, t4load, t4window, t4over } = t4(con, check);
	await t4load("theme=atlas&tab=environment&dock=agent&running=0");
	const a = await t4window();
	check("budget: idle and visible on Environment, at most 30 requests in a 60 s window", t4sum(a) <= 30 && t4sum(a) >= 15 && t4over(a).length === 0, `${t4sum(a)} a minute: ${t4show(a)}${t4over(a).length ? ` · over: ${t4over(a).join(", ")}` : ""}`);
	// The motion switch (.) twice in a second window: pausing motion never pauses polling, and switching it reads nothing. Each
	// press is watched for 1.5 s: every call in that time must belong to a scheduler job that ran in it (pollRuns), never to the
	// press. (Comparing two windows' totals cannot show it: the 120 s jobs fall in every other window.)
	const T4_JOB_PATHS = { approvals: ["/api/approvals"], delegations: ["/api/delegations"], conversations: ["/api/conversations/list"], fleet: ["/api/view/vms", "/api/view/inventory", "/api/view/networks"],
		availability: ["/api/view/availability"], status: ["/api/status"], lock: ["/api/view/lock"], health: ["/api/view/health"], watch: ["/api/watch"], host: ["/api/view/host", "/api/view/srs"], scene: ["/api/view/backups", "/api/view/patch-status", "/api/view/vm-stats", "/api/view/hardware"] };
	const unowned = [];
	const press = async () => {
		const r0 = JSON.parse(await ev(`JSON.stringify(window.__mock.pollRuns())`)), n0 = await ev(`window.__mock.calls.length`);
		await key("."); await wait(1500); // measures: the 1.5 s after a press
		const r1 = JSON.parse(await ev(`JSON.stringify(window.__mock.pollRuns())`)), paths = JSON.parse(await ev(`JSON.stringify(window.__mock.calls.slice(${n0}).map((c) => c.path.split("?")[0]))`));
		const ran = Object.keys(r1).filter((k) => (r1[k] ?? 0) > (r0[k] ?? 0));
		const ok = new Set(ran.flatMap((k) => T4_JOB_PATHS[k] ?? []));
		unowned.push(...paths.filter((p) => !ok.has(p)));
	};
	const b = await t4window(60_000, async () => { await wait(15_000); await h.blur(); await press(); await wait(15_000); await press(); });
	check("motion: . during the budget window does not change the request count", t4sum(b) <= 30 && unowned.length === 0 && t4over(b).length === 0 && (await ev(`document.documentElement.dataset.motion ?? "on"`)) !== "off",
		`${t4sum(b)} with . pressed twice (${t4sum(a)} in the window before); calls after a press not from a job: ${unowned.join(", ") || "none"} · ${t4show(b)}`);
	// Hidden for 60 s: nothing is asked, and the conversation stream stays open (an EventSource is not closed by a hidden tab).
	await ev(`window.__mock.setHidden(true)`); await wait(3000); // measures: the hide settles before the window
	const hd = await t4window();
	const streams = JSON.parse(await ev(`JSON.stringify(window.__mock.streamStates())`));
	check("budget: 0 requests while hidden for 60 s, and the stream is not closed", t4sum(hd) === 0 && streams.length >= 1 && streams.every((s) => s.readyState === 1), `${t4sum(hd)} calls: ${t4show(hd)} · streams ${JSON.stringify(streams)}`);
	// Visible again: every job re-reads once, at once (each path exactly once within 6 s).
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.setHidden(false)`); await wait(6000); // measures: "exactly once within 6 s" (a count over a window)
	const v = await t4counts();
	// (Availability is the exception, ruling T4-c: at most once in 5 minutes, so it is read on wake only when its last read is that old.)
	const want = ["/api/approvals", "/api/delegations", "/api/status", "/api/view/lock", "/api/view/health", "/api/watch", "/api/view/host", "/api/view/srs", "/api/conversations/list", "/api/view/vms", "/api/view/inventory", "/api/view/networks", "/api/view/backups", "/api/view/patch-status", "/api/view/vm-stats", "/api/view/hardware"];
	const off = want.filter((p) => v[p] !== 1).map((p) => `${p} ${v[p] ?? 0}`).concat(Object.keys(v).filter((p) => !want.includes(p) && !(p === "/api/view/availability" && v[p] <= 1)).map((p) => `${p} (extra) ${v[p]}`));
	check("budget: becoming visible re-reads each job exactly once", off.length === 0, off.length ? off.join(", ") : `${t4sum(v)} calls, one per path`);
});

test("budget: hidden with running host plans and a new conversation", mockChecks(
	"budget: with the fixture's running host plans and a new conversation waiting, 0 requests while hidden for 60 s; the job lines and the wait resume when visible"), async ({ con, check }) => {
	test.setTimeout(150_000);
	const { ev, wait } = con, { t4counts, t4sum, t4show, t4load, t4window } = t4(con, check);
	// Ruling T4-b: a running host plan's job lines are outside the idle budget, but go through the scheduler: none while hidden,
	// read again on becoming visible. Review I2: the wait for a new conversation is a scheduler job too (none while hidden).
	await t4load("theme=atlas&tab=environment&dock=agent");
	const running = await ev(`document.querySelectorAll("#approvals .plan.running").length`);
	await ev(`(document.querySelector("#conv-switch").click(), document.querySelector("#new-conv-name").value = "t4-new-conv", document.querySelector("#new-conv").requestSubmit(), true)`);
	await wait(2500); // measures: the new conversation's wait has polled at least once (the last 8 calls are read below)
	const waiting = await ev(`window.__mock.calls.slice(-8).some((c) => c.path === "/api/conversations")`);
	await ev(`window.__mock.setHidden(true)`); await wait(3000);
	const hd = await t4window();
	await ev(`(window.__mock.calls.length = 0, true)`);
	await ev(`window.__mock.setHidden(false)`); await wait(6000); // measures: what is re-read within 6 s of becoming visible
	const v = await t4counts();
	check("budget: with the fixture's running host plans and a new conversation waiting, 0 requests while hidden for 60 s; the job lines and the wait resume when visible",
		running === 2 && waiting && t4sum(hd) === 0 && (v["/api/plans/p-hm9run0001/job"] ?? 0) >= 1 && (v["/api/plans/p-hm9run0002/job"] ?? 0) >= 1 && (v["/api/conversations"] ?? 0) >= 1,
		`running cards ${running} · waiting ${waiting} · hidden ${t4sum(hd)}: ${t4show(hd)} · visible: ${t4show(v)}`);
});

test("budget: Environment, band full", mockChecks("budget: idle and visible on Environment with the band full, at most 30 requests in a 60 s window"), async ({ con, context, check }) => {
	test.setTimeout(150_000);
	const h = uiHelpers(con, { context }), { t4sum, t4show, t4load, t4window, t4over } = t4(con, check);
	await t4load("theme=atlas&tab=environment&dock=agent&running=0&band=full");
	const f = await t4window();
	check("budget: idle and visible on Environment with the band full, at most 30 requests in a 60 s window", (await h.bandNow()) === "full" && t4sum(f) <= 30 && t4sum(f) >= 15 && t4over(f).length === 0, `${t4sum(f)} a minute: ${t4show(f)}${t4over(f).length ? ` · over: ${t4over(f).join(", ")}` : ""}`);
});

test("budget: 60 guests", mockChecks("budget: with #vms=60 still at most 30 (and at least 15: the page polls)"), async ({ con, check }) => {
	test.setTimeout(150_000);
	const { t4sum, t4show, t4load, t4window, t4over } = t4(con, check);
	await t4load("theme=atlas&tab=environment&dock=agent&running=0&vms=60");
	const s = await t4window();
	// (final review 2, T9: a lower bound too, as the other two budget checks have: a page that stopped polling reads 0 a minute)
	check("budget: with #vms=60 still at most 30 (and at least 15: the page polls)", (await con.rowNames()).length === 60 && t4sum(s) <= 30 && t4sum(s) >= 15 && t4over(s).length === 0, `${(await con.rowNames()).length} rows · ${t4sum(s)} a minute: ${t4show(s)}`);
});

test("chips", mockChecks(
	"chips: lock, delegated window (visible with the dock hidden), health, model and Watch count show their fixture values",
	"chips: stream reads live, then 'reconnecting' (since HH:MM in its title) after a drop, then live",
	"chips: agent reads unknown until a live event arrives, then idle"), async ({ con, check }) => {
	const { ev, wait } = con, key = key120(con);
	await con.go("#theme=atlas&tab=environment&dock=agent");
	const txt = (id) => ev(`document.querySelector("#${id}")?.textContent ?? null`);
	const shownEl = (id) => ev(`(() => { const e = document.querySelector("#${id}"); return !!e && e.getClientRects().length > 0 && !e.classList.contains("chip-off"); })()`);
	// (the old 4.5 s settle: wait until every chip's first read has landed, i.e. none still shows its "…" placeholder or is empty and
	// the stream is live; the values themselves are asserted by the check below, read once)
	await expect.poll(async () => {
		const t = [await txt("chip-lock"), await txt("chip-window"), await txt("chip-health"), await txt("chip-model"), await txt("watch-tag")];
		return t.every((x) => !!x && !/…$/.test(x)) && (await txt("chip-stream")) === "stream · live";
	}, { timeout: 15_000 }).toBe(true);
	const got = { lock: await txt("chip-lock"), window: await txt("chip-window"), health: await txt("chip-health"), model: await txt("chip-model"), watch: await txt("watch-tag") };
	await key("z"); await wait(300);
	const focusWin = { focus: await ev(`document.body.classList.contains("focus-workspace")`), shown: await shownEl("chip-window") };
	await key("z"); await wait(300);
	check("chips: lock, delegated window (visible with the dock hidden), health, model and Watch count show their fixture values",
		got.lock === "lock · free" && got.window === "window · 1" /* final review A5: the count in full */ && got.health === "health · 5/5" && got.model === "model · local-llm" && got.watch === "watch · 1" && focusWin.focus === true && focusWin.shown === true,
		JSON.stringify({ ...got, focusWin }));
	// The stream chip: live; a transient drop says since when it reconnects; live again once the stream reopens.
	const conv = await ev(`document.querySelector("#conv-title")?.textContent ?? "ops"`);
	const s0 = await txt("chip-stream");
	await ev(`window.__mock.dropStream(${JSON.stringify(conv)}, "transient", 2500)`); await wait(200);
	const s1 = await txt("chip-stream"), s1t = await ev(`document.querySelector("#chip-stream").title`);
	await wait(3500); // measures: the 2.5 s drop has ended and the stream reopened
	const s2 = await txt("chip-stream");
	// (final review A6: the chip's word is short, "since HH:MM" is in its title and the evidence panel)
	check("chips: stream reads live, then 'reconnecting' (since HH:MM in its title) after a drop, then live", s0 === "stream · live" && ["stream · reconnecting", "stream · ↻"].includes(s1) /* (↻: the shortened word, FR-A3) */ && /^reconnecting since \d\d:\d\d · /.test(s1t ?? "") && s2 === "stream · live", JSON.stringify([s0, s1, s1t, s2]));
	// The agent chip: unknown while no live event has arrived on the current stream (a closed stream forgets it), then idle.
	const a0 = await txt("chip-agent");
	await ev(`window.__mock.dropStream(${JSON.stringify(conv)}, "closed")`); await wait(200);
	const a1 = await txt("chip-agent"), r1 = await txt("run-state");
	await wait(4500); // measures: the closed stream's back-off and reconnect
	const a2 = await txt("chip-agent");
	// (Atlas Task 10: a stream that errored says why the state is unknown: the dock's #run-state in full; the header's agent chip
	// says "unknown" beside the stream chip, which names the reconnect (final review A6: room).)
	check("chips: agent reads unknown until a live event arrives, then idle", a0 === "agent · idle" && a1 === "agent · unknown" && r1 === "unknown (stream reconnecting)" && a2 === "agent · idle", JSON.stringify([a0, a1, r1, a2]));
});

test("chips: header room at 1440 px (ruling T3-a)", mockChecks(
	"chips: at 2560 px every chip fits (no +N), with the long lock holder, a Watch count and the mock-up tag",
	"chips: at 1440 px the chips on show fit without overlap or clipping, and any that cannot are summarised by +N",
	"chips: at 1440 px at most 2 chips are under +N (model first; never the agent chip: Task 22), and approvals, window, lock and Watch stay on show (ruling FR-A3)",
	"chips: at 1440 px with the ⌘K button enabled, at most 2 chips are under +N and approvals, window and lock stay on show, with 1 review pending and with 0 (ruling T4-a)",
	"chips: the shortened lock holder's whole text is in the +N list and the evidence panel (ruling T4-a)",
	"chips: at 1180 px the overflow is summarised (+N lists the chips that do not fit, the model first; the stream chip stays)",
	"chips: +N is a disclosure that shows the summarised chips, and Esc closes it"), async ({ con, page, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = con, key = key120(con);
	// The longest realistic lock holder (a broker plan's holder text), a non-zero Watch count and the mock-up's own tag: every chip
	// on show fits the header without overlap or clipping, and chips that cannot fit are SUMMARISED (+N, which lists them), never
	// silently hidden. Checked at 2560 px (all fit: no +N), at 1440 px (either: the test window) and at 1180 px (summarised).
	const LONG = "broker-plan:p-t4lockholder000a1x host_maintenance reboot (guests down, XO last, Arc checked)";
	const room = () => ev(`(() => {
		const t = document.querySelector("#status-tags"), r = t.getBoundingClientRect();
		const all = [document.querySelector("#chip-agent"), ...t.querySelectorAll(".chip")].filter(Boolean);
		const on = all.filter((c) => c.getClientRects().length && !c.classList.contains("chip-off"));
		const boxes = on.map((c) => c.getBoundingClientRect());
		// (the agent chip sits in the runtime pair, left of the row: only the row's own chips are held to the row's edges)
		const clipped = on.filter((c, i) => (c.id !== "chip-agent" && (boxes[i].left < r.left - 0.5 || boxes[i].right > r.right + 0.5)) || c.scrollWidth > c.clientWidth + 1).map((c) => c.id || c.textContent);
		const overlap = boxes.some((b, i) => boxes.some((o, j) => j > i && b.left < o.right - 0.5 && o.left < b.right - 0.5));
		const off = all.filter((c) => c.classList.contains("chip-off")).map((c) => c.textContent);
		const offIds = all.filter((c) => c.classList.contains("chip-off")).map((c) => c.id || "extra");
		const safe = ["reviews-btn", "chip-window", "chip-lock"] /* ruling T5-a: #reviews-btn replaced #approval-tag */.filter((id) => { const c = document.querySelector("#" + id); return !c || c.classList.contains("chip-off") || !c.getClientRects().length; });
		const detail = document.querySelector("#chip-overflow .ov-detail")?.textContent ?? null;
		const more = document.querySelector("#chip-more"), moreOn = !!more && more.getClientRects().length > 0;
		const listed = [...document.querySelectorAll("#chip-overflow .ov-item")].map((e) => e.textContent);
		const hb = document.querySelector("header.top").getBoundingClientRect();
		const listedFor = [...document.querySelectorAll("#chip-overflow .ov-item")].map((e) => e.dataset.for || "extra");
		return { w: innerWidth, on: on.length, clipped, overlap, off, offIds, safeHidden: safe, detail, more: moreOn ? more.textContent : null, listed, listedFor, headerFits: document.querySelector("header.top").scrollWidth <= hb.width + 1, sw: t.scrollWidth, cw: t.clientWidth };
	})()`);
	// (+N names how many are folded and, final review A4, the most severe state among them: "+2" or "+2 · ▲ 1 warning"; its list
	// holds the folded chips by id, each with its whole words.)
	const ok = (x) => x.clipped.length === 0 && !x.overlap && x.headerFits && x.sw <= x.cw + 1
		&& (x.off.length === 0 ? x.more === null : (x.more === `+${x.off.length}` || (x.more ?? "").startsWith(`+${x.off.length} · `)) && x.listedFor.join("|") === x.offIds.join("|"));
	// Ruling FR-A3 (supersedes T4-a's order): at 1440 px at most 2 chips fold, only from the model, health and the mock-up's tag, in
	// that order of preference; never reviews, window, lock or the Watch problems; and since Task 22 (Codex 004-05) never the agent
	// chip, idle included.
	const fr3 = (x) => x.off.length <= 2 && x.safeHidden.length === 0 && !x.offIds.includes("watch-tag")
		&& x.offIds.every((id) => ["chip-model", "chip-health", "extra"].includes(id))
		&& (x.offIds.length === 0 || x.offIds.includes("chip-model"));
	// `zero` (Atlas Task 6): nothing pending, so #reviews-btn reads "reviews · 0" (it is always on show) beside the now-enabled ⌘K button.
	const at = async (w, zero = false) => {
		await page.setViewportSize({ width: w, height: 900 });
		await con.go("#theme=atlas&tab=environment&dock=agent");
		await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
		if (zero) await ev(`(window.__mock.misc.approvals.pending = [], true)`);
		await ev(`(window.__mock.misc.lock = { held: true, info: { holder: ${JSON.stringify(LONG)} } }, document.dispatchEvent(new Event("visibilitychange")), true)`);
		await wait(1500); // (kept: the wake re-reads every job, then the header relays out; the whole layout is read once below)
		const lockT = await ev(`document.querySelector("#chip-lock")?.title ?? ""`);
		await ev(`document.querySelector("#runtime-btn").click(), true`); await wait(200);
		const evLock = await ev(`document.querySelector('#evidence [data-ev="lock"]')?.textContent ?? null`);
		await ev(`document.querySelector("#runtime-btn").click(), true`); await wait(100);
		return { ...(await room()), evLock, lockTitle: lockT === `lock held by ${LONG}`, watch: await ev(`document.querySelector("#watch-tag")?.textContent ?? null`), mock: await ev(`!!document.querySelector("#mock-tag")`),
			reviews: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`),
			// the ⌘K button (Task 6): on show, enabled, wholly inside the header
			palette: await ev(`(() => { const b = document.querySelector("#palette-btn"), r = b?.getBoundingClientRect(), hb = document.querySelector("header.top").getBoundingClientRect(); return !!b && !b.disabled && b.getClientRects().length > 0 && r.left >= hb.left - 0.5 && r.right <= hb.right + 0.5; })()`) };
	};
	const wide = await at(2560), mid = await at(1440), zero = await at(1440, true), narrow = await at(1180); // (zero: Atlas Task 6)
	check("chips: at 2560 px every chip fits (no +N), with the long lock holder, a Watch count and the mock-up tag", ok(wide) && wide.off.length === 0 && wide.more === null && wide.lockTitle && wide.watch === "watch · 1" && wide.mock, JSON.stringify(wide));
	check("chips: at 1440 px the chips on show fit without overlap or clipping, and any that cannot are summarised by +N", ok(mid) && mid.lockTitle && mid.mock, JSON.stringify(mid));
	// Ruling FR-A3 (was T4-a): at 1440 px in this setup at most 2 chips go under +N (the model first, then the idle agent chip), never
	// approvals, the window or the lock; the lock shows a shortened holder and its whole text is in the +N list and the evidence panel.
	check("chips: at 1440 px at most 2 chips are under +N (model first; never the agent chip: Task 22), and approvals, window, lock and Watch stay on show (ruling FR-A3)",
		fr3(mid), JSON.stringify({ off: mid.offIds, safeHidden: mid.safeHidden, more: mid.more }));
	// Atlas Task 6 (the lead's ruling T4-a, carried): the enabled ⌘K button pushes no safety chip under +N, with 1 review pending and
	// with 0 (#reviews-btn is always on show, reading "reviews · 0").
	const t4a = (x) => ok(x) && fr3(x) && x.palette === true;
	check("chips: at 1440 px with the ⌘K button enabled, at most 2 chips are under +N and approvals, window and lock stay on show, with 1 review pending and with 0 (ruling T4-a)",
		t4a(mid) && mid.reviews === "reviews · 1" && t4a(zero) && zero.reviews === "reviews · 0", JSON.stringify({ mid: { off: mid.off, safe: mid.safeHidden, reviews: mid.reviews, palette: mid.palette }, zero: { off: zero.off, safe: zero.safeHidden, reviews: zero.reviews, palette: zero.palette, fits: zero.headerFits } }));
	check("chips: the shortened lock holder's whole text is in the +N list and the evidence panel (ruling T4-a)",
		mid.detail === `lock held by ${LONG}` && mid.evLock?.includes(LONG) === true, JSON.stringify({ detail: mid.detail, evLock: mid.evLock }));
	check("chips: at 1180 px the overflow is summarised (+N lists the chips that do not fit, the model first; the stream chip stays)", ok(narrow) && narrow.off.length > 0
		&& narrow.offIds.includes("chip-model") && (await ev(`!document.querySelector("#chip-stream").classList.contains("chip-off")`)) === true, JSON.stringify(narrow));
	// +N opens the rest (a disclosure), Esc closes it.
	await ev(`document.querySelector("#chip-more")?.click(), true`); await wait(150);
	const opened = { exp: await ev(`document.querySelector("#chip-more")?.getAttribute("aria-expanded") ?? null`), shown: await ev(`!document.querySelector("#chip-overflow")?.hidden`) };
	await key("Escape"); await wait(150);
	check("chips: +N is a disclosure that shows the summarised chips, and Esc closes it", opened.exp === "true" && opened.shown === true && (await ev(`document.querySelector("#chip-overflow").hidden`)) === true, JSON.stringify(opened));
});

test("scene: stale vm-stats", mockChecks("scene: with vm-stats failing for 4 minutes (simFailing), a block's label reads '4 min old', its flow stops and the caption says 'flow data stale'"), async ({ con, check }) => {
	const { ev, wait } = con;
	// vm-stats failing for 4 minutes (simFailing through failView, then the page's clock moved on by 4 min: ages jump without a
	// real wait): the block whose figures are now 4 minutes old says so on its label, its traffic flow stops, and the caption
	// says the flow data is stale.
	await con.go("#theme=dark&tab=environment&dock=agent");
	for (let t0 = Date.now(); Date.now() - t0 < 15_000 && Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? 0`)) === 0; ) await wait(500);
	const before = { flows: Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? -1`)), cap: await ev(`document.querySelector("#s3-caption")?.textContent ?? ""`) };
	await ev(`window.__mock.failView("vm-stats", true)`); await wait(1500); // measures: a failed read happens before the clock moves
	await ev(`window.__mock.shiftClock(4 * 60_000 + 5000)`); await wait(2500); // (the scene's 1 s redraw has run on the moved clock)
	const after = { flows: Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? -1`)), cap: await ev(`document.querySelector("#s3-caption")?.textContent ?? ""`),
		ages: await ev(`[...document.querySelectorAll(".s3-lbl.vm .age")].map((e) => e.textContent).filter(Boolean).join("|")`) };
	await ev(`window.__mock.failView("vm-stats", false)`);
	check("scene: with vm-stats failing for 4 minutes (simFailing), a block's label reads '4 min old', its flow stops and the caption says 'flow data stale'",
		before.flows > 0 && !/flow data stale/.test(before.cap) && after.ages.split("|").includes("4 min old") && after.flows === 0 && /flow data stale/.test(after.cap), JSON.stringify({ before, after }));
});

test("final review A2: scene ages past 3 minutes whatever the round, and missing readings (ruling T-fresh)", mockChecks(
	"final review A2: the caption states the vm-stats round",
	"final review A2: with reads working, a sample older than 3 minutes says its age on its label and card, and its flow still moves within twice the round",
	"final review A2: a reading the answer did not carry is 'no sample' on the card, never 0.00"), async ({ con, check }) => {
	const { ev, wait } = con, key = key120(con);
	// With vm-stats reads WORKING, one guest per 10 s tick makes a 29-guest round several minutes long. A sample older than 3
	// minutes must say its age in words on its label and its card, whatever the round (the flow keeps moving within twice the
	// round, disclosed); the caption states the round. A reading the answer does not carry is "no sample", never 0.
	await con.go("#theme=dark&tab=environment&dock=agent");
	for (let t0 = Date.now(); Date.now() - t0 < 15_000 && Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? 0`)) === 0; ) await wait(500);
	const cap = await ev(`document.querySelector("#s3-caption")?.textContent ?? ""`);
	// A sampled guest: the first label whose card carries a cpu row.
	const cardOf = (name) => ev(`(() => { const b = [...document.querySelectorAll(".s3-lbl.vm")].find((x) => x.querySelector(".n")?.textContent === ${JSON.stringify(name)}); b?.click(); const t = document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""; return t; })()`);
	const sampled = await ev(`(() => { for (const b of document.querySelectorAll(".s3-lbl.vm")) { b.click(); const t = document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""; if (t.includes("cpu (1 min)")) return b.querySelector(".n")?.textContent ?? null; } return null; })()`);
	await key("Escape"); await wait(200);
	await ev(`window.__mock.shiftClock(200_000)`); await wait(2500); // (the scene's redraw on the moved clock)
	const aged = { ages: await ev(`[...document.querySelectorAll(".s3-lbl.vm .age")].map((e) => e.textContent).filter(Boolean)`), flows: Number(await ev(`document.querySelector("#s3-stage")?.dataset.netFlows ?? -1`)), card: sampled ? await cardOf(sampled) : "" };
	await key("Escape"); await wait(200);
	check("final review A2: the caption states the vm-stats round", /vm-stats: one guest every 10 s, \d+ s a round/.test(cap), cap);
	check("final review A2: with reads working, a sample older than 3 minutes says its age on its label and card, and its flow still moves within twice the round",
		sampled !== null && aged.ages.includes("3 min old") && aged.flows > 0 && /cpu \(1 min\).*sample 3 min old/.test(aged.card), JSON.stringify({ sampled, ...aged, card: aged.card.slice(0, 400) }));
	// Missing net readings: the next samples carry none.
	await ev(`(window.__mock.statsVariant.v = "nonet", true)`); await wait(12_500); // measures: at least one 10 s vm-stats tick with the variant
	const nonet = await ev(`(() => { for (const b of document.querySelectorAll(".s3-lbl.vm")) { b.click(); const t = document.querySelector("#s3-card:not([hidden])")?.textContent ?? ""; if (/net ↑no sample/.test(t)) return t; } return null; })()`);
	await key("Escape"); await ev(`(window.__mock.statsVariant.v = "ok", true)`);
	check("final review A2: a reading the answer did not carry is 'no sample' on the card, never 0.00", typeof nonet === "string" && /net ↑no sample ↓no sample MiB\/s/.test(nonet) && !/↑0\.00 ↓0\.00/.test(nonet), String(nonet).slice(0, 300));
});

test("evidence", mockChecks(
	"evidence: the panel lists stream state with last event time, agent state from live, busy from /api/status with its read time, the model, and recent executed plans with 'verification pending' until the inventory is newer than the execution",
	"evidence: once the inventory is newer than the plan's end, the plan reads 'inventory read after it'",
	"evidence: Esc closes the panel and focus returns to its button"), async ({ con, check, checkPoll }) => {
	const { ev, wait } = con, key = key120(con);
	// The runtime evidence: a disclosure under the stream and agent chips. Plans: one just executed (no inventory after it yet),
	// one with no end time at all, and the fixture's older ones (the inventory was collected after them).
	await con.go("#theme=atlas&tab=environment&dock=agent");
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	const nowIso = await ev(`new Date().toISOString()`);
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t4justdone01", verb: "vm_clean_reboot", status: "done", summary: "T4 reboot web-03", created: ${JSON.stringify(nowIso)}, decision: { at: ${JSON.stringify(nowIso)} }, final_at: ${JSON.stringify(nowIso)} },
		{ id: "p-t4notime0001", verb: "snapshot_create", status: "done", summary: "T4 snapshot with no time", created: null }), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2000);
	await ev(`document.querySelector("#runtime-btn")?.click(), true`); await wait(300);
	// (the approvals job may have been mid-read when the event came: wait for its next read, at most 12 s)
	for (let t0 = Date.now(); Date.now() - t0 < 12_000 && !(await ev(`/T4 snapshot with no time/.test(document.querySelector("#evidence")?.textContent ?? "")`)); ) await wait(500);
	const ev1 = await ev(`(() => { const e = document.querySelector("#evidence"); if (!e || e.hidden) return null; const row = (k) => e.querySelector('[data-ev="' + k + '"]')?.textContent ?? null;
		const plan = (s) => [...e.querySelectorAll(".ev-plan")].find((p) => p.textContent.includes(s))?.textContent ?? null;
		return { exp: document.querySelector("#runtime-btn").getAttribute("aria-expanded"), stream: row("stream"), agent: row("agent"), busy: row("busy"), model: row("model"), just: plan("T4 reboot web-03"), notime: plan("T4 snapshot with no time"), old: plan("Patch web-02") }; })()`);
	check("evidence: the panel lists stream state with last event time, agent state from live, busy from /api/status with its read time, the model, and recent executed plans with 'verification pending' until the inventory is newer than the execution",
		!!ev1 && ev1.exp === "true" && /live/.test(ev1.stream ?? "") && /last event \d\d:\d\d:\d\d/.test(ev1.stream ?? "") && /idle/.test(ev1.agent ?? "") && /no \(\/api\/status, read \d\d:\d\d:\d\d\)/.test(ev1.busy ?? "")
		&& /local-llm:27b/.test(ev1.model ?? "") && /verification pending/.test(ev1.just ?? "") && /verification time unknown/.test(ev1.notime ?? "") && /inventory read after it/.test(ev1.old ?? ""), JSON.stringify(ev1));
	// The inventory is collected after the plan: the next fleet read moves it from pending to read.
	await ev(`(window.__mock.inventory.generated_at = new Date(Date.now() + 1000).toISOString(), document.dispatchEvent(new Event("visibilitychange")), true)`);
	// (the old 2.5 s settle: the fleet read's answer arrives by itself, so the check polls)
	await checkPoll("evidence: once the inventory is newer than the plan's end, the plan reads 'inventory read after it'",
		() => ev(`[...document.querySelectorAll("#evidence .ev-plan")].find((p) => p.textContent.includes("T4 reboot web-03"))?.textContent ?? null`), (j) => /inventory read after it/.test(j ?? ""), { detail: (j) => j ?? "no row" });
	await key("Escape"); await wait(150);
	check("evidence: Esc closes the panel and focus returns to its button", (await ev(`document.querySelector("#evidence").hidden`)) === true && (await ev(`document.activeElement?.id ?? null`)) === "runtime-btn");
});
