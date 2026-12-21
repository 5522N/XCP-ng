// p2-t11-drafts.spec.mjs: ui-test.mjs 3483-3755, Atlas phase 2 Task 11 (drafts and sends) and Task 18 (Codex H1, ST-7: a send
// settles ONLY on the entry its own request id maps to), and the composer's auto-grow. The composer keeps a draft per conversation
// in localStorage ("vmh-drafts"), saved 300 ms after input; a send clears the field at once and shows the submitted text read-only
// until it settles; a network failure leaves it "Delivery unknown · check status" with Check and Retry (the SAME request id).
// One test per old t3section; each starts from h.t11page() (drafts cleared, a fresh Atlas page, ops on show, composer empty).
// The waits here are placed against the mock's send modes ("slow" holds the POST about 3 s, postDelay, a stream dropped for a set
// time, queued/placed/withdrawn): each read samples the send at a known point of that script, so they stay as the old runner had
// them.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120 } from "./p2-helpers.mjs";

test("drafts: per conversation, across a reload", mockChecks("drafts: a typed draft survives a reload", "drafts: each conversation keeps its own draft"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { wait } = con;
	await h.t11page();
	await h.t11type("a draft to keep"); await wait(500); // measures: past the 300 ms draft save
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	const kept = await h.t11();
	check("drafts: a typed draft survives a reload", kept.value === "a draft to keep", JSON.stringify(kept));
	await h.t9open("triage");
	const triage0 = (await h.t11()).value;
	await h.t11type("the triage draft"); await wait(100); // switched away before the 300 ms save: the switch saves it
	await h.t9open("ops"); const ops1 = (await h.t11()).value;
	await h.t9open("triage"); const triage1 = (await h.t11()).value;
	check("drafts: each conversation keeps its own draft", triage0 === "" && ops1 === "a draft to keep" && triage1 === "the triage draft", JSON.stringify({ triage0, ops1, triage1 }));
});

test("drafts: storage failing (Review Focus 3)", mockChecks("drafts: storage failing shows 'draft not saved' and sending still works"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page();
	await ev(`window.__mock.storageFail(true)`);
	try {
		await h.t11type("words that cannot be stored"); await wait(500); // measures: past the 300 ms draft save (it fails)
		const s1 = await h.t11(), n0 = await ev(`window.__mock.sendLog.length`);
		await h.t11submit(); await wait(900);
		const s2 = await h.t11(), sent = await h.t11sends("words that cannot be stored");
		check("drafts: storage failing shows 'draft not saved' and sending still works",
			s1.draft === "draft not saved" && s1.value === "words that cannot be stored" && (await ev(`window.__mock.sendLog.length`)) === n0 + 1 && sent.length === 1 && s2.send === "accepted" && s2.value === "",
			JSON.stringify({ s1, s2, sent }));
	} finally { await ev(`window.__mock.storageFail(false)`); }
});

test("send: sending, accepted, unknown, Check and Retry", mockChecks(
	"send: at Send the field clears and the submitted text shows read-only ('sending', 'Sending…') until the POST succeeds; then 'Added to conversation'",
	"send: edits typed during an outstanding send are kept as the next draft",
	"send: a network failure shows 'Delivery unknown · check status' with Check and Retry; the text stays as the submitted line",
	"send: the stream delivering the user entry turns unknown into accepted by itself",
	"send: Check asks the agent for the send's own request id (GET …/requests/<id>) after a lost reply and marks it accepted",
	"send: Retry sends the SAME request_id (sendLog) and the conversation holds one user entry"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page();
	// sending → accepted (Task 22): the field clears at once; the submitted text shows read-only above it while the POST is out.
	await ev(`window.__mock.sendMode("slow")`);
	await h.t11type("a slow message"); await h.t11submit(); await wait(500);
	const s1 = await h.t11(); await wait(3500); const s2 = await h.t11();
	check("send: at Send the field clears and the submitted text shows read-only ('sending', 'Sending…') until the POST succeeds; then 'Added to conversation'",
		s1.value === "" && s1.sent === "a slow message" && s1.sentState === "sending" && s1.send === "sending" && s1.line === "Sending…" && !s1.check && !s1.retry
		&& s2.value === "" && s2.send === "accepted" && s2.sent === null && s2.line === "Added to conversation",
		JSON.stringify({ s1, s2 }));
	// Text typed while the send is out is the next draft, untouched when the send is accepted.
	await h.t11type("first part"); await h.t11submit(); await wait(400);
	await h.t11type("next thoughts"); await wait(3600);
	const e1 = await h.t11(), firstSent = await h.t11sends("first part");
	await ev(`window.__mock.sendMode("ok")`);
	check("send: edits typed during an outstanding send are kept as the next draft", e1.value === "next thoughts" && e1.send === "accepted" && firstSent.length === 1, JSON.stringify({ e1, firstSent }));
	await con.clearComposer();
	// A network failure: unknown, with Check and Retry; the text stays.
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("lost in the network"); await h.t11submit(); await wait(600);
	const u1 = await h.t11();
	check("send: a network failure shows 'Delivery unknown · check status' with Check and Retry; the text stays as the submitted line",
		u1.send === "unknown" && u1.line === "Delivery unknown · check status" && u1.check && u1.retry && u1.value === "" && u1.sent === "lost in the network" && u1.sentState === "unknown" && u1.errors === 0, JSON.stringify(u1));
	// The same request then arrives (posted by the mock with the SAME id): the stream's user entry settles it by itself.
	await ev(`window.__mock.sendMode("ok")`);
	const rid = (await h.t11sends("lost in the network"))[0]?.request_id ?? "";
	await ev(`window.__mock.post("ops", "lost in the network", ${JSON.stringify(rid)})`); await wait(900);
	const u2 = await h.t11();
	check("send: the stream delivering the user entry turns unknown into accepted by itself",
		/^[0-9a-f-]{36}$/.test(rid) && u2.send === "accepted" && u2.value === "" && !u2.check && !u2.retry && (await h.t11users("lost in the network")) === 1, JSON.stringify({ rid, u2 }));
	// A lost reply with the stream down: Check reads the entries after the send and finds the user entry.
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await ev(`(window.__mock.calls.length = 0, true)`);
	await h.t11type("check this one"); await h.t11submit(); await wait(700);
	const c1 = await h.t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const c2 = await h.t11(), read = await ev(`window.__mock.calls.some((c) => /^\\/api\\/conversations\\/ops\\/requests\\/[0-9a-f-]{36}$/.test(c.path))`);
	check("send: Check asks the agent for the send's own request id (GET …/requests/<id>) after a lost reply and marks it accepted", c1.send === "unknown" && c1.check && read && c2.send === "accepted" && c2.value === "" && !c2.check && !c2.retry, JSON.stringify({ c1, c2, read }));
	await wait(5500); // the stream comes back (and replays)
	// Retry: a lost reply again, then Retry with the SAME request id; the agent records one entry.
	await ev(`window.__mock.dropStream("ops", "transient", 4000)`); await wait(200);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await h.t11type("retry me"); await h.t11submit(); await wait(700);
	const r1 = await h.t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(900);
	const r2 = await h.t11(); await wait(4500);
	const sends = await h.t11sends("retry me"), users = await h.t11users("retry me");
	check("send: Retry sends the SAME request_id (sendLog) and the conversation holds one user entry",
		r1.send === "unknown" && r1.retry && r2.send === "accepted" && r2.value === "" && sends.length === 2 && sends[0].request_id && sends[0].request_id === sends[1].request_id && users === 1,
		JSON.stringify({ r1, r2, sends, users }));
});

test("send: switching conversation while unknown (Review Focus 4)", mockChecks(
	"send: switching conversation while unknown keeps Check and Retry with the conversation it was sent to",
	"composer: Up recalls the last sent message in an empty field",
	"composer: a read-only conversation disables the field with its line"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con);
	await h.t11page();
	await h.t9open("triage"); await h.t11type("triage words"); await h.t9open("ops");
	// The failure arrives AFTER the switch to triage (the POST is held 1.2 s): it belongs to ops, never to the view on show.
	await ev(`(window.__mock.postDelay(1200), window.__mock.sendMode("network"), true)`);
	await h.t11type("sent from ops"); await h.t11submit(); await wait(200);
	await h.t9open("triage", 300); await wait(1600);
	const onTriage = await h.t11();
	await ev(`(window.__mock.postDelay(0), window.__mock.sendMode("ok"), true)`);
	await h.t9open("ops");
	const onOps = await h.t11();
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(900);
	const done = await h.t11(), sends = await h.t11sends("sent from ops");
	check("send: switching conversation while unknown keeps Check and Retry with the conversation it was sent to",
		onTriage.conv === "triage" && onTriage.send === "idle" && !onTriage.check && !onTriage.retry && onTriage.value === "triage words" && onTriage.sent === null && onTriage.errors === 0
		&& onOps.send === "unknown" && onOps.check && onOps.retry && onOps.value === "" && onOps.sent === "sent from ops" && done.send === "accepted" && sends.length === 2 && sends.every((x) => x.conv === "ops" && x.request_id === sends[0].request_id),
		JSON.stringify({ onTriage, onOps, done, sends }));
	// Up in the empty field recalls the last message sent in this conversation.
	await con.clearComposer();
	await ev(`(document.querySelector("#prompt").focus(), true)`); await key("ArrowUp");
	const up = await h.t11();
	check("composer: Up recalls the last sent message in an empty field", up.value === "sent from ops" && up.conv === "ops", JSON.stringify(up));
	await con.clearComposer();
	// A read-only conversation: the field and the button are disabled, with its line; no send state of its own.
	await h.t9open("incident-guard-web-01-1");
	const ro = await h.t11();
	check("composer: a read-only conversation disables the field with its line",
		(await ev(`document.querySelector("#prompt").disabled && document.querySelector("#send").disabled`)) === true && /read-only/.test(await ev(`document.querySelector("#prompt").placeholder`)) && ro.send === "idle" && !ro.check && !ro.retry,
		JSON.stringify(ro));
});

// Fix round 1 (review Important 1), and since Task 18 by request id alone: an earlier message with the same text never settles a
// send, and two sends of the same text each need their own entry.
test("send: an earlier identical message never settles a send", mockChecks(
	"send: an older identical message present before the send does not settle a lost send",
	"send: two sends of the same text each need their own entry"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page();
	// (a) An older "continue" is already in lab-03-setup; the composer has seen nothing of that conversation yet when it sends (the
	// open, the text and the submit happen in one go, before the stream's backlog arrives), and the POST is lost.
	await ev(`window.__mock.post("lab-03-setup", "continue", "t11-older-continue")`); await wait(300);
	await ev(`window.__mock.sendMode("network")`);
	await ev(`(() => { document.querySelector('#conv-list button.conv[data-conv="lab-03-setup"], #conv-archived-list button.conv[data-conv="lab-03-setup"]').click(); const p = document.querySelector("#prompt"); p.value = "continue"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	await wait(1500); // the backlog (with the older "continue") has arrived
	const a1 = await h.t11();
	await ev(`(document.querySelector("#send-check")?.click(), true)`); await wait(900);
	const a2 = await h.t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry")?.click(), true)`); await wait(900);
	const a3 = await h.t11();
	check("send: an older identical message present before the send does not settle a lost send",
		a1.conv === "lab-03-setup" && a1.send === "unknown" && a1.sent === "continue" && a2.send === "unknown" && /^Not found/.test(a2.line ?? "") && a3.send === "accepted" && (await h.t11users("continue")) === 2,
		JSON.stringify({ a1, a2, a3, users: await h.t11users("continue") }));
	await h.t9open("ops"); await con.clearComposer();
	// (b) The first "yes again" is accepted by its 2xx while the stream is down (its entry not yet seen here); the second, the same
	// text, is lost. When the stream comes back with the first one's entry, that entry must not settle the second send.
	await ev(`window.__mock.dropStream("ops", "transient", 3500)`); await wait(200);
	await h.t11type("yes again"); await h.t11submit(); await wait(700);
	const b1 = await h.t11();
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("yes again"); await h.t11submit(); await wait(700);
	const b2 = await h.t11();
	await wait(3500); // the stream is back and has delivered the first entry
	const b3 = await h.t11();
	await ev(`(document.querySelector("#send-check")?.click(), true)`); await wait(900);
	const b4 = await h.t11();
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry")?.click(), true)`); await wait(1200);
	const b5 = await h.t11(), sends = await h.t11sends("yes again");
	check("send: two sends of the same text each need their own entry",
		b1.send === "accepted" && b2.send === "unknown" && b3.send === "unknown" && b3.sent === "yes again" && b4.send === "unknown" && /^Not found/.test(b4.line ?? "")
		&& b5.send === "accepted" && sends.length === 3 && sends[0].request_id !== sends[1].request_id && sends[1].request_id === sends[2].request_id && (await h.t11users("yes again")) === 2,
		JSON.stringify({ b1, b2, b3, b4, b5, sends, users: await h.t11users("yes again") }));
});

// ---- Task 18 (Codex H1, ST-7): a send settles ONLY on the entry its own request id maps to (ui-test.mjs 3659-3738) ------------
const t18uuid = (ev) => ev(`crypto.randomUUID()`);

test("Task 18: another client's identical message never settles this send (by request id, not text)", mockChecks(
	"Task 18: client A's lost send is NOT settled by client B's identical text (different request id); Check says not found; A's Retry with the same id settles A"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page();
	// Client A's send of "check again" is lost before the agent has it (nothing recorded): unknown.
	await ev(`window.__mock.sendMode("network")`);
	await h.t11type("check again"); await h.t11submit(); await wait(700);
	const a1 = await h.t11();
	await ev(`window.__mock.sendMode("ok")`);
	// Client B (another tab, the CLI, MCP agent_ask) sends the same words with its own request id; its entry reaches A's stream.
	const bId = await t18uuid(ev);
	await ev(`window.__mock.post("ops", "check again", ${JSON.stringify(bId)})`); await wait(1200); // measures: B's entry has reached A's stream (a "stays unknown" read)
	const a2 = await h.t11();
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const a3 = await h.t11();
	// A's Retry (the SAME request id) is A's own send: it settles A.
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const a4 = await h.t11(), sends = await h.t11sends("check again");
	check("Task 18: client A's lost send is NOT settled by client B's identical text (different request id); Check says not found; A's Retry with the same id settles A",
		a1.send === "unknown" && a2.send === "unknown" && a2.sent === "check again" && a2.check && a2.retry
		&& a3.send === "unknown" && /^Not found/.test(a3.line ?? "") && a4.send === "accepted" && a4.value === "" && a4.sent === null
		&& sends.length === 3 && sends[0].request_id === sends[2].request_id && sends[1].request_id === bId && sends[0].request_id !== bId && (await h.t11users("check again")) === 2,
		JSON.stringify({ a1, a2, a3, a4, sends }));
});

test("Task 18: a queued send stays queued until its own entry arrives", mockChecks(
	"Task 18: a queued send shows 'Queued by agent · awaiting placement' with Check (no Retry, Send off); another client's identical entry leaves it queued; Check says still queued; its own later entry settles it",
	"Task 18: a withdrawn send (ended before it was placed) reads 'Withdrawn before delivery · draft kept', keeps its text read-only and offers Restore to draft (Send itself off: T22-K)",
	"Task 18: a reload keeps a queued send queued, with the same request id and Check, Send off",
	"Task 18 follow-up: Check finding no record of a queued send makes it unknown with Retry; Retry with the same id settles it"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page();
	// The agent admits the send but the conversation is busy: queued, no entry yet.
	await ev(`window.__mock.sendMode("queued")`);
	await h.t11type("queued words"); await h.t11submit(); await wait(800);
	const q1 = await h.t11(), q1dis = await ev(`document.querySelector("#send").disabled`);
	await ev(`window.__mock.sendMode("ok")`);
	// Another client's identical text is placed at once; it must not settle the queued send.
	await ev(`window.__mock.post("ops", "queued words", ${JSON.stringify(await t18uuid(ev))})`); await wait(1200); // measures: a "stays queued" read
	const q2 = await h.t11();
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const q3 = await h.t11();
	// The busy run ends and the queued send is placed: its OWN entry arrives on the stream and settles it.
	await ev(`window.__mock.placeQueued("ops")`); await wait(1200);
	const q5 = await h.t11();
	check("Task 18: a queued send shows 'Queued by agent · awaiting placement' with Check (no Retry, Send off); another client's identical entry leaves it queued; Check says still queued; its own later entry settles it",
		q1.send === "queued" && q1.line === "Queued by agent · awaiting placement" && q1.check && !q1.retry && q1dis === true && q1.value === "" && q1.sent === "queued words" && q1.sentState === "queued"
		&& q2.send === "queued" && q2.sent === "queued words" && q3.send === "queued" && q3.line === "Still queued by agent · awaiting placement"
		&& q5.send === "accepted" && q5.value === "" && q5.sent === null && (await h.t11users("queued words")) === 2,
		JSON.stringify({ q1, q1dis, q2, q3, q5 }));
	await con.clearComposer();
	// Withdrawn: a queued send that ended before it was placed; the text is kept read-only and Send again is offered (Task 22).
	await ev(`window.__mock.sendMode("queued")`);
	await h.t11type("withdrawn words"); await h.t11submit(); await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`window.__mock.withdrawQueued("ops")`);
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const w = await h.t11(), wdis = await ev(`document.querySelector("#send").disabled`);
	check("Task 18: a withdrawn send (ended before it was placed) reads 'Withdrawn before delivery · draft kept', keeps its text read-only and offers Restore to draft (Send itself off: T22-K)",
		w.send === "withdrawn" && w.line === "Withdrawn before delivery · draft kept" && w.sent === "withdrawn words" && w.sentState === "withdrawn" && w.again && w.value === "" && !w.check && !w.retry && wdis === true /* (ruling T22-K: Send is off while a message is kept) */, JSON.stringify({ w, wdis }));
	await ev(`(document.querySelector("#send-again").click(), true)`); await wait(200);
	await con.clearComposer();
	// A reload keeps a queued send as queued (its request id and Check; never a new Send). (The mock-up's agent restarts with the
	// page, so this send is never placed.)
	await ev(`window.__mock.sendMode("queued")`);
	await h.t11type("queued across a reload"); await h.t11submit(); await wait(800);
	await ev(`window.__mock.sendMode("ok")`);
	const rid = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	await con.go("#theme=atlas&tab=fleet&dock=agent"); await h.t9ops();
	const r = await h.t11(), rid2 = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	check("Task 18: a reload keeps a queued send queued, with the same request id and Check, Send off",
		r.send === "queued" && r.value === "" && r.sent === "queued across a reload" && r.check && !r.retry && rid !== null && rid2 === rid && (await ev(`document.querySelector("#send").disabled`)) === true, JSON.stringify({ r, rid, rid2 }));
	// The mock-up's agent restarted with the page, so it no longer has this send (as after a reset agent volume): Check's "unknown"
	// makes the queued send unknown with Retry, and Retry (the same request id) settles it. Never a queued send with no way out.
	await ev(`(document.querySelector("#send-check").click(), true)`); await wait(900);
	const k = await h.t11();
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(1200);
	const k2 = await h.t11(), ksends = await h.t11sends("queued across a reload");
	check("Task 18 follow-up: Check finding no record of a queued send makes it unknown with Retry; Retry with the same id settles it",
		k.send === "unknown" && /^Not found/.test(k.line ?? "") && k.check && k.retry && k2.send === "accepted" && k2.value === ""
		&& ksends.length === 1 && ksends[0].request_id === rid, JSON.stringify({ k, k2, ksends })); // (the send log restarted with the page: only the Retry)
});

test("composer: auto-grow", mockChecks("composer: the field grows from 3 to 12 lines and no further; the activity strip stays 96 px and a following transcript stays at the bottom"), async ({ con, page, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	// (final review C5: the field never takes more than a quarter of the window's height, so the 3-to-12 lines are checked on a
	// window tall enough for 12; the cap itself is checked in "final review C5".)
	await page.setViewportSize({ width: 1440, height: 1300 });
	await h.t11page();
	const fill = (n) => ev(`(() => { const p = document.querySelector("#prompt"); p.value = Array.from({ length: ${n} }, (_, i) => "line " + i).join("\\n"); p.dispatchEvent(new Event("input")); return Math.round(p.getBoundingClientRect().height); })()`);
	await ev(`window.__mock.appendEntries("ops", 30)`); await wait(700);
	const h0 = await fill(0), h6 = await fill(6), h12 = await fill(12), h30 = await fill(30); await wait(300);
	const strip = await ev(`Math.round(document.querySelector("#activity").getBoundingClientRect().height)`), bottom = await h.t9atBottom();
	const lh = await ev(`parseFloat(getComputedStyle(document.querySelector("#prompt")).lineHeight)`);
	check("composer: the field grows from 3 to 12 lines and no further; the activity strip stays 96 px and a following transcript stays at the bottom",
		h6 > h0 && h12 > h6 && h30 === h12 && Math.abs((h12 - h0) - 9 * lh) <= 4 && strip === 96 && bottom, JSON.stringify({ h0, h6, h12, h30, lh, strip, bottom }));
});
