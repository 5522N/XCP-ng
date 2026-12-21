// p3-t25.spec.mjs: ui-test.mjs 5849-6126, Task 25: kept messages and settlement across tabs and retries (Codex 005-05 and
// hypothesis 1; rulings R5-E, R5-A). One test per old t3section; the second path's loop over `how` is one test per case.
//
// Two tabs: tab B is h.t25tab(), a second page of the test's OWN browser context, so A and B share the file:// origin's
// localStorage exactly as the runner's two targets of one Chrome profile did, and the storage events are the browser's own. Each
// tab runs its own copy of the mock, so B learns outcomes from storage only. B's exceptions and console errors land in `problems`
// labelled "tab B" (the runner pushed them into the same array). Visibility: under Playwright both pages read "visible" (stage 1
// ruling, PORTING.md); no check here asserts a hidden or throttled background tab, and h.t25front still brings a tab to the front
// (focus, and the runner's full-rate timers) before typing into it.
//
// Waits: the settle after a send or click before a snapshot became p.until on the state the check reads; kept as measured waits:
// the 5.5 s that outlasts a 6 s held-off stream (dropStream), B's 1.5 s autosave before a "keeps in storage" read, the 600/400 ms
// that outlast a pending 300 ms draft save before storage is written by hand, and the reads right after a click in the same turn.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

const HASH = "#theme=atlas&tab=fleet&dock=agent";

test("Task 25 (H1, R5-A): a Retry that answers 401 leaves the send unknown with a sign-in note; Check settles it from the record; a 400 on Retry, or a 4xx on a first attempt, is 'not sent'", mockChecks(
	"Task 25 (H1): a Retry answering 401 after a lost reply leaves 'Delivery unknown · check status' with a sign-in note, Check and Retry on, the same stored request id and no kept message (never 'not sent')",
	"Task 25 (H1): after sign-in Check settles it from the record ('Added to conversation'); the two attempts carried ONE request id and nothing was sent with a new one",
	"Task 25 (H1): after a network failure, a Retry answering 400 is 'Not sent: text is required · draft kept' (kept, Restore to draft offered)",
	"Task 25 (H1): a 401 on the first attempt is 'Not sent: … · draft kept'"), async ({ con, context, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const S = () => ev(h.T25_STATE);
	h.t25log("hypothesis 1");
	await h.t11page();
	// (a) The first POST is recorded but its answer is lost (unknown; the stream is held off, so no lookup settles it first).
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200); // (the runner's 200 ms: the stream drops before the send)
	await ev(`window.__mock.sendMode("lost-reply")`);
	await h.t11type("t25 h1 words"); await h.t11submit();
	const u0 = await p.read(700, S, (x) => x.send === "unknown"); // (the runner's 700 ms)
	const rid0 = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	// The session ends before Retry: the Retry answers 401 (before the request store).
	await ev(`window.__mock.sendMode("unauthorised")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	const u1 = await p.read(700, S, (x) => x.line === "Delivery unknown · sign in, then Check" && x.check && x.retry && x.sentState === "unknown"); // (the runner's 700 ms)
	const st1 = await ev(`(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? {}; return { rid: o.pending?.request_id ?? null, kept: o.kept ?? null }; })()`);
	check("Task 25 (H1): a Retry answering 401 after a lost reply leaves 'Delivery unknown · check status' with a sign-in note, Check and Retry on, the same stored request id and no kept message (never 'not sent')",
		u0.send === "unknown" && u1.send === "unknown" && u1.line === "Delivery unknown · sign in, then Check" /* (final review 2, C3: the action leads after the outcome) */ && u1.check && u1.retry && u1.sentState === "unknown" && !u1.again
		&& rid0 !== null && st1.rid === rid0 && st1.kept === null, JSON.stringify({ u0, u1, rid0, st1 }));
	// Signed in again: Check reads the send's own record and settles it (the first POST was recorded).
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-check").click(), true)`);
	const u2 = await p.read(900, S, (x) => x.send === "accepted" && x.line === "Added to conversation"); // (the runner's 900 ms)
	const sends = await h.t11sends("t25 h1 words");
	check("Task 25 (H1): after sign-in Check settles it from the record ('Added to conversation'); the two attempts carried ONE request id and nothing was sent with a new one",
		u2.send === "accepted" && u2.line === "Added to conversation" && sends.length === 2 && sends.every((x) => x.request_id === rid0) && sends[1].mode === "unauthorised", JSON.stringify({ u2, sends }));
	await wait(5500); await con.clearComposer(); // MEASURES: the 6 s held-off stream ends before the next case
	// (b) A first attempt that failed without an answer (a network failure: final review 2, T11, Task 25 Minor 3, so the fixture is
	// one production can reach: the agent never recorded it), then a Retry that answers 400: the message is not sent (kept, "Not sent").
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("t25 h1 bad words"); await h.t11submit();
	await p.until(S, (x) => x.send === "unknown" && x.retry); // (the runner's 700 ms)
	await ev(`window.__mock.sendMode("bad-request")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`);
	const b1 = await p.read(700, S, (x) => x.send === "refused" && x.line === "Not sent: text is required · draft kept" && x.again); // (the runner's 700 ms)
	check("Task 25 (H1): after a network failure, a Retry answering 400 is 'Not sent: text is required · draft kept' (kept, Restore to draft offered)",
		b1.send === "refused" && b1.line === "Not sent: text is required · draft kept" && b1.sentState === "not sent" && b1.sent === "t25 h1 bad words" && b1.again && !b1.check && !b1.retry, JSON.stringify(b1));
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(5500); await con.clearComposer(); // MEASURES: the held-off stream ends
	// (c) A 401 on a FIRST attempt is still a refusal (definitely not recorded).
	await ev(`window.__mock.sendMode("unauthorised")`);
	await h.t11type("t25 h1 first words"); await h.t11submit();
	const f1 = await p.read(700, S, (x) => x.send === "refused" && /^Not sent: not signed in .* · draft kept$/.test(x.line ?? "")); // (the runner's 700 ms)
	check("Task 25 (H1): a 401 on the first attempt is 'Not sent: … · draft kept'",
		f1.send === "refused" && /^Not sent: not signed in .* · draft kept$/.test(f1.line ?? "") && f1.sent === "t25 h1 first words", JSON.stringify(f1));
	await h.t25end(null);
});

test("Task 25 (005-05): withdrawal in tab A while tab B shows the same pending send: B shows the kept message and why Send is off; B's typing and a reload of both keep it", mockChecks(
	"Task 25 (005-05): tab B, open on A's pending send, shows A's withdrawal: the kept message ('withdrawn', its text), Restore to draft, Send off with its reason",
	"Task 25 (005-05): B types and autosaves: the kept message stays in storage; B's line leads with the kept reason",
	"Task 25 (005-05): after reloading both tabs the kept instruction is recoverable in both (Restore to draft) and Send says why it is off"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const S = () => ev(h.T25_STATE);
	h.t25log("withdrawal across tabs");
	await h.t11page();
	await ev(`window.__mock.sendMode("queued")`);
	await h.t11type("t25 withdraw words"); await h.t11submit();
	await p.until(S, (x) => x.send === "queued"); // (the runner's 900 ms)
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		const b0 = await b.ev(h.T25_STATE);
		await h.t25front(null);
		await ev(`window.__mock.withdrawQueued("ops")`);
		await ev(`(document.querySelector("#send-check").click(), true)`);
		const a1 = await p.read(1200, S, (x) => x.send === "withdrawn"); // (the runner's 1200 ms)
		// (the runner's 400 ms for B's storage event: polled on B's state)
		const b1 = await p.until(() => b.ev(h.T25_STATE), (x) => x.send === "withdrawn" && x.sentState === "withdrawn" && x.again && x.sendOff && x.sendWhy === h.T25_WHY);
		check("Task 25 (005-05): tab B, open on A's pending send, shows A's withdrawal: the kept message ('withdrawn', its text), Restore to draft, Send off with its reason",
			b0.send === "queued" && b0.sent === "t25 withdraw words" && a1.send === "withdrawn" && b1.send === "withdrawn" && b1.sentState === "withdrawn" && b1.sent === "t25 withdraw words" && b1.again && b1.sendOff && b1.sendWhy === h.T25_WHY,
			JSON.stringify({ b0, a1, b1 }));
		// MEASURES "keeps": B's own autosave (300 ms) has run before storage is read once (the runner's 1.5 s)
		await h.t25type(b, "t25 b's words"); await wait(1500);
		const kept1 = await b.ev(h.T25_KEPT), b2 = await b.ev(h.T25_STATE);
		check("Task 25 (005-05): B types and autosaves: the kept message stays in storage; B's line leads with the kept reason",
			kept1.join() === "t25 withdraw words" && b2.value === "t25 b's words" && b2.line === "Clear the field, or discard the kept one" && b2.sendOff && b2.sendWhy === h.T25_WHY_TEXT, JSON.stringify({ kept1, b2 }));
		await h.t25reload(b);
		const a3 = await S(), b3 = await b.ev(h.T25_STATE);
		check("Task 25 (005-05): after reloading both tabs the kept instruction is recoverable in both (Restore to draft) and Send says why it is off",
			[a3, b3].every((x) => x.send === "withdrawn" && x.sent === "t25 withdraw words" && x.again && x.sendOff && (x.value ? x.line === "Clear the field, or discard the kept one" : x.line === "Withdrawn before delivery · draft kept") && x.sendWhy === h.t25why(x)),
			JSON.stringify({ a3, b3 }));
	} finally { await h.t25end(b); }
});

test("Task 25 (005-05): a refusal in tab A (a Retry answering 400) reaches tab B on the same pending send; B's typing and a reload keep it", mockChecks(
	"Task 25 (005-05): tab B, open on A's unknown send, shows A's refusal ('not sent', the reason, its text), Send off with its reason",
	"Task 25 (005-05): after B's save and a reload of both, the refused instruction is still kept in both, with Send's reason"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const S = () => ev(h.T25_STATE);
	h.t25log("refusal across tabs");
	await h.t11page();
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("t25 refuse words"); await h.t11submit();
	await p.until(S, (x) => x.send === "unknown" && x.retry); // (the runner's 700 ms)
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		const b0 = await b.ev(h.T25_STATE);
		await h.t25front(null);
		await ev(`window.__mock.sendMode("bad-request")`);
		await ev(`(document.querySelector("#send-retry").click(), true)`);
		// (the runner's 900 ms for A's refusal and B's storage event: polled on B's state)
		const b1 = await p.until(() => b.ev(h.T25_STATE), (x) => x.send === "refused" && x.sentState === "not sent" && x.line === "Not sent: text is required · draft kept" && x.again && x.sendOff && x.sendWhy === h.T25_WHY);
		check("Task 25 (005-05): tab B, open on A's unknown send, shows A's refusal ('not sent', the reason, its text), Send off with its reason",
			b0.send === "unknown" && b1.send === "refused" && b1.sentState === "not sent" && b1.line === "Not sent: text is required · draft kept" && b1.sent === "t25 refuse words" && b1.again && b1.sendOff && b1.sendWhy === h.T25_WHY,
			JSON.stringify({ b0, b1 }));
		await h.t25type(b, "t25 b types"); await wait(1500); // MEASURES "keeps": B's autosave has run (the runner's 1.5 s)
		const kept1 = await b.ev(h.T25_KEPT);
		await h.t25reload(b);
		const a3 = await S(), b3 = await b.ev(h.T25_STATE);
		check("Task 25 (005-05): after B's save and a reload of both, the refused instruction is still kept in both, with Send's reason",
			kept1.join() === "t25 refuse words" && [a3, b3].every((x) => x.send === "refused" && x.sent === "t25 refuse words" && x.again && x.sendOff && x.sendWhy === h.t25why(x)), JSON.stringify({ kept1, a3, b3 }));
	} finally { await h.t25end(b); }
});

test("Task 25 (005-05): an idle tab B (no pending send ever) sees A's refusal and never writes over it", mockChecks(
	"Task 25 (005-05): an idle tab B shows A's kept message with Send off and its reason, and its own save keeps it in storage"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t25log("idle tab B");
	await h.t11page();
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		await h.t25front(null);
		await ev(`window.__mock.sendMode("bad-request")`);
		await h.t11type("t25 idle words"); await h.t11submit();
		// (the runner's 900 + 400 ms for A's refusal and B's storage event: polled on B's state)
		const b1 = await p.until(() => b.ev(h.T25_STATE), (x) => x.send === "refused" && x.sent === "t25 idle words" && x.sendOff && x.sendWhy === h.T25_WHY);
		await h.t25type(b, "t25 idle b"); await wait(1500); // MEASURES "never writes over it": B's autosave has run (the runner's 1.5 s)
		const kept1 = await b.ev(h.T25_KEPT);
		check("Task 25 (005-05): an idle tab B shows A's kept message with Send off and its reason, and its own save keeps it in storage",
			b1.send === "refused" && b1.sent === "t25 idle words" && b1.sendOff && b1.sendWhy === h.T25_WHY && kept1.join() === "t25 idle words", JSON.stringify({ b1, kept1 }));
	} finally { await h.t25end(b); }
});

test("Task 25 (005-05): delayed acceptance in tab A reaches tab B ('Added to conversation'); B's typing and a reload leave nothing kept", mockChecks(
	"Task 25 (005-05): A's delayed acceptance shows in B as 'Added to conversation' (from storage), the submitted line gone, Send on",
	"Task 25 (005-05): after B's save and a reload of both, nothing is kept and Send is on in both"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const S = () => ev(h.T25_STATE);
	h.t25log("delayed acceptance");
	await h.t11page();
	await ev(`window.__mock.sendMode("queued")`);
	await h.t11type("t25 accept words"); await h.t11submit();
	await p.until(S, (x) => x.send === "queued"); // (the runner's 900 ms)
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		const b0 = await b.ev(h.T25_STATE);
		await h.t25front(null);
		await ev(`window.__mock.placeQueued("ops")`);
		const a1 = await p.read(1800, S, (x) => x.send === "accepted"); // (the runner's 1800 ms)
		// (the runner's 400 ms for B's storage event: polled on B's state)
		const b1 = await p.until(() => b.ev(h.T25_STATE), (x) => x.send === "accepted" && x.line === "Added to conversation" && x.sent === null && !x.sendOff && x.sendWhy === "");
		check("Task 25 (005-05): A's delayed acceptance shows in B as 'Added to conversation' (from storage), the submitted line gone, Send on",
			b0.send === "queued" && a1.send === "accepted" && b1.send === "accepted" && b1.line === "Added to conversation" && b1.sent === null && !b1.sendOff && b1.sendWhy === "", JSON.stringify({ b0, a1, b1 }));
		await h.t25type(b, "t25 after accept"); await wait(1500); // MEASURES: B's autosave has run before the reload (the runner's 1.5 s)
		await h.t25reload(b);
		const a3 = await S(), b3 = await b.ev(h.T25_STATE), kept = await ev(h.T25_KEPT);
		check("Task 25 (005-05): after B's save and a reload of both, nothing is kept and Send is on in both",
			kept.length === 0 && [a3, b3].every((x) => x.sent === null && !x.again && !x.sendOff && x.sendWhy === ""), JSON.stringify({ kept, a3, b3 }));
	} finally { await h.t25end(b); }
});

// The runner's one section looped over both ways a kept message ends; here each case is its own test on a fresh page (the runner
// also started each case afresh: t11page, a new tab B, t25end).
for (const how of ["discard", "restore and send"]) {
	test(`Task 25 (005-05, second path): a kept message discarded, or restored and sent again, in tab A never comes back from tab B and cannot be sent twice (${how})`, mockChecks(
		`Task 25 (005-05, second path, ${how}): B showed the kept message, then drops it at A's ${how} ('Kept message ended in another tab', or A's new send 'Added to conversation'; Send on); B's save does not bring it back; after reloading both no tab keeps it or offers Restore to draft`), async ({ con, context, check }) => {
		const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
		const S = () => ev(h.T25_STATE);
		h.t25log(`second path (${how})`);
		await h.t11page();
		const b = await h.t25tab();
		try {
			await b.go(h.T25_URL); await h.t25ops(b);
			await h.t25front(null);
			await ev(`window.__mock.sendMode("queued")`);
			await h.t11type(`t25 ended by ${how}`); await h.t11submit();
			await p.until(S, (x) => x.send === "queued"); // (the runner's 900 ms)
			await ev(`window.__mock.withdrawQueued("ops")`);
			await ev(`(document.querySelector("#send-check").click(), true)`);
			await p.until(S, (x) => x.send === "withdrawn"); // (the runner's 1200 ms)
			// (the runner's 400 ms for B's storage event: polled on B's state)
			const b0 = await p.until(() => b.ev(h.T25_STATE), (x) => x.send === "withdrawn" && x.sent === `t25 ended by ${how}`);
			if (how === "discard") { await ev(`(document.querySelector("#sent-discard").click(), true)`); }
			else {
				await ev(`window.__mock.sendMode("ok")`);
				await ev(`(document.querySelector("#send-again").click(), true)`);
				await p.until(S, (x) => x.value === `t25 ended by ${how}`); // (the runner's 300 ms: the text is back in the field)
				await h.t11submit();
				await p.until(S, (x) => x.send === "accepted"); // (the runner's 1500 ms)
			}
			// (the runner's 500 + 400 ms for A's action and B's storage event: polled on B's state)
			const b1 = await p.until(() => b.ev(h.T25_STATE), (x) => x.sent === null && !x.again && x.line === (how === "discard" ? "Kept message ended in another tab" : "Added to conversation") && !x.sendOff);
			await h.t25type(b, `t25 b after ${how}`); await wait(1500); // MEASURES "does not bring it back": B's autosave has run (the runner's 1.5 s)
			const kept1 = await b.ev(h.T25_KEPT);
			await h.t25front(null); const sends = await h.t11sends(`t25 ended by ${how}`); // (A's mock log: read before the reload resets it)
			await h.t25reload(b);
			const a3 = await S(), b3 = await b.ev(h.T25_STATE), kept3 = await ev(h.T25_KEPT);
			check(`Task 25 (005-05, second path, ${how}): B showed the kept message, then drops it at A's ${how} ('Kept message ended in another tab', or A's new send 'Added to conversation'; Send on); B's save does not bring it back; after reloading both no tab keeps it or offers Restore to draft`,
				b0.send === "withdrawn" && b0.sent === `t25 ended by ${how}` && b1.sent === null && !b1.again && b1.line === (how === "discard" ? "Kept message ended in another tab" : "Added to conversation") && !b1.sendOff && kept1.length === 0 && kept3.length === 0
				&& [a3, b3].every((x) => x.sent === null && !x.again && x.send !== "withdrawn")
				&& sends.length === (how === "discard" ? 1 : 2) && (how === "discard" || sends[0].request_id !== sends[1].request_id),
				JSON.stringify({ b0, b1, kept1, kept3, a3, b3, sends }));
		} finally { await h.t25end(b); }
	});
}

test("Task 25 (005-05): two kept messages (one from each tab) show one at a time; the line counts the other; Discard ends only the one on show", mockChecks(
	"Task 25 (005-05): with two kept messages the oldest shows and the line says '1 more kept message'; Discard ends that one only, and the other shows next with Send still off"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const S = () => ev(h.T25_STATE);
	h.t25log("two kept messages");
	await h.t11page(); await wait(600); // MEASURES: t11page's pending 300 ms draft save has run before storage is written by hand
	const now = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${now}, kept: [
		{ id: "t25-k-a", rid: "t25-r-a", at: ${now - 2000}, text: "t25 first kept", ctx: [], why: "withdrawn" },
		{ id: "t25-k-b", rid: "t25-r-b", at: ${now - 1000}, text: "t25 second kept", ctx: [], why: "refused", note: "text is required" }] } })), true)`);
	await con.go(HASH); await h.t25ops(null);
	const s0 = await S();
	await ev(`(document.querySelector("#sent-discard").click(), true)`);
	const s1 = await p.read(500, S, (x) => x.send === "refused" && x.sent === "t25 second kept"); // (the runner's 500 ms)
	const kept1 = await p.until(() => ev(h.T25_KEPT), (k) => k.join() === "t25 second kept");
	check("Task 25 (005-05): with two kept messages the oldest shows and the line says '1 more kept message'; Discard ends that one only, and the other shows next with Send still off",
		s0.send === "withdrawn" && s0.sent === "t25 first kept" && s0.line === "Withdrawn before delivery · draft kept · 1 more kept message" && s0.sendOff
		&& s1.send === "refused" && s1.sent === "t25 second kept" && s1.line === "Not sent: text is required · draft kept" && s1.sendOff && s1.sendWhy === h.T25_WHY && kept1.join() === "t25 second kept",
		JSON.stringify({ s0, s1, kept1 }));
	await h.t25end(null);
});

test("Task 25 (005-05, review): Restore to draft ends the kept id in storage at the click (no save delay), and a kept copy of a send that was then delivered ends with it", mockChecks(
	"Task 25 (review): Restore to draft writes at once: the kept id (and its source request id) is ended in storage and no longer kept, the restored text stored with it",
	"Task 25 (review): once the send of request R is delivered, a kept copy of R ends (ended in storage), so it is never offered to send again"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const S = () => ev(h.T25_STATE);
	h.t25log("restore ends at once; delivered ends");
	// (a) Restore to draft: read storage in the SAME turn as the click: the kept id is ended there already, so another tab cannot
	// restore it too in the 300 ms before a debounced save.
	await h.t11page(); await wait(600); // MEASURES: t11page's pending 300 ms draft save has run before storage is written by hand
	const now = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${now}, kept: [{ id: "t25-k-r", rid: "t25-r-r", at: ${now - 1000}, text: "t25 restore at once", ctx: [], why: "withdrawn" }] } })), true)`);
	await con.go(HASH); await h.t25ops(null);
	const at = await ev(`(() => { document.querySelector("#send-again").click(); const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? {}; return { kept: (o.kept ?? []).map((k) => k.id), ended: o.ended ?? [], text: o.text ?? null }; })()`);
	check("Task 25 (review): Restore to draft writes at once: the kept id (and its source request id) is ended in storage and no longer kept, the restored text stored with it",
		at.kept.length === 0 && at.ended.includes("t25-k-r") && at.ended.includes("t25-r-r") && at.text === "t25 restore at once", JSON.stringify(at));
	await con.clearComposer(); await wait(400); // MEASURES: the clear's 300 ms draft save has run
	// (b) "Delivered": a kept copy of request R (another tab's refusal of a first attempt) beside the pending send R itself; R then
	// arrives (the post seam makes this tab's mock know R and places it; the stream's lookup settles it accepted): the kept copy ends.
	await h.t11page(); await wait(600); // MEASURES: as above
	const rid = "0000aaaa-0000-4000-8000-00000000d25d", n2 = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${n2}, pending: { request_id: "${rid}", text: "t25 delivered words", ctx: [], state: "unknown" },
		kept: [{ id: "t25-k-d", rid: "${rid}", at: ${n2 - 1000}, text: "t25 delivered words", ctx: [], why: "refused", note: "not signed in" }] } })), true)`);
	await con.go(HASH); await h.t25ops(null);
	const d0 = await S();
	await ev(`window.__mock.post("ops", "t25 delivered words", "${rid}")`);
	const d1 = await p.read(1500, S, (x) => x.send === "accepted" && x.sent === null && !x.again && !x.sendOff); // (the runner's 1500 ms)
	const st = await p.until(() => ev(`(() => { const o = JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops ?? {}; return { kept: (o.kept ?? []).map((k) => k.id), ended: o.ended ?? [] }; })()`),
		(x) => x.kept.length === 0 && x.ended.includes(rid));
	check("Task 25 (review): once the send of request R is delivered, a kept copy of R ends (ended in storage), so it is never offered to send again",
		d0.send === "unknown" && d1.send === "accepted" && d1.sent === null && !d1.again && !d1.sendOff && st.kept.length === 0 && st.ended.includes(rid), JSON.stringify({ d0, d1, st }));
	await h.t25end(null);
});
