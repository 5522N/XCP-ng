// p3-pre004.spec.mjs: ui-test.mjs 4636-4865, PRE-004: the fix wave before Codex review 004 (brief fix-pre004-brief.md,
// 2026-12-17). Faults seen while capturing the review's evidence that no check caught: the composer wider than the dock at
// 1440 x 920, a 32 px transcript at 200 % (a 720 x 460 CSS viewport), the page overflowing sideways at 720 px, focus falling to
// <body> on a refresh or a removal, a removal notice that names only the name, no skip link, and a pending tool shown as running.
// The 200 % stand-in is a device-metrics override of 720 x 460 CSS px at deviceScaleFactor 2: sent through a CDP session exactly
// as the runner sent it (page.setViewportSize cannot set the scale factor); the 1x sizes use page.setViewportSize.
//
// One test per old t3section. Settles before a read whose state arrives by itself became p.until polls; kept, commented: the
// "keeps the focus" reads after a refresh (the runner's 2.5 s), and the runner's short settles between two key presses.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

/** The composer's and the agent pane's geometry, rounded to whole CSS px (the dock's states are measured by p4dockStates). */
const P4GEO = `(() => { const q = (s) => document.querySelector(s), box = (s) => { const e = q(s); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom) }; };
	const se = document.scrollingElement;
	// every element on show in the composer's bar (hint or send line, Check, Retry, draft line, Send)
	const bar = [...q("#composer .composer-bar").children].filter((c) => c.getClientRects().length && !c.classList.contains("grow")).map((c) => ({ id: c.id || c.className, ...box("#" + (c.id || "nope")) }));
	return { iw: innerWidth, ih: innerHeight, sw: se.scrollWidth, sl: se.scrollLeft, bsl: document.body.scrollLeft, top: Math.round(q("header.top").getBoundingClientRect().left),
		dock: box("#dock"), pane: box("#agent-dock"), prompt: box("#prompt"), send: box("#send"), bar, strip: box("#review-strip") ?? box(".review-strip"), tr: box("#transcript"),
		trH: q("#transcript").clientHeight, act: box("#activity"), comp: box("#composer"), state: q("#composer").dataset.send ?? null }; })()`;
/** The composer lies wholly inside the dock and the viewport, nothing on the page is wider than the viewport, and the page
 *  has not moved sideways. */
const p4fits = (g) => !!g.dock && !!g.prompt && !!g.send && g.sw <= g.iw && g.sl === 0 && g.bsl === 0 && g.top === 0
	&& g.prompt.l >= g.dock.l && g.prompt.r <= g.dock.r && g.send.l >= g.dock.l && g.send.r <= g.dock.r && g.dock.r <= g.iw
	&& g.bar.every((c) => c.l >= g.dock.l && c.r <= g.dock.r);
/** The transcript keeps at least 120 px and the strips and the composer are stacked around it, never layered over it. */
const p4stacked = (g) => !!g.tr && g.trH >= 120 && (!g.strip || g.strip.b <= g.tr.t) && !!g.act && g.tr.b <= g.act.t && g.act.b <= g.comp.t && g.comp.b <= g.pane.b
	&& g.sw <= g.iw && (g.dock.b - g.dock.t) <= g.ih;
const P4_LONG = ["Reboot db-01 once the backup has finished, then check that the replication on web-02 has caught up before anything else.",
	"If the backup is still running at 21:00, leave it and tell me in the morning instead of rebooting.",
	"Also list every guest whose running kernel is older than the installed one, with how long each has been up.",
	"Nothing else should change tonight."].join("\n\n");

/** The runner's p4dockStates: walk the dock's states on a fresh page (stored drafts cleared, conversation ops): idle, streaming (a
 *  running and a pending tool), a send of unknown fate (Check and Retry), a queued send with a long edited next draft (focus in the
 *  field), and the queued send placed (the next draft kept). `measure(name)` runs in each. Its settles became polls on each state. */
async function p4dockStates(con, h, p, hash, measure) {
	const { ev, wait } = con;
	// (the page first: storage is not readable on about:blank; then a fresh load with no stored drafts)
	await con.go(`#${hash}`, { ready: false }); await ev(`(localStorage.removeItem("vmh-drafts"), true)`); await con.go(`#${hash}`); await h.t9ops(); await con.clearComposer();
	await measure("idle");
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Reading the backups…", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }])`);
	await p.until(() => ev(`document.querySelectorAll("#act-tools .act-tool").length`), (n) => n === 2); // (the runner's 900 ms)
	await measure("streaming");
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`);
	await p.until(() => ev(`document.querySelectorAll("#act-tools .act-tool").length`), (n) => n === 0); await wait(200); // (the runner's 600 ms: the run ends)
	await ev(`window.__mock.sendMode("network")`); await h.t11type("Which guests need a reboot after patching?"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "unknown" && x.check && x.retry); // (the runner's 1000 ms)
	await measure("unknown");
	await ev(`window.__mock.sendMode("ok")`); await ev(`(document.querySelector("#send-retry")?.click(), true)`);
	await p.until(h.t11, (x) => x.send === "accepted"); await con.clearComposer(); // (the runner's 1500 ms)
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("Reboot db-01 after the backup finishes."); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "queued"); // (the runner's 800 ms)
	await h.t11type(P4_LONG);
	await p.until(h.t11, (x) => x.value === P4_LONG); await wait(200); // (the runner's 400 ms: the field has grown for the long draft)
	await measure("queued");
	await ev(`window.__mock.placeQueued("ops")`);
	await p.until(h.t11, (x) => x.send === "accepted"); await wait(300); // (the runner's 2500 ms: placed, the next draft kept)
	await measure("placed");
	await ev(`window.__mock.sendMode("ok")`); await con.clearComposer();
}

test("pre-004 R1: the composer fits the dock at 1440 x 920 in every dock state (and 1920 split)", mockChecks(
	"pre-004 R1: #prompt, Send and the bar's line lie wholly inside the dock and the viewport, nothing is wider than the viewport and the page never moves sideways (idle, streaming, unknown, queued with a long draft in focus, placed; 480 px and 360 px docks, Environment, 1920 split)",
	"pre-004 R1: the states were really reached (streaming shows the tools, unknown shows Check and Retry, queued keeps the long draft)"), async ({ con, context, page, check }) => {
	test.setTimeout(150_000);
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const res = {};
	await page.setViewportSize({ width: 1440, height: 920 });
	for (const [k, hash] of [["fleet", "theme=atlas&tab=fleet&dock=agent"], ["env", "theme=atlas&tab=environment&dock=agent"], ["narrow", "theme=atlas&tab=fleet&dock=agent&dw=360"]])
		await p4dockStates(con, h, p, hash, async (s) => { res[`${k}:${s}`] = await ev(P4GEO); });
	await page.setViewportSize({ width: 1920, height: 920 });
	await p4dockStates(con, h, p, "theme=atlas&tab=fleet&dock=agent&split=1", async (s) => { res[`split:${s}`] = await ev(P4GEO); });
	const bad = Object.entries(res).filter(([, g]) => !p4fits(g));
	check("pre-004 R1: #prompt, Send and the bar's line lie wholly inside the dock and the viewport, nothing is wider than the viewport and the page never moves sideways (idle, streaming, unknown, queued with a long draft in focus, placed; 480 px and 360 px docks, Environment, 1920 split)",
		Object.keys(res).length === 20 && bad.length === 0, JSON.stringify(bad.slice(0, 3)));
	check("pre-004 R1: the states were really reached (streaming shows the tools, unknown shows Check and Retry, queued keeps the long draft)",
		res["fleet:unknown"]?.bar.some((c) => c.id === "send-retry") && res["fleet:queued"]?.state === "queued", JSON.stringify({ unknown: res["fleet:unknown"]?.bar.map((c) => c.id), queued: res["fleet:queued"]?.state }));
});

test("pre-004 R2: the transcript stays readable at 200 % (720 x 460 CSS) in every dock state", mockChecks(
	"pre-004 R2: at 720 x 460 the transcript is at least 120 px tall, the reviews strip, the activity strip and the composer are stacked around it (never over it), and the dock fits the window",
	"pre-004 R2: at 720 x 460 the composer still fits the dock (Send on show) in every state"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const res = {};
	await p.cdp("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 2, mobile: false });
	await p4dockStates(con, h, p, "theme=atlas&tab=fleet&dock=agent", async (s) => { await ev(`(document.querySelector("#composer").scrollIntoView({ block: "end" }), true)`); await wait(200); res[s] = await ev(P4GEO); }); // (the runner's 200 ms after the scroll)
	const bad = Object.entries(res).filter(([, g]) => !p4stacked(g));
	check("pre-004 R2: at 720 x 460 the transcript is at least 120 px tall, the reviews strip, the activity strip and the composer are stacked around it (never over it), and the dock fits the window",
		Object.keys(res).length === 5 && bad.length === 0, JSON.stringify(bad.length ? bad.map(([k, g]) => ({ k, trH: g.trH, strip: g.strip, tr: g.tr, act: g.act, comp: g.comp, pane: g.pane, dockH: g.dock.b - g.dock.t })).slice(0, 3) : Object.fromEntries(Object.entries(res).map(([k, g]) => [k, g.trH]))));
	check("pre-004 R2: at 720 x 460 the composer still fits the dock (Send on show) in every state", Object.values(res).every((g) => p4fits({ ...g, top: 0 })), JSON.stringify(Object.entries(res).filter(([, g]) => !p4fits({ ...g, top: 0 })).slice(0, 2)));
});

test("pre-004 R3: no sideways page overflow at 720 CSS px", mockChecks(
	"pre-004 R3: at 720 px no page scrolls sideways: the fleet table scrolls in its own box and the header's controls stay inside the window (+N names the folded chips)"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const res = {};
	await p.cdp("Emulation.setDeviceMetricsOverride", { width: 720, height: 460, deviceScaleFactor: 2, mobile: false });
	for (const tab of ["fleet", "environment", "signals"]) {
		await con.go(`#theme=atlas&tab=${tab}&dock=agent`);
		await p.until(() => ev(`!!document.querySelector("#chip-more")?.getClientRects().length`), (v) => v === true, 3000); // (part of the runner's 3000 ms: the header folded)
		res[tab] = await ev(`(() => { const se = document.scrollingElement, hb = document.querySelector("header.top"), more = document.querySelector("#chip-more");
			const fs = document.querySelector(".fleet-scroll"); const fr = fs?.getClientRects().length ? Math.round(fs.getBoundingClientRect().right) : null;
			const out = [...hb.querySelectorAll("*")].filter((e) => e.getClientRects().length && !e.closest(".menu") && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.id || e.className).slice(0, 5);
			return { iw: innerWidth, sw: se.scrollWidth, hw: hb.scrollWidth, fleetRight: fr, out, more: more && more.getClientRects().length ? more.textContent : null }; })()`);
	}
	check("pre-004 R3: at 720 px no page scrolls sideways: the fleet table scrolls in its own box and the header's controls stay inside the window (+N names the folded chips)",
		Object.values(res).every((x) => x.sw <= x.iw && x.out.length === 0 && (x.fleetRight === null || x.fleetRight <= x.iw)) && !!res.fleet.more, JSON.stringify(res));
});

test("pre-004 R4a: a refresh that re-folds the header chips keeps the keyboard focus", mockChecks(
	"pre-004 R4a: +N keeps the focus when a refresh re-folds the chips (it still exists)",
	"pre-004 R4a: a focused chip that moves into +N hands the focus to +N, never to <body>"), async ({ con, page, check }) => {
	const { ev, wait } = con, p = p3(con, null);
	const focusId = () => ev(`document.activeElement?.id || document.activeElement?.tagName || null`);
	const r = {};
	await page.setViewportSize({ width: 1440, height: 920 });
	await con.go("#theme=atlas&tab=environment&dock=agent");
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "broker-plan:p-c004demo vm_clean_reboot web-02" } }, document.dispatchEvent(new Event("visibilitychange")), true)`);
	r.moreBefore = await p.read(1500, () => ev(`document.querySelector("#chip-more")?.textContent ?? null`), (v) => !!v); // (the runner's 1500 ms)
	await p.until(() => ev(`document.querySelector("#chip-lock")?.textContent ?? ""`), (t) => /c004demo|web-02|held|reboot/.test(t), 3000);
	await ev(`(document.querySelector("#chip-more").focus(), true)`);
	r.before = await focusId();
	// MEASURES "keeps the focus": the refresh that re-folds the chips has run before the focus is read once (the runner's 2.5 s)
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "broker-plan:p-c004demo2 host_maintenance reboot (guests down, XO last; reboot; guests up, XO first; health, addresses, Arc)" } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(2500);
	r.after = await focusId(); r.moreAfter = await ev(`document.querySelector("#chip-more")?.textContent ?? null`);
	// A focused chip that folds into +N on a narrower window: the focus goes to +N.
	await ev(`(document.querySelector("#watch-tag").focus(), true)`); r.chipBefore = await focusId();
	await page.setViewportSize({ width: 1000, height: 920 });
	r.chipFolded = await p.read(800, () => ev(`document.querySelector("#watch-tag").classList.contains("chip-off")`), (v) => v === true); // (the runner's 800 ms)
	r.chipAfter = await p.read(800, focusId, (v) => v === "chip-more"); // (the runner read it 800 ms after the resize)
	check("pre-004 R4a: +N keeps the focus when a refresh re-folds the chips (it still exists)", r.before === "chip-more" && r.after === "chip-more" && !!r.moreAfter, JSON.stringify(r));
	check("pre-004 R4a: a focused chip that moves into +N hands the focus to +N, never to <body>", r.chipBefore === "watch-tag" && r.chipFolded === true && r.chipAfter === "chip-more", JSON.stringify(r));
});

test("pre-004 R4b and R5: removal keeps the focus and the notice names the selected guest", mockChecks(
	"pre-004 R4b: the selected guest replaced while the Inspector shows: focus goes to the Inspector's 'no longer in Xen Orchestra' line (tabindex -1), never <body>",
	"pre-004 R4b: the selected guest removed while the Agent shows: focus goes to the fleet search",
	"pre-004 R4b: a removal leaves the focus in the composer when it was there",
	"pre-004 R5: the notice says the selected web-01 is gone and that another guest named web-01 is still listed",
	"pre-004 R5: the removal notice clears when the operator selects a different guest",
	"pre-004 R5: with no other guest of that name the notice keeps its words"), async ({ con, page, check }) => {
	const { ev, wait } = con, p = p3(con, null);
	const act = () => ev(`(() => { const a = document.activeElement; return { tag: a?.tagName ?? null, id: a?.id || null, cls: a?.className || null, text: (a?.textContent ?? "").slice(0, 80), tabindex: a?.getAttribute?.("tabindex") ?? null }; })()`);
	const notice = () => ev(`document.querySelector("#panel-notice")?.textContent ?? ""`);
	const wake = () => ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	const r = {};
	await page.setViewportSize({ width: 1440, height: 920 });
	// (a) The Inspector on show, the second web-01 open (focus on its title), then replaced by a new guest of the same name.
	await con.go("#theme=atlas&tab=fleet&dock=inspector&dup=web-01");
	await ev(`(() => { const rows = [...document.querySelectorAll('tr.vrow[data-vm="web-01"]')]; rows.at(-1).click(); return true; })()`);
	const u1 = await p.read(400, () => ev(`window.__mock.selection()?.uuid ?? null`), (v) => !!v); // (the runner's 400 ms)
	await p.key("Enter");
	r.aBefore = await p.read(400, act, (a) => a.id === "insp-title"); // (the runner's 400 ms)
	await ev(`window.__mock.replaceVm(${JSON.stringify(u1)})`); await wake();
	r.aAfter = await p.read(2500, act, (a) => a.tabindex === "-1" && /no longer in Xen Orchestra|removed/.test(a.text)); // (the runner's 2500 ms)
	r.aNotice = await p.until(notice, (t) => /still listed/.test(t), 3000);
	// The operator selects another guest: the stale notice goes.
	await ev(`(() => { const rows = [...document.querySelectorAll('tr.vrow[data-vm="db-01"]')]; rows[0].click(); return true; })()`);
	r.aNoticeAfterSelect = await p.read(400, notice, (t) => !/no longer in Xen Orchestra/.test(t)); // (the runner's 400 ms)
	// (b) The Agent on show: a selected row with the focus, then its guest removed → the fleet search.
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await ev(`(() => { const row = document.querySelector('tr.vrow[data-vm="cache-01"]'); row.click(); row.focus(); return true; })()`); await wait(400); // (the runner's settle: selected and focused)
	r.bBefore = await act();
	await ev(`window.__mock.removeVm("cache-01")`); await wake();
	r.bAfter = await p.read(2500, act, (a) => a.id === "fleet-q"); // (the runner's 2500 ms)
	r.bNotice = await p.until(notice, (t) => /no longer in Xen Orchestra/.test(t), 3000);
	// (c) Focus in the composer: a removal never takes it away.
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await ev(`document.querySelector('tr.vrow[data-vm="web-02"]').click(), true`);
	await p.until(() => ev(`window.__mock.selection()?.name ?? null`), (v) => v === "web-02"); // (the runner's 300 ms)
	await ev(`(document.querySelector("#prompt").focus(), true)`);
	// MEASURES "leaves the focus": the refresh that drops web-02 has run before the focus is read once (the runner's 2.5 s)
	await ev(`window.__mock.removeVm("web-02")`); await wake(); await wait(2500);
	r.cAfter = await act();
	check("pre-004 R4b: the selected guest replaced while the Inspector shows: focus goes to the Inspector's 'no longer in Xen Orchestra' line (tabindex -1), never <body>",
		r.aBefore.id === "insp-title" && r.aAfter.tabindex === "-1" && /web-01/.test(r.aAfter.text) && /no longer in Xen Orchestra|removed/.test(r.aAfter.text) && r.aAfter.tag !== "BODY", JSON.stringify({ before: r.aBefore, after: r.aAfter }));
	check("pre-004 R4b: the selected guest removed while the Agent shows: focus goes to the fleet search", r.bAfter.id === "fleet-q", JSON.stringify({ before: r.bBefore, after: r.bAfter, notice: r.bNotice }));
	check("pre-004 R4b: a removal leaves the focus in the composer when it was there", r.cAfter.id === "prompt", JSON.stringify(r.cAfter));
	check("pre-004 R5: the notice says the selected web-01 is gone and that another guest named web-01 is still listed",
		/web-01 \(the one you had selected\) is no longer in Xen Orchestra/.test(r.aNotice) && /another guest named web-01 is still listed/.test(r.aNotice), r.aNotice);
	check("pre-004 R5: the removal notice clears when the operator selects a different guest", !/no longer in Xen Orchestra/.test(r.aNoticeAfterSelect), r.aNoticeAfterSelect);
	check("pre-004 R5: with no other guest of that name the notice keeps its words", /cache-01 is no longer in Xen Orchestra/.test(r.bNotice) && !/still listed/.test(r.bNotice), r.bNotice);
});

test("pre-004 R6: a skip link is the first Tab stop", mockChecks(
	"pre-004 R6: the first Tab stop is a 'Skip to agent' link, hidden until it has the focus and then on show; the second is 'Skip to fleet search'",
	"pre-004 R6: 'Skip to agent' shows the Agent and puts the focus in it; 'Skip to fleet search' focuses the search"), async ({ con, check }) => {
	const { ev } = con, p = p3(con, null);
	const act = () => ev(`(() => { const a = document.activeElement, b = a?.getBoundingClientRect(); return { tag: a?.tagName ?? null, id: a?.id || null, text: (a?.textContent ?? "").trim().slice(0, 40), w: b ? Math.round(b.width) : 0, h: b ? Math.round(b.height) : 0, inView: b ? b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight : false }; })()`);
	await con.go("#theme=atlas&tab=environment&dock=inspector");
	const hiddenBefore = await ev(`(() => { const a = document.querySelector(".skip-link"); if (!a) return null; const b = a.getBoundingClientRect(); return b.width <= 1 && b.height <= 1; })()`);
	await ev(`(document.activeElement?.blur(), window.focus(), true)`);
	await p.key("Tab"); const first = await act();
	await p.key("Tab"); const second = await act();
	// Enter on the first: the dock shows the Agent and the focus is in it.
	await ev(`(document.querySelector(".skip-link").focus(), true)`); await p.key("Enter");
	const afterAgent = await p.read(300, async () => ({ mode: await con.dockMode(), inAgent: await ev(`!!document.activeElement?.closest("#agent-dock")`), id: await ev(`document.activeElement?.id || null`) }), (x) => x.mode === "agent" && x.inAgent); // (the runner's 300 ms)
	await ev(`(document.querySelectorAll(".skip-link")[1]?.focus(), true)`); await p.key("Enter");
	const afterSearch = await p.read(300, () => ev(`document.activeElement?.id || null`), (v) => v === "fleet-q"); // (the runner's 300 ms)
	check("pre-004 R6: the first Tab stop is a 'Skip to agent' link, hidden until it has the focus and then on show; the second is 'Skip to fleet search'",
		hiddenBefore === true && first.tag === "A" && /^skip to agent$/i.test(first.text) && first.inView && first.w > 20 && /^skip to fleet search$/i.test(second.text), JSON.stringify({ hiddenBefore, first, second }));
	check("pre-004 R6: 'Skip to agent' shows the Agent and puts the focus in it; 'Skip to fleet search' focuses the search", afterAgent.mode === "agent" && afterAgent.inAgent && afterSearch === "fleet-q", JSON.stringify({ afterAgent, afterSearch }));
});

test("pre-004 R7: a pending tool is not shown as running", mockChecks(
	"pre-004 R7: a tool with status 'pending' reads 'waiting to start', never 'running'; once it runs it reads 'running'"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const ROWS = `[...document.querySelectorAll("#act-tools .act-tool")].map((e) => e.textContent)`;
	await h.t11page();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }])`);
	const rows = await p.read(900, () => ev(ROWS), (r) => r.some((t) => t.startsWith("vm_inventory")) && r.some((t) => t.startsWith("backup_status"))); // (the runner's 900 ms)
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "running" }] }])`);
	const later = await p.read(900, () => ev(ROWS), (r) => /running/.test(r.find((t) => t.startsWith("vm_inventory")) ?? "")); // (the runner's 900 ms)
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`);
	const inv = rows.find((t) => t.startsWith("vm_inventory")) ?? "", inv2 = later.find((t) => t.startsWith("vm_inventory")) ?? "";
	check("pre-004 R7: a tool with status 'pending' reads 'waiting to start', never 'running'; once it runs it reads 'running'",
		/waiting to start/.test(inv) && !/running/.test(inv) && rows.some((t) => /^backup_status · running/.test(t)) && /running/.test(inv2), JSON.stringify({ rows, later }));
});

test("pre-004 follow-up: a vanished focused row that is not the selected guest hands the focus to its neighbour", mockChecks(
	"pre-004 follow-up: a focused, unselected row removed by a refresh hands the focus to the row now at its position (not the fleet search), and the cursor follows",
	"pre-004 follow-up: the focused last row removed hands the focus to the new last row",
	"pre-004 follow-up: the only row on show removed (the list now empty) hands the focus to the fleet search"), async ({ con, check }) => {
	// Lead's ruling (2026-12-17): a keyboard user must never land in the search box by accident. Nothing selected, the focus on
	// cache-01's row (third in the default order), its guest removed and the fleet refreshed: the focus goes to the row now at
	// that position, never to the search.
	const { ev } = con, p = p3(con, null);
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	const before = await ev(`(() => { const rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; const i = rows.findIndex((r) => r.dataset.vm === "cache-01"); rows[i].focus(); return { i, next: rows[i + 1]?.dataset.vm ?? null, sel: window.__mock.selection(), focus: document.activeElement.dataset.vm ?? null }; })()`);
	await ev(`window.__mock.removeVm("cache-01")`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	const AFTER = `(() => { const a = document.activeElement, rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; return { id: a?.id || null, vm: a?.dataset?.vm ?? null, at: rows.indexOf(a), cursor: a?.classList?.contains("is-cursor") ?? false, tabindex: a?.tabIndex ?? null }; })()`;
	const after = await p.read(2500, () => ev(AFTER), (x) => x.vm === before.next && x.cursor); // (the runner's 2500 ms)
	check("pre-004 follow-up: a focused, unselected row removed by a refresh hands the focus to the row now at its position (not the fleet search), and the cursor follows",
		before.focus === "cache-01" && before.sel === null && after.vm === before.next && after.at === before.i && after.cursor && after.tabindex === 0 && after.id !== "fleet-q", JSON.stringify({ before, after }));
	// Fix round 1 (review Minor 2): the last row removed → the new last row; the only row left removed → the search.
	const lastBefore = await ev(`(() => { const rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; const r = rows.at(-1); r.focus(); return { vm: r.dataset.vm, prev: rows.at(-2)?.dataset.vm ?? null, n: rows.length }; })()`);
	await ev(`window.__mock.removeVm(${JSON.stringify(lastBefore.vm)})`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	const lastAfter = await p.until(() => ev(`(() => { const a = document.activeElement, rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; return { vm: a?.dataset?.vm ?? null, id: a?.id || null, last: rows.at(-1)?.dataset.vm ?? null, n: rows.length }; })()`),
		(x) => x.n === lastBefore.n - 1 && x.vm === lastBefore.prev); // (the runner's 2500 ms)
	check("pre-004 follow-up: the focused last row removed hands the focus to the new last row",
		lastAfter.vm === lastBefore.prev && lastAfter.last === lastBefore.prev && lastAfter.n === lastBefore.n - 1, JSON.stringify({ lastBefore, lastAfter }));
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = "dns-01"; q.dispatchEvent(new Event("input")); return true; })()`);
	await p.until(con.rowNames, (r) => r.length === 1); // (the runner's 300 ms: the search applied)
	const oneBefore = await ev(`(() => { const rows = [...document.querySelectorAll("#fleet-body tr.vrow")]; rows[0]?.focus(); return { n: rows.length, vm: rows[0]?.dataset.vm ?? null, focus: document.activeElement?.dataset?.vm ?? null }; })()`);
	await ev(`window.__mock.removeVm("dns-01")`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	const oneAfter = await p.read(2500, () => ev(`({ id: document.activeElement?.id || null, n: document.querySelectorAll("#fleet-body tr.vrow").length })`), (x) => x.n === 0 && x.id === "fleet-q"); // (the runner's 2500 ms)
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = ""; q.dispatchEvent(new Event("input")); q.blur(); return true; })()`);
	check("pre-004 follow-up: the only row on show removed (the list now empty) hands the focus to the fleet search",
		oneBefore.n === 1 && oneBefore.focus === "dns-01" && oneAfter.n === 0 && oneAfter.id === "fleet-q", JSON.stringify({ oneBefore, oneAfter }));
});

test("pre-004 fix round 1: the focus rules apply only to guest rows (group buttons and row checkboxes keep their focus)", mockChecks(
	"pre-004 fix round 1: collapsing a group by keyboard keeps the focus on that group's rebuilt button (never <body> or the search), the last open group included, and the cursor is not moved",
	"pre-004 fix round 1: a row rebuilt by a refresh while its checkbox has the focus keeps the focus on that row's checkbox, and the cursor does not move"), async ({ con, check }) => {
	// Review Important 1: a focused group button or row checkbox in the table body is not a guest row.
	const { ev, wait } = con, p = p3(con, null);
	const cur = () => ev(`document.querySelector("#fleet-body tr.vrow.is-cursor")?.dataset.vm ?? null`);
	const act = () => ev(`(() => { const a = document.activeElement; return { tag: a?.tagName ?? null, id: a?.id || null, cls: a?.className || null, group: a?.closest?.("tr.grp")?.dataset.group ?? null, vm: a?.closest?.("tr.vrow")?.dataset.vm ?? null }; })()`);
	await con.go("#theme=atlas&tab=fleet&dock=agent&group=network");
	await ev(`(document.querySelectorAll("#fleet-body tr.vrow")[1].focus(), true)`); await p.key("ArrowDown"); await wait(150); // (the runner's 150 ms after the key)
	const cursor0 = await cur();
	const groups = await ev(`[...document.querySelectorAll("#fleet-body tr.grp")].map((r) => r.dataset.group ?? r.textContent)`);
	const steps = [];
	for (let i = 0; i < groups.length; i++) {
		await ev(`(document.querySelectorAll("#fleet-body tr.grp .grp-btn")[${i}].focus(), true)`); const before = await act();
		// "keeps the focus": read once after the runner's 200 ms (the rebuilt button must not lose it after a late repaint)
		await p.key("Enter"); await wait(200);
		steps.push({ before, after: await act(), expanded: await ev(`document.activeElement?.getAttribute?.("aria-expanded") ?? null`), cursor: await cur() });
	}
	const allCollapsed = await ev(`[...document.querySelectorAll("#fleet-body tr.grp .grp-btn")].every((b) => b.getAttribute("aria-expanded") === "false")`);
	check("pre-004 fix round 1: collapsing a group by keyboard keeps the focus on that group's rebuilt button (never <body> or the search), the last open group included, and the cursor is not moved",
		groups.length >= 2 && allCollapsed && steps.every((x) => x.before.group !== null && x.after.cls === "grp-btn" && x.after.group === x.before.group && x.expanded === "false")
		&& steps.slice(0, -1).every((x) => x.cursor === cursor0 || x.cursor === null), JSON.stringify({ groups, cursor0, steps: steps.map((x) => ({ b: x.before.group, a: x.after, c: x.cursor })) }));
	// A refresh that rebuilds a row (its guest renamed) while its checkbox has the focus: the focus stays on that row's checkbox and
	// the cursor stays where it was.
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await ev(`(document.querySelectorAll("#fleet-body tr.vrow")[0].focus(), true)`); await p.key("ArrowDown"); await wait(150);
	const c1 = await cur();
	await ev(`(document.querySelector('#fleet-body tr.vrow[data-vm="web-02"] input').focus(), true)`); const boxBefore = await act();
	await ev(`window.__mock.renameVm("web-02", "web-02b")`); await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`);
	for (let t0 = Date.now(); Date.now() - t0 < 5000 && !(await ev(`!!document.querySelector('#fleet-body tr.vrow[data-vm="web-02b"]')`)); ) await wait(100);
	await wait(300); // "keeps the focus": read once 300 ms after the rebuild, as the runner
	const boxAfter = await act(), c2 = await cur();
	check("pre-004 fix round 1: a row rebuilt by a refresh while its checkbox has the focus keeps the focus on that row's checkbox, and the cursor does not move",
		boxBefore.tag === "INPUT" && boxBefore.vm === "web-02" && boxAfter.tag === "INPUT" && boxAfter.vm === "web-02b" && c1 !== null && c2 === c1, JSON.stringify({ c1, c2, boxBefore, boxAfter }));
});
