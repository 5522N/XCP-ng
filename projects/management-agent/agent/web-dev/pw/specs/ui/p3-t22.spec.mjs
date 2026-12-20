// p3-t22.spec.mjs: ui-test.mjs 5025-5335, Task 22: the dock (Codex 004-05, 004-06, 004-07, hypotheses 4-5; Task 19 and Task 21
// review carries) and its fix round 1 (ruling T22-K). The agent chip never folds; on a short window the one-line activity strip
// discloses its detail by keyboard; the send line leads with the latest outcome in the review's wording; the field clears at Send and
// the submitted text is kept apart, read-only; the review strip's "→ open" keeps the keyboard focus across its rebuilds.
//
// One test per old t3section. The 720 x 460 window (deviceScaleFactor 1) is page.setViewportSize. Settles before a read whose
// state arrives by itself became p.until polls; kept, commented: the "keeps the focus" reads after a strip rebuild (200 ms) or a
// layout change (400 ms), the "sends nothing" waits, and the 1.2 s after a load whose state under test is the window BEFORE the
// first reads answer (apprdelay, delegfail: no ready wait there).
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

/** The agent chip as the header shows it: its text, whether it is folded, and whether it lies wholly inside the header and the
 *  window, unclipped. */
const T22_AGENT = `(() => { const c = document.querySelector("#chip-agent"), r = c.getBoundingClientRect(), hb = document.querySelector("header.top").getBoundingClientRect();
	return { text: c.textContent, title: c.title, off: c.classList.contains("chip-off"), shown: c.getClientRects().length > 0 && r.width > 0,
		inside: r.left >= hb.left - 0.5 && r.right <= hb.right + 0.5 && r.top >= hb.top - 0.5 && r.bottom <= hb.bottom + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5,
		clipped: c.scrollWidth > c.clientWidth + 1, overflowList: [...document.querySelectorAll("#chip-overflow .ov-item")].map((e) => e.dataset.for), dock: document.body.dataset.dock }; })()`;
/** The send line: its text, whether its first `n` characters are drawn inside its box (not under the ellipsis), and what has the focus.
 *  (12: the outcome's opening words, "Not found: i", "Check failed", "Still queued". At the default 480 px dock the bar leaves the
 *  line about 160 px beside Check, Retry and Send, some 20 characters; the whole text is its title and Check's description.) */
const T22_LEAD = (n = 12) => `(() => { const l = document.querySelector("#send-line"); if (!l || l.hidden || !l.firstChild) return { text: null };
	const k = Math.min(${n}, l.firstChild.length), rg = document.createRange(); rg.setStart(l.firstChild, 0); rg.setEnd(l.firstChild, k);
	const a = rg.getBoundingClientRect(), b = l.getBoundingClientRect();
	return { text: l.textContent, title: l.title, leadShown: a.width > 0 && a.right <= b.right + 0.5 && a.left >= b.left - 0.5, lead: [Math.round(a.left), Math.round(a.right)], box: [Math.round(b.left), Math.round(b.right)], focus: document.activeElement?.id ?? null,
		describes: document.querySelector("#send-check").getAttribute("aria-describedby") }; })()`;
const STATES = [
	["idle", [{ at: 0, busy: false }], /^(agent · idle|idle)$/],
	["working", [{ at: 0, busy: true, partial: "Working" }], /^(agent · working|working)$/],
	["waiting", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }], /^(agent · waiting for approval|agent · approval|waiting)$/],
	["retrying", [{ at: 0, busy: true, retry: "the model did not answer" }], /^(agent · retrying|retrying)$/],
	["failing", [{ at: 0, busy: false, failure: "max_turns: the run reached its limit of turns" }], /^(agent · stopped.*|failing)$/],
];
const stateName = (name) => `Task 22: at 720 x 460 with the Inspector selected the agent state '${name}' is on the header (never folded, inside the header, unclipped)`;

test("Task 22: the agent chip never folds into +N; at 720 x 460 with the Inspector selected every state is on the header", mockChecks(
	...STATES.map(([name]) => stateName(name)),
	"Task 22: at 720 x 460 with the Inspector selected an unknown agent (stream reconnecting) is on the header"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t22log("runtime chip");
	await page.setViewportSize({ width: 720, height: 460 });
	await con.go("#theme=atlas&tab=environment&dock=inspector");
	const LONG = "broker-plan:p-t4lockholder000a1x host_maintenance reboot (guests down, XO last, Arc checked)";
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: ${JSON.stringify(LONG)} } }, document.dispatchEvent(new Event("visibilitychange")), true)`);
	await p.until(() => ev(`document.querySelector("#chip-lock")?.title ?? document.querySelector("#chip-lock")?.textContent ?? ""`), (t) => /t4lockholder|host_maintenance/.test(t), 3000); await wait(300); // (the runner's 1500 ms: the long lock is drawn)
	for (const [name, script, want] of STATES) {
		await ev(`window.__mock.streamRun("ops", ${JSON.stringify(script)})`);
		const a = await p.until(() => ev(T22_AGENT), (x) => want.test(x.text)); // (the runner's 800 ms)
		check(stateName(name),
			a.dock === "inspector" && !a.off && a.shown && a.inside && !a.clipped && want.test(a.text) && !a.overflowList.includes("chip-agent"), JSON.stringify(a));
	}
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(500); // (the runner's settle: working)
	await ev(`window.__mock.dropStream("ops", "transient", 2500)`);
	const down = await p.until(() => ev(T22_AGENT), (x) => /^(agent · unknown|unknown)$/.test(x.text)); // (the runner's 500 ms, inside the 2.5 s drop)
	check("Task 22: at 720 x 460 with the Inspector selected an unknown agent (stream reconnecting) is on the header",
		!down.off && down.shown && down.inside && !down.clipped && /^(agent · unknown|unknown)$/.test(down.text), JSON.stringify(down));
});

test("Task 22: on a short window the one-line activity strip discloses the tool rows and the last saved line by keyboard", mockChecks(
	"Task 22: at 720 x 460 the strip is one line with a 'detail' button (aria-expanded false, aria-controls act-detail); the tool rows are not shown",
	"Task 22: Tab from the stop before it reaches the button, and Enter opens the detail: the tool rows and the last saved line are on screen; the strip's row keeps its height and the transcript does not move",
	"Task 22: Esc closes the detail and the focus stays on the button",
	"Task 22: at 1440 x 900 the detail always shows and the button takes no room and no tab stop"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t22log("activity detail");
	await page.setViewportSize({ width: 720, height: 460 });
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Reading the backups…", tools: [{ name: "backup_status", status: "running" }, { name: "vm_inventory", status: "pending" }] }])`);
	await p.until(() => ev(`document.querySelectorAll("#act-tools .act-tool").length`), (n) => n === 2); // (the runner's 900 ms)
	const vis = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || !e.getClientRects().length) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top >= -0.5 && r.bottom <= innerHeight + 0.5; })()`;
	const st = async () => ({ exp: await ev(`document.querySelector("#act-toggle")?.getAttribute("aria-expanded") ?? null`), tools: await ev(vis("#act-tools .act-tool")), saved: await ev(vis("#act-saved")),
		btn: await ev(`(() => { const b = document.querySelector("#act-toggle"); return !!b && b.tagName === "BUTTON" && b.getClientRects().length > 0 && b.getAttribute("aria-controls") === "act-detail"; })()`),
		focus: await ev(`document.activeElement?.id ?? null`), stripH: await ev(`Math.round(document.querySelector("#activity").getBoundingClientRect().height)`), trH: await ev(`document.querySelector("#transcript").clientHeight`) });
	const closed = await st();
	// Reach the button with a real Tab key press from the tab stop before it in document order (final review 2, T11, Task 22
	// Minor 6: .focus() proved a proxy, not keyboard reach), then Enter.
	// (the stop before it: the nearest earlier element in document order that really takes the focus, e.g. the transcript's last
	// disclosure summary; candidates that refuse the focus are skipped)
	const prevStop = await ev(`(() => { const b = document.querySelector("#act-toggle"); const all = [...document.querySelectorAll('a[href], button, input, textarea, select, summary, [tabindex]')].filter((e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden");
		const i = all.indexOf(b); for (let k = i - 1; k >= 0 && k >= i - 12; k--) { all[k].focus(); if (document.activeElement === all[k]) return all[k].id || all[k].className || all[k].tagName; } return null; })()`);
	await p.key("Tab");
	const focusedBy = await ev(`document.activeElement?.id ?? null`);
	await p.key("Enter");
	const open = await p.until(st, (x) => x.exp === "true" && x.tools && x.saved); // (the runner's 300 ms)
	await p.key("Escape");
	const shut = await p.until(st, (x) => x.exp === "false" && !x.tools); // (the runner's 200 ms)
	check("Task 22: at 720 x 460 the strip is one line with a 'detail' button (aria-expanded false, aria-controls act-detail); the tool rows are not shown",
		closed.btn && closed.exp === "false" && !closed.tools && closed.stripH <= 30, JSON.stringify(closed));
	check("Task 22: Tab from the stop before it reaches the button, and Enter opens the detail: the tool rows and the last saved line are on screen; the strip's row keeps its height and the transcript does not move",
		prevStop !== null && focusedBy === "act-toggle" && open.exp === "true" && open.tools && open.saved && open.stripH === closed.stripH && open.trH === closed.trH, JSON.stringify({ prevStop, focusedBy, open, closed }));
	check("Task 22: Esc closes the detail and the focus stays on the button", shut.exp === "false" && !shut.tools && shut.focus === "act-toggle", JSON.stringify(shut));
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`);
	// A taller window shows the detail always: the button is not displayed (no tab stop).
	await page.setViewportSize({ width: 1440, height: 900 }); // (the runner's clearDeviceMetricsOverride: back to 1440 x 900)
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	const tall = await ev(`({ btn: document.querySelector("#act-toggle")?.getClientRects().length ?? -1, saved: document.querySelector("#act-saved")?.getClientRects().length ?? 0 })`);
	check("Task 22: at 1440 x 900 the detail always shows and the button takes no room and no tab stop", tall.btn === 0 && tall.saved > 0, JSON.stringify(tall));
});

test("Task 22: a Check result leads the send line, visible, with Check keeping the focus (unknown, a failed Check, queued)", mockChecks(
	"Task 22: unknown → Check: 'Not found: …' leads the line, its start drawn (not under the ellipsis), Check still focused and described by the line",
	"Task 22: a failed Check: the line reads 'Delivery unknown · check status · Check failed: …' (replacing the earlier words), its start visible, Check still focused",
	"Task 22: queued → Check: 'Still queued by agent · awaiting placement' leads the line, visible, Check still focused"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const lead = () => ev(T22_LEAD());
	h.t22log("check results");
	await h.t11page();
	// unknown → Check (by keyboard) → not found
	await ev(`window.__mock.sendMode("network")`); await h.t11type("t22 unknown then check"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "unknown" && x.check); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	const u0 = await lead();
	await ev(`(document.querySelector("#send-check").focus(), true)`); await p.key("Enter");
	const u1 = await p.until(lead, (x) => /^Not found: it has not arrived/.test(x.text ?? "")); // (the runner's 1000 ms)
	check("Task 22: unknown → Check: 'Not found: …' leads the line, its start drawn (not under the ellipsis), Check still focused and described by the line",
		u0.text === "Delivery unknown · check status" && /^Not found: it has not arrived/.test(u1.text ?? "") && u1.leadShown && u1.focus === "send-check" && u1.describes === "send-line" && u1.title === u1.text, JSON.stringify({ u0, u1 }));
	// a Check whose request read fails (transport failure)
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 502)`);
	await ev(`(document.querySelector("#send-check").focus(), true)`); await p.key("Enter");
	const f1 = await p.until(lead, (x) => /^Delivery unknown · check status · Check failed: /.test(x.text ?? "")); // (the runner's 1000 ms)
	await ev(`window.__mock.failGet("/api/conversations/ops/requests", 0)`);
	// (5d, pre-005: a FAILED Check no longer leads: the outcome does, and the raw error follows it)
	check("Task 22: a failed Check: the line reads 'Delivery unknown · check status · Check failed: …' (replacing the earlier words), its start visible, Check still focused",
		/^Delivery unknown · check status · Check failed: /.test(f1.text ?? "") && !/Not found/.test(f1.text ?? "") && f1.leadShown && f1.focus === "send-check", JSON.stringify(f1));
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	await p.until(h.t11, (x) => x.send === "accepted"); await con.clearComposer(); // (the runner's 1200 ms)
	// queued → Check → still queued
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("t22 queued then check"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "queued"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-check").focus(), true)`); await p.key("Enter");
	const q1 = await p.until(lead, (x) => x.text === "Still queued by agent · awaiting placement"); // (the runner's 1000 ms)
	check("Task 22: queued → Check: 'Still queued by agent · awaiting placement' leads the line, visible, Check still focused",
		q1.text === "Still queued by agent · awaiting placement" && q1.leadShown && q1.focus === "send-check", JSON.stringify(q1));
	await ev(`window.__mock.placeQueued("ops")`);
	await p.until(h.t11, (x) => x.send === "accepted"); await con.clearComposer(); // (the runner's 1200 ms)
});

test("Task 22: the review's wording for the five send states, and Check's title", mockChecks(
	"Task 22: the send line reads 'Sending…', 'Added to conversation', 'Queued by agent · awaiting placement', 'Withdrawn before delivery · draft kept', 'Delivery unknown · check status'",
	"Task 22: Check's title says it reads this send's own request record"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t22log("wording");
	await h.t11page();
	const line = async () => (await h.t11()).line;
	await ev(`window.__mock.sendMode("slow")`); await h.t11type("t22 words a"); await h.t11submit();
	const sending = await p.until(line, (l) => l === "Sending…"); // (the runner's 500 ms)
	const added = await p.until(line, (l) => l === "Added to conversation"); // (the runner's 3500 ms: the slow send lands)
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("t22 words b"); await h.t11submit();
	const queued = await p.until(line, (l) => l === "Queued by agent · awaiting placement"); // (the runner's 900 ms)
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`);
	const withdrawn = await p.until(line, (l) => l === "Withdrawn before delivery · draft kept"); // (the runner's 1000 ms)
	await ev(`(document.querySelector("#send-again").click(), true)`); await con.clearComposer();
	await ev(`window.__mock.sendMode("network")`); await h.t11type("t22 words c"); await h.t11submit();
	const unknown = await p.until(line, (l) => l === "Delivery unknown · check status"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`); await ev(`(document.querySelector("#send-retry").click(), true)`);
	await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms)
	const title = await ev(`document.querySelector("#send-check").title`);
	check("Task 22: the send line reads 'Sending…', 'Added to conversation', 'Queued by agent · awaiting placement', 'Withdrawn before delivery · draft kept', 'Delivery unknown · check status'",
		sending === "Sending…" && added === "Added to conversation" && queued === "Queued by agent · awaiting placement" && withdrawn === "Withdrawn before delivery · draft kept" && unknown === "Delivery unknown · check status",
		JSON.stringify({ sending, added, queued, withdrawn, unknown }));
	check("Task 22: Check's title says it reads this send's own request record", /this send's own request record/.test(title ?? ""), title);
	await con.clearComposer();
});

test("Task 22: the field clears at Send; the submitted text is kept apart and Retry resends exactly it with the same id", mockChecks(
	"Task 22: at Send the field is empty and the submitted text shows read-only above it (state 'unknown')",
	"Task 22: Retry's body is exactly the stored submitted text with the same request id; the next draft is not in it and stays in the field",
	"Task 22 (hypothesis 4): a next draft typed while a send is queued is left whole when the send is placed, and its Send carries only itself"), async ({ con, context, check }) => {
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t22log("submitted text");
	await h.t11page();
	await ev(`window.__mock.sendMode("network")`); await h.t11type("t22 the submitted words"); await h.t11submit();
	const a = await p.until(h.t11, (x) => x.send === "unknown" && x.sent === "t22 the submitted words" && x.sentState === "unknown"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	// The next draft, typed while the send is unknown; the stored pending send is what Retry must send.
	await h.t11type("t22 a next draft, not sent yet");
	await p.until(() => p.t18stored("t22 a next draft, not sent yet"), (v) => v === true); // (the runner's 500 ms: the draft saved)
	const stored = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending ?? null`);
	const n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	const b = await p.until(h.t11, (x) => x.send === "accepted" && x.sent === null); // (the runner's 1200 ms)
	const last = await ev(`window.__mock.sendLog.at(-1)`), n1 = await ev(`window.__mock.sendLog.length`);
	check("Task 22: at Send the field is empty and the submitted text shows read-only above it (state 'unknown')",
		a.value === "" && a.sent === "t22 the submitted words" && a.sentState === "unknown" && (await ev(`document.querySelector("#sent-text").readOnly`)) === true, JSON.stringify(a));
	check("Task 22: Retry's body is exactly the stored submitted text with the same request id; the next draft is not in it and stays in the field",
		n1 === n0 + 1 && stored?.text === "t22 the submitted words" && last?.text === stored.text && last?.request_id === stored.request_id && !/next draft/.test(last?.text ?? "")
		&& b.send === "accepted" && b.value === "t22 a next draft, not sent yet" && b.sent === null, JSON.stringify({ stored, last, b }));
	// Hypothesis 4: a queued send, a next draft that starts with the same words, then the placement: the next draft is untouched,
	// and its own Send carries only the next draft.
	await con.clearComposer();
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("restart nginx on web-01"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "queued"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	// (the field is SET to the next draft, as an owner who selected all and retyped it: a next draft that starts with the sent words)
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "restart nginx on web-01 and then web-02"; p.dispatchEvent(new Event("input")); return true; })()`); await con.wait(300); // (the runner's settle: the draft saved)
	await ev(`window.__mock.placeQueued("ops")`);
	const h4 = await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms)
	const n2 = await ev(`window.__mock.sendLog.length`);
	await h.t11submit();
	await p.until(() => ev(`window.__mock.sendLog.length`), (n) => n > n2); await con.wait(300); // (the runner's 1000 ms)
	const h4sent = await ev(`window.__mock.sendLog.at(-1)?.text ?? null`);
	check("Task 22 (hypothesis 4): a next draft typed while a send is queued is left whole when the send is placed, and its Send carries only itself",
		h4.send === "accepted" && h4.value === "restart nginx on web-01 and then web-02" && h4sent === "restart nginx on web-01 and then web-02", JSON.stringify({ h4, h4sent }));
	await con.clearComposer();
});

test("Task 22: a withdrawn send offers 'Restore to draft' (Task 24's name for Send again), which fills the field on click only; Send then makes a NEW request id", mockChecks(
	"Task 22: a withdrawn send is kept read-only ('withdrawn') with Restore to draft, also after a reload; the field stays empty until the click",
	"Task 22: Restore to draft puts the text in the field (nothing is sent by the click; the focus goes to the field), and Send then posts it with a NEW request id"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t22log("send again");
	await h.t11page();
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("t22 withdrawn then again"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "queued"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	const id1 = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`);
	const w = await p.until(h.t11, (x) => x.send === "withdrawn" && x.again); // (the runner's 1000 ms)
	await wait(400); // (outlasts the composer's 300 ms draft save before the reload, as the runner's 1000 ms did)
	// A reload keeps the withdrawn message and its Send again. (The mock's send log restarts with the page.)
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	const w2 = await h.t11(), n0 = await ev(`window.__mock.sendLog.length`);
	await ev(`(document.querySelector("#send-again").focus(), true)`); await p.key("Enter");
	// MEASURES "nothing is sent by the click": read once after the runner's 400 ms
	await wait(400);
	const g = await h.t11(), n1 = await ev(`window.__mock.sendLog.length`), focus = await ev(`document.activeElement?.id ?? null`);
	await h.t11submit();
	const done = await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 1200 ms)
	const last = await ev(`window.__mock.sendLog.at(-1)`);
	check("Task 22: a withdrawn send is kept read-only ('withdrawn') with Restore to draft, also after a reload; the field stays empty until the click",
		w.send === "withdrawn" && w.sent === "t22 withdrawn then again" && w.again && w.value === "" && w2.send === "withdrawn" && w2.sent === "t22 withdrawn then again" && w2.again, JSON.stringify({ w, w2 }));
	check("Task 22: Restore to draft puts the text in the field (nothing is sent by the click; the focus goes to the field), and Send then posts it with a NEW request id",
		g.value === "t22 withdrawn then again" && g.sent === null && !g.again && n1 === n0 && focus === "prompt"
		&& last?.text === "t22 withdrawn then again" && typeof id1 === "string" && typeof last?.request_id === "string" && last.request_id !== id1 && done.send === "accepted", JSON.stringify({ g, id1, last, done }));
	await con.clearComposer();
});

test("Task 22: the review strip's '→ open' keeps the keyboard focus across its rebuilds, or hands it to the strip with the reason", mockChecks(
	"Task 22: '→ open' keeps the focus when the first summary changes, when a second proposal arrives and after a failed list read",
	"Task 22: when every review has left the list the focus moves to the strip (tabindex -1) and the strip says why; a new review gives it back to '→ open'"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context });
	h.t22log("strip focus");
	await con.go("#theme=atlas&tab=fleet&dock=agent&running=0");
	const read = () => ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	const where = () => ev(`({ id: document.activeElement?.id || null, open: document.activeElement?.classList?.contains("rs-open") ?? false, strip: document.querySelector("#review-strip").textContent })`);
	// "keeps the focus": each read is awaited, then the runner's 200 ms for a late repaint, then the focus is read once
	await ev(`(window.__t22a = JSON.parse(JSON.stringify(window.__mock.misc.approvals.pending)), true)`);
	await read(); await wait(200);
	await ev(`(document.querySelector("#review-strip .rs-open").focus(), true)`);
	const f0 = await where();
	await ev(`(window.__mock.misc.approvals.pending[0].summary = "t22 a changed summary", true)`); await read(); await wait(200);
	const f1 = await where();
	await ev(`(window.__mock.misc.approvals.pending.push({ ...window.__mock.misc.approvals.pending[0], id: "p-t22secondplan00", summary: "t22 a second proposal" }), true)`); await read(); await wait(200);
	const f2 = await where();
	await ev(`window.__mock.failApprovals(true)`); await read(); await wait(200);
	const f3 = await where();
	await ev(`(window.__mock.failApprovals(false), window.__mock.misc.approvals.pending = [], true)`); await read(); await wait(200);
	const f4 = await where();
	await ev(`(window.__mock.misc.approvals.pending = window.__t22a, true)`); await read(); await wait(200);
	const f5 = await where();
	check("Task 22: '→ open' keeps the focus when the first summary changes, when a second proposal arrives and after a failed list read",
		f0.open && f1.open && /t22 a changed summary/.test(f1.strip) && f2.open && /2 reviews waiting/.test(f2.strip) && f3.open && /not read since/.test(f3.strip), JSON.stringify({ f0, f1, f2, f3 }));
	check("Task 22: when every review has left the list the focus moves to the strip (tabindex -1) and the strip says why; a new review gives it back to '→ open'",
		f4.id === "review-strip" && /no reviews waiting: the review that was here has left the list/.test(f4.strip) && (await ev(`document.querySelector("#review-strip").tabIndex`)) === -1 && f5.open,
		JSON.stringify({ f4, f5 }));
});

test("Task 22 (hypothesis 5): after a review-strip change at 720 x 460 the first transcript line is wholly visible at the top", mockChecks(
	"Task 22 (hypothesis 5): at 720 x 460, scrolled to the top, the first transcript line lies wholly below the review strip, before and after the strip changes (two waiting, none)"), async ({ con, context, page, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context });
	h.t22log("first line");
	await page.setViewportSize({ width: 720, height: 460 });
	await con.go("#theme=atlas&tab=fleet&dock=agent&running=0"); await h.t9ops(); await wait(800); // (the runner's 800 ms: ops' entries laid out)
	const look = () => ev(`(() => { const t = document.querySelector("#transcript"); t.scrollTop = 0; const first = [...t.children].find((c) => c.matches("[data-id]") && c.getClientRects().length);
		const s = document.querySelector("#review-strip").getBoundingClientRect(), tr = t.getBoundingClientRect(), f = first?.getBoundingClientRect();
		// (its first line: the entry's first text line, measured with a range over its first characters)
		const tw = first ? document.createTreeWalker(first, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) }) : null;
		const n = tw?.nextNode(); let line = null; if (n) { const rg = document.createRange(); rg.setStart(n, 0); rg.setEnd(n, Math.min(1, n.length)); line = rg.getBoundingClientRect(); }
		return { has: !!first, stripB: s.bottom, trT: tr.top, firstT: f?.top ?? null, lineT: line?.top ?? null, lineB: line?.bottom ?? null, trB: tr.bottom }; })()`);
	const before = await look();
	// "wholly visible after the change": the strip's rebuild and the layout after it have had the runner's 400 ms before each read
	await ev(`(window.__t22h = JSON.parse(JSON.stringify(window.__mock.misc.approvals.pending)), window.__mock.misc.approvals.pending.push({ ...window.__mock.misc.approvals.pending[0], id: "p-t22hypothesis5", summary: "t22 a much longer summary for the strip so that it would wrap if it could wrap at all on a narrow dock" }), true)`);
	await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(400);
	const after = await look();
	await ev(`(window.__mock.misc.approvals.pending = [], true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(400);
	const empty = await look();
	await ev(`(window.__mock.misc.approvals.pending = window.__t22h, true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	const ok = (x) => x.has && x.lineT !== null && x.lineT >= x.stripB - 0.5 && x.lineT >= x.trT - 0.5 && x.lineB <= x.trB + 0.5;
	check("Task 22 (hypothesis 5): at 720 x 460, scrolled to the top, the first transcript line lies wholly below the review strip, before and after the strip changes (two waiting, none)",
		ok(before) && ok(after) && ok(empty), JSON.stringify({ before, after, empty }));
});

test("Task 22 (Task 19 carry): a source never read is named in the tray, also beside a failed one; the header says 'reviews · …' until the first list read", mockChecks(
	"Task 22: before any read answers, the header says 'reviews · …' (never 0), the tray 'Not read yet: approvals, delegations' and the strip claims nothing",
	"Task 22: with the list still unread and the windows read failed, the tray names 'Not read yet: approvals' beside 'Could not read delegations'",
	"Task 22: once the list read answers the header shows the count and 'Not read yet' goes"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context });
	h.t22log("not read yet");
	// The first list read is held 8 s; meanwhile the windows-only job runs and its read fails (both seams from the page's start).
	// MEASURES: the state BEFORE the first reads answer is read at the runner's 1.2 s after the load (no ready wait: it would wait
	// for the held read and skip past the state under test)
	await con.go("#theme=atlas&tab=fleet&dock=agent&running=0&apprdelay=8000&delegfail=1", { ready: false }); await wait(1200);
	const first = { btn: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`), box: await ev(`document.querySelector("#approvals")?.textContent ?? ""`), strip: await ev(`document.querySelector("#review-strip")?.textContent ?? ""`) };
	await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(300); // (the runner's 300 ms after the windows read: still before the list read)
	const early = { btn: await ev(`document.querySelector("#reviews-btn")?.textContent ?? null`), box: await ev(`document.querySelector("#approvals")?.textContent ?? ""`) };
	const later = await h.t22until(async () => { const b = await ev(`document.querySelector("#reviews-btn")?.textContent ?? ""`); return /^reviews · \d+$/.test(b) ? { btn: b, box: await ev(`document.querySelector("#approvals")?.textContent ?? ""`) } : null; }, 12000);
	await ev(`(window.__mock.failGet("/api/delegations", 0), window.__mock.delayGet("/api/approvals", 0), true)`);
	check("Task 22: before any read answers, the header says 'reviews · …' (never 0), the tray 'Not read yet: approvals, delegations' and the strip claims nothing",
		first.btn === "reviews · …" && /Not read yet: approvals, delegations/.test(first.box) && !/no reviews waiting/.test(first.strip), JSON.stringify(first));
	check("Task 22: with the list still unread and the windows read failed, the tray names 'Not read yet: approvals' beside 'Could not read delegations'",
		early.btn === "reviews · …" && /Not read yet: approvals(?!,)/.test(early.box) && /Could not read delegations/.test(early.box) && !/Nothing waits/.test(early.box), JSON.stringify(early));
	check("Task 22: once the list read answers the header shows the count and 'Not read yet' goes", !!later && !/Not read yet/.test(later.box), JSON.stringify(later));
});

// ---- Task 22 fix round 1 (ruling T22-K): a kept message is never dropped implicitly
test("Task 22 fix round 1 (T22-K): a kept message blocks Send with a visible reason; Edit, Discard; Enter on the submitted line sends nothing", mockChecks(
	"T22-K: typing a new draft while a message is kept: Send is off and the line names the two ways out, 'Clear the field, or discard the kept one' (final review 2, A3), in visible uncut text",
	"T22-K: submitting the form or Enter in the field sends nothing and keeps the kept message",
	"T22-K: Edit is off while the draft holds text, its description says why, and a click changes nothing",
	"T22-K: Enter on the read-only submitted line sends nothing (the mock records no request) and keeps the kept message",
	"T22-K: the kept message survives a reload (still kept, Send still off), and so does the next draft",
	"T22-K: Discard removes the kept message (also from storage), the line says 'Kept message discarded', nothing is sent, and Send is on again for the draft",
	"T22-K: Edit with an empty field restores the kept text and its chip into the field, ends the kept state (Send on), sends nothing"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t22log("kept message (T22-K)");
	await h.t11page();
	const lineBox = () => ev(`(() => { const l = document.querySelector("#send-line"); return { text: l.hidden ? null : l.textContent, shown: l.getClientRects().length > 0, cutX: l.scrollWidth > l.clientWidth + 1, cutY: l.scrollHeight > l.clientHeight + 1 }; })()`);
	const editState = () => ev(`(() => { const b = document.querySelector("#sent-edit"), id = b?.getAttribute("aria-describedby"); return { shown: !!b && b.getClientRects().length > 0, off: b?.getAttribute("aria-disabled") === "true" || b?.disabled === true, why: id ? (document.getElementById(id)?.textContent ?? "") : "" }; })()`);
	const sends = () => ev(`window.__mock.sendLog.length`);
	// A withdrawn send, then a new draft typed beside it.
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("t22k the kept words"); await h.t11submit();
	await p.until(h.t11, (x) => x.send === "queued"); // (the runner's 900 ms)
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`);
	await p.until(h.t11, (x) => x.send === "withdrawn"); // (the runner's 1000 ms)
	await h.t11type("t22k a new draft");
	await p.until(lineBox, (l) => l.text === "Clear the field, or discard the kept one"); // (the runner's 400 ms)
	const n0 = await sends();
	const a = { ...(await h.t11()), dis: await ev(`document.querySelector("#send").disabled`), lb: await lineBox() };
	// MEASURES "sends nothing": the submit and the Enter each get the runner's 600 ms
	await h.t11submit(); await wait(600);
	await ev(`(document.querySelector("#prompt").focus(), true)`); await p.key("Enter"); await wait(600);
	const n1 = await sends(), a2 = await h.t11();
	check("T22-K: typing a new draft while a message is kept: Send is off and the line names the two ways out, 'Clear the field, or discard the kept one' (final review 2, A3), in visible uncut text",
		a.send === "withdrawn" && a.sent === "t22k the kept words" && a.sentState === "withdrawn" && a.dis === true && a.lb.text === "Clear the field, or discard the kept one" && a.lb.shown && !a.lb.cutX && !a.lb.cutY, JSON.stringify(a));
	check("T22-K: submitting the form or Enter in the field sends nothing and keeps the kept message", n1 === n0 && a2.sent === "t22k the kept words" && a2.value === "t22k a new draft", JSON.stringify({ n0, n1, a2 }));
	// Edit is off while the field holds text, and says why; a click changes nothing.
	const e0 = await editState();
	await ev(`(document.querySelector("#sent-edit").click(), true)`); await wait(300); // MEASURES "changes nothing": read once after 300 ms
	const e1 = await h.t11();
	check("T22-K: Edit is off while the draft holds text, its description says why, and a click changes nothing",
		e0.shown && e0.off && /draft holds text/.test(e0.why) && e1.value === "t22k a new draft" && e1.sent === "t22k the kept words", JSON.stringify({ e0, e1 }));
	// Enter on the read-only submitted line never sends.
	await ev(`(document.querySelector("#sent-text").focus(), true)`); await p.key("Enter"); await wait(800); // MEASURES "sends nothing": 800 ms
	const n2 = await sends(), en = await h.t11();
	check("T22-K: Enter on the read-only submitted line sends nothing (the mock records no request) and keeps the kept message", n2 === n0 && en.sent === "t22k the kept words", JSON.stringify({ n0, n2, en }));
	// The kept message (and the draft beside it) survive a reload.
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	const r = await h.t11();
	check("T22-K: the kept message survives a reload (still kept, Send still off), and so does the next draft",
		r.send === "withdrawn" && r.sent === "t22k the kept words" && r.value === "t22k a new draft" && (await ev(`document.querySelector("#send").disabled`)) === true, JSON.stringify(r));
	// Discard: gone, with the notice; nothing sent.
	const n3 = await sends();
	await ev(`(document.querySelector("#sent-discard").focus(), true)`); await p.key("Enter");
	await p.until(h.t11, (x) => x.line === "Kept message discarded"); // (the runner's 400 ms)
	const d = { ...(await h.t11()), n: await sends(), dis: await ev(`document.querySelector("#send").disabled`), stored: await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.kept ?? null`) };
	check("T22-K: Discard removes the kept message (also from storage), the line says 'Kept message discarded', nothing is sent, and Send is on again for the draft",
		d.sent === null && d.line === "Kept message discarded" && d.n === n3 && d.stored === null && d.dis === false && d.value === "t22k a new draft", JSON.stringify(d));
	await con.clearComposer(); await wait(600); // (the clear's own 300 ms save lands first, so it cannot overwrite the seeded draft)
	// Edit with an empty field: a stored kept message with a guest chip comes back into the field, chip included.
	const u = (await h.t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: Date.now(), kept: { text: 'About: "web-01" (uuid ${u})\\nreboot it tonight', ctx: [{ uuid: ${JSON.stringify(u)}, name: "web-01" }], why: "withdrawn" } } })), true)`);
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	const k0 = { ...(await h.t11()), edit: await editState() };
	await ev(`(document.querySelector("#sent-edit").focus(), true)`); await p.key("Enter");
	await p.until(h.t11, (x) => x.value === "reboot it tonight" && x.sent === null); // (the runner's 400 ms)
	const k1 = { ...(await h.t11()), chips: await con.ctxChips(), uuid: await ev(`document.querySelector("#composer-ctx .ctx-chip")?.dataset.uuid ?? null`), dis: await ev(`document.querySelector("#send").disabled`), focus: await ev(`document.activeElement?.id ?? null`) };
	check("T22-K: Edit with an empty field restores the kept text and its chip into the field, ends the kept state (Send on), sends nothing",
		typeof u === "string" && k0.sent === "reboot it tonight" && !k0.edit.off && k1.value === "reboot it tonight" && k1.chips.join() === "web-01" && k1.uuid === u && k1.sent === null && k1.dis === false && k1.focus === "prompt",
		JSON.stringify({ u, k0, k1 }));
	await con.clearComposer();
});
