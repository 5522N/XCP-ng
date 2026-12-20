// p4-t26.spec.mjs: ui-test.mjs lines 6393-6921: Task 26 (drafts across tabs say what was sent and lose nothing: Codex 007-01, 007-02,
// 007-03; rulings R7-A, R7-B, R7-C), the atlas-composer fix (ruling R8-B, and Up after this tab's own accepted send) and round 4 (the
// activity strip's throttle when its timer fires early). One test per old t3section, each on its own fresh page and context.
//
// Two REAL tabs as in Task 25 (h.t25tab: a second page of the test's context, the same storage as one Chrome profile); with
// sharedstore=1 both mocks share one request store (mock-api.js), so a second POST from tab B would be visible end to end.
//
// Waits: page loads use con.go's ready rule (tab B's b.go keeps the runner's 2500 ms, inside the shared helper). The waits inside each
// chain stay as the runner had them: they order cross-tab events (the 300 ms draft save, a storage event reaching the other tab, a
// send settling) that no single observable marks, and each composite check reads snapshots taken between them. Waits before a check
// that nothing happened ("Enter on B makes no POST", "it does not tick") measure that. Old section-end cleanups that only prepared the
// next section (t25end's reload, discarding parked entries, restoring mock state) are not needed on a fresh page; tab B is closed.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p4, T25_HASH, T26_HASH, T26_STATE, T26_STORED, t26fits, t26falseClaims } from "./p4-helpers.mjs";

test("Task 26 (007-01, R7-A rule 1): tab B's draft is UNCHANGED from what tab A sent: B's field clears, 'Sent from another tab', Enter on B sends nothing (shared store), Up recalls it", mockChecks(
	"Task 26 (007-01, unchanged): before any reload, tab B (which showed A's draft unchanged) clears its field and says 'Sent from another tab', the sent words in the line's description",
	"Task 26 (007-01, unchanged): Enter on B makes no POST: B's own log and the shared request store both still hold A's one send",
	"Task 26 (007-01, unchanged): 'Sent from another tab' is drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-01, unchanged): Up on B (its field cleared) still recalls the accepted instruction (R6-U: the last accepted)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	await h.t25type(null, "t26 stale text"); await wait(900);
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b);
		const b0 = await b.ev(T26_STATE);
		await h.t25front(null); await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(1600);
		await h.t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE), fit = await x.t26fit(b, "#send-line");
		const n0 = await b.ev(`window.__mock.sendLog.length`), sh0 = await b.ev(`window.__mock.sharedLog?.()?.length ?? -1`);
		await b.ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(b, "Enter"); await wait(800); // (measures: no POST follows)
		const n1 = await b.ev(`window.__mock.sendLog.length`), sh1 = await b.ev(`window.__mock.sharedLog?.()?.length ?? -1`), log = await b.ev(`(window.__mock.sharedLog?.() ?? []).map((x) => x.text)`);
		check("Task 26 (007-01, unchanged): before any reload, tab B (which showed A's draft unchanged) clears its field and says 'Sent from another tab', the sent words in the line's description",
			b0.value === "t26 stale text" && b1.value === "" && b1.chips.length === 0 && b1.line === "Sent from another tab" && /t26 stale text/.test(b1.desc) && /t26 stale text/.test(b1.sendDesc) && /had no edits of its own/.test(b1.desc) && !/held the same draft/.test(b1.desc) && !/Added to conversation/.test(b1.line ?? ""), JSON.stringify({ b0: b0.value, b1 }));
		check("Task 26 (007-01, unchanged): Enter on B makes no POST: B's own log and the shared request store both still hold A's one send",
			n1 === n0 && sh0 === 1 && sh1 === 1 && log.length === 1 && log[0] === "t26 stale text", JSON.stringify({ n0, n1, sh0, sh1, log }));
		check("Task 26 (007-01, unchanged): 'Sent from another tab' is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Sent from another tab$/), JSON.stringify(fit));
		await b.ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(b, "ArrowUp"); await wait(400);
		const b2 = await b.ev(T26_STATE);
		check("Task 26 (007-01, unchanged): Up on B (its field cleared) still recalls the accepted instruction (R6-U: the last accepted)", b1.value === "" && b2.value === "t26 stale text", JSON.stringify(b2));
	} finally { await b.close(); }
});

test("Task 26 fix round 1 (ruling T26-C1): tab B opened on A's PREFIX and never typed (a clean, inherited draft): A completes and sends; B clears with 'Sent from another tab', Enter sends nothing, Up recalls the sent words; control: B edits its prefix, B reads 'Not sent…'", mockChecks(
	"Task 26 fix round 1 (T26-C1): B, clean on A's prefix 't26 prefix', clears when A sends 't26 prefix completed': 'Sent from another tab' (the sent words in its description), Enter sends nothing (one POST in the shared store), Up recalls the SENT words",
	"Task 26 fix round 1 (T26-C1 control): B EDITED its prefix ('t26 prefix mine'): when A sends, B keeps it and reads 'Not sent. Another tab sent “…”', Send on"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	for (const edits of [false, true]) {
		await x.t26page();
		await h.t25type(null, "t26 prefix"); await wait(900);
		const b = await h.t25tab();
		try {
			await b.go(x.T26_URL); await h.t25ops(b);
			const b0 = await b.ev(T26_STATE);
			if (edits) { await h.t25type(b, " mine"); await wait(900); }
			await h.t25front(null); await h.t25type(null, " completed"); await wait(900);
			await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(1600);
			await h.t25front(b); await wait(300);
			const b1 = await b.ev(T26_STATE);
			if (!edits) {
				await b.ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(b, "Enter"); await wait(800); // (measures: no POST follows)
				const log = await b.ev(`(window.__mock.sharedLog?.() ?? []).map((x) => x.text)`);
				await x.t26key(b, "ArrowUp"); await wait(400);
				const b2 = await b.ev(T26_STATE);
				check("Task 26 fix round 1 (T26-C1): B, clean on A's prefix 't26 prefix', clears when A sends 't26 prefix completed': 'Sent from another tab' (the sent words in its description), Enter sends nothing (one POST in the shared store), Up recalls the SENT words",
					b0.value === "t26 prefix" && b1.value === "" && b1.line === "Sent from another tab" && /t26 prefix completed/.test(b1.desc) && /had no edits of its own/.test(b1.desc) && !/held the same draft/.test(b1.desc) && log.length === 1 && log[0] === "t26 prefix completed" && b2.value === "t26 prefix completed",
					JSON.stringify({ b0: b0.value, b1: { value: b1.value, line: b1.line, desc: b1.desc }, log, up: b2.value }));
			} else {
				check("Task 26 fix round 1 (T26-C1 control): B EDITED its prefix ('t26 prefix mine'): when A sends, B keeps it and reads 'Not sent. Another tab sent “…”', Send on",
					b1.value === "t26 prefix mine" && /^Not sent\. Another tab sent “/.test(b1.line ?? "") && !b1.sendOff, JSON.stringify({ b1: { value: b1.value, line: b1.line } }));
			}
		} finally { await b.close(); }
	}
});

test("Task 26 fix round 2: a clean tab cleared by another tab's send never lets its next edit overwrite its OWN draft still stored (it is parked, never lost)", mockChecks(
	"Task 26 fix round 2: after A (clean on its own stored 't26 own x') clears at B's send, A's next edit parks 't26 own x' as an unsent draft from another tab (or leaves it stored), never overwrites it"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b); // (B opens first: its revision is older than what A saves next)
		await h.t25front(null); await h.t25type(null, "t26 own x"); await wait(900);
		await con.go(T26_HASH); await h.t25ops(null); // (A reloads on its own saved draft: clean, at that revision)
		const a0 = await ev(T26_STATE);
		await h.t25front(b); await b.ev(`window.__mock.sendMode("ok")`); await h.t25type(b, "t26 b sends"); await x.t26key(b, "Enter"); await wait(1600); // (Enter inside 300 ms: B never saved)
		await h.t25front(null); await wait(300);
		const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED);
		await h.t25type(null, "t26 next"); await wait(900);
		const s2 = await ev(T26_STORED);
		const kept = (s2?.kept ?? []).filter((k) => k.why === "parked").map((k) => k.text);
		check("Task 26 fix round 2: after A (clean on its own stored 't26 own x') clears at B's send, A's next edit parks 't26 own x' as an unsent draft from another tab (or leaves it stored), never overwrites it",
			a0.value === "t26 own x" && s1?.text === "t26 own x" && a1.value === "" && (kept.includes("t26 own x") || s2?.text === "t26 own x"),
			JSON.stringify({ a0: a0.value, a1: { value: a1.value, line: a1.line }, s1: s1?.text, s2: s2 && { text: s2.text, kept } }));
	} finally { await b.close(); }
});

test("Task 26 fix round 1 (Minor 2): an OLDER send that settles late in this tab never speaks over the newer accepted send", mockChecks(
	"Task 26 fix round 1 (Minor 2): the older send settles (its submitted line goes) but the line never says 'Not sent' or 'Sent from another tab' about it, and the newer marker stands"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page(); await wait(500); // (the page's own due save runs first, so it cannot write over the draft set below)
	const r1 = crypto.randomUUID(), r2 = crypto.randomUUID(), now = Date.now();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: ${now}, pending: { request_id: "${r1}", text: "t26 old send", ctx: [], at: ${now - 60000}, state: "unknown" },
		accepted: { rid: "${r2}", at: ${now - 1000}, text: "t26 newer send", ctx: [], left: [] } } })), true)`);
	await con.go(T26_HASH); await h.t25ops(null);
	await h.t11type("t26 my own words"); await wait(900);
	await ev(`window.__mock.post("ops", "t26 old send", "${r1}")`); await wait(2000);
	const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED);
	check("Task 26 fix round 1 (Minor 2): the older send settles (its submitted line goes) but the line never says 'Not sent' or 'Sent from another tab' about it, and the newer marker stands",
		a1.sent === null && !/^Not sent|Sent from another tab/.test(a1.line ?? "") && a1.value === "t26 my own words" && s1?.accepted?.rid === r2,
		JSON.stringify({ a1: { sent: a1.sent, line: a1.line, value: a1.value }, acc: s1?.accepted?.rid, r2 }));
});

const R5_KINDS = ["t1a (unchanged draft)", "t5a (clean stale prefix)"];
test("Task 26 fix round 5 (Codex 008-01, ruling R8-A): after Up in a field settled by another tab's send, no surface still says Enter sends nothing; the line reads 'Recalled · Send sends it again' and one Enter sends the recalled words once, with a new request id", mockChecks(
	...R5_KINDS.flatMap((kind) => [`Task 26 fix round 5 (control, ${kind}): before Up the settled field keeps its guidance ('Sent from another tab', Enter sends nothing) and Enter makes no POST`,
		`Task 26 fix round 5 (${kind}): after Up the field holds the sent words, the line reads 'Recalled · Send sends it again', and none of the line, its title, its description or Send's description makes a false claim about what Send or Enter would do`,
		`Task 26 fix round 5 (${kind}): one Enter after Up sends the recalled words exactly once, with a request id different from A's`])), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	for (const kind of R5_KINDS) {
		await x.t26page();
		const words = kind.startsWith("t1a") ? "t26 r5 words" : "t26 r5 prefix fully typed";
		await h.t25type(null, kind.startsWith("t1a") ? words : "t26 r5 prefix"); await wait(900);
		const b = await h.t25tab();
		try {
			await b.go(x.T26_URL); await h.t25ops(b);
			if (!kind.startsWith("t1a")) { await h.t25front(null); await h.t25type(null, " fully typed"); await wait(900); }
			await h.t25front(null); await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(1600);
			await h.t25front(b); await wait(300);
			const s0 = await b.ev(T26_STATE);
			await b.ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(b, "Enter"); await wait(800); // (measures: no POST follows)
			const log0 = await b.ev(`window.__mock.sharedLog?.() ?? []`);
			check(`Task 26 fix round 5 (control, ${kind}): before Up the settled field keeps its guidance ('Sent from another tab', Enter sends nothing) and Enter makes no POST`,
				s0.value === "" && s0.line === "Sent from another tab" && /Enter sends nothing/.test(s0.desc) && log0.length === 1, JSON.stringify({ s0: { value: s0.value, line: s0.line, desc: s0.desc }, n: log0.length }));
			await x.t26key(b, "ArrowUp"); await wait(500);
			const s1 = await b.ev(T26_STATE);
			// (atlas-composer fix: widened from the old wording alone to any surface whose claim about what Send or Enter would do is
			// false for the field as it stands, t26falseClaims)
			const claims = t26falseClaims(s1);
			check(`Task 26 fix round 5 (${kind}): after Up the field holds the sent words, the line reads 'Recalled · Send sends it again', and none of the line, its title, its description or Send's description makes a false claim about what Send or Enter would do`,
				s1.value === words && s1.line === "Recalled · Send sends it again" && /send/i.test(s1.desc) && claims.length === 0 && !s1.sendOff, JSON.stringify({ s1: { value: s1.value, line: s1.line, title: s1.lineTitle, desc: s1.desc, sendDesc: s1.sendDesc }, claims }));
			await x.t26key(b, "Enter"); await wait(1500);
			const log1 = await b.ev(`window.__mock.sharedLog?.() ?? []`);
			check(`Task 26 fix round 5 (${kind}): one Enter after Up sends the recalled words exactly once, with a request id different from A's`,
				log1.length === 2 && log1[1].text === words && log1[1].request_id !== log1[0].request_id && log1[0].text === words, JSON.stringify(log1.map((x) => ({ text: x.text, rid: x.request_id }))));
		} finally { await b.close(); }
	}
});

// ---- ATLAS COMPOSER FIX (ruling R8-B, and Up after this tab's own accepted send) ------------------------------------------------------
// R8-B: a storage event drops a non-open conversation's in-memory draft (it is read from storage again on return) but used to keep its
// outcome, so after Up, a switch away, another tab clearing the stored draft and a switch back, an EMPTY field still read "Recalled ·
// Send sends it again". The outcome now goes with the draft, and the line never claims Send or Enter sends something over an empty field.
const R8B_KINDS = ["other tab's send, then Up", "own send, then Up", "other tab's send, no Up, then another tab types"];
test("atlas-composer fix (R8-B): Up, switch away, another tab clears or rewrites the stored draft, switch back: no stale outcome stands over the field and no surface makes a false claim about what Send or Enter would do", mockChecks(
	...R8B_KINDS.map((kind) => `atlas-composer fix (R8-B, ${kind}): switching back shows the stored field (${!kind.endsWith("types") ? "empty" : "another tab's words"}), no stale outcome line ('Recalled', 'Sent from another tab', 'Not sent', 'Added'), and no surface claims what Send or Enter would do falsely`)), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	for (const kind of R8B_KINDS) {
		await x.t26page();
		const words = `p2fix r8b ${kind.startsWith("own") ? "own" : kind.endsWith("types") ? "typed" : "other"}`;
		let b = null;
		try {
			if (kind.startsWith("own")) {
				await h.t25front(null); await ev(`window.__mock.sendMode("ok")`); await h.t25type(null, words); await h.t11submit(); await wait(1600);
				b = await h.t25tab(); await b.go(x.T26_URL); await h.t25ops(b);
			} else {
				await h.t25type(null, words); await wait(900);
				b = await h.t25tab(); await b.go(x.T26_URL); await h.t25ops(b);
				await h.t25front(b); await b.ev(`window.__mock.sendMode("ok")`); await b.ev(`(document.querySelector("#composer").requestSubmit(), true)`); await wait(1600);
			}
			await h.t25front(null); await wait(300);
			const upped = !kind.endsWith("types");
			if (upped) { await h.t24up(); await wait(900); } // (the recalled draft is saved 300 ms later)
			const a0 = await ev(T26_STATE);
			await x.p2fixOpen("long-run");
			await h.t25front(b); await x.p2fixStore(b, upped ? "" : "p2fix r8b b typed after"); await wait(500);
			await h.t25front(null); await h.t25ops(null); await wait(400);
			const a1 = await ev(T26_STATE), bad = t26falseClaims(a1);
			const want = upped ? "" : "p2fix r8b b typed after";
			check(`atlas-composer fix (R8-B, ${kind}): switching back shows the stored field (${upped ? "empty" : "another tab's words"}), no stale outcome line ('Recalled', 'Sent from another tab', 'Not sent', 'Added'), and no surface claims what Send or Enter would do falsely`,
				(upped ? a0.value === words && a0.line === "Recalled · Send sends it again" : a0.line === "Sent from another tab") && a1.value === want && a1.chips.length === 0
				&& !/Recalled|Sent from another tab|Not sent|Added to conversation/.test(a1.line ?? "") && bad.length === 0,
				JSON.stringify({ a0: { value: a0.value, line: a0.line }, a1: { value: a1.value, line: a1.line, title: a1.lineTitle, desc: a1.desc, sendDesc: a1.sendDesc }, bad }));
		} finally { if (b) await b.close(); }
	}
});

test("atlas-composer fix: Up after this tab's OWN accepted send reads 'Recalled · Send sends it again' on every surface (never 'Added to conversation'), one Enter sends once with a new request id; a plain send with no Up still reads 'Added to conversation'", mockChecks(
	"atlas-composer fix (d): a plain send with no Up reads 'Added to conversation' (line and title) over the emptied field",
	"atlas-composer fix (b): after this tab's own send, Up brings the words back and the line reads 'Recalled · Send sends it again'; its title, the line's description and Send's description carry the recalled wording; none says 'Added to conversation'",
	"atlas-composer fix (c): one Enter after that Up sends the recalled words exactly once, with a request id different from the first send's; the line then reads 'Added to conversation'"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	await h.t25front(null); await ev(`window.__mock.sendMode("ok")`);
	await h.t25type(null, "p2fix own plain"); await h.t11submit(); await wait(1600);
	const p0 = await ev(T26_STATE);
	check("atlas-composer fix (d): a plain send with no Up reads 'Added to conversation' (line and title) over the emptied field",
		p0.value === "" && p0.line === "Added to conversation" && p0.lineTitle === "Added to conversation" && t26falseClaims(p0).length === 0, JSON.stringify(p0));
	await h.t25type(null, "p2fix own recall"); await h.t11submit(); await wait(1600);
	const s0 = await ev(T26_STATE), log0 = await ev(`window.__mock.sharedLog?.() ?? []`);
	await h.t24up(); await wait(400);
	const s1 = await ev(T26_STATE), surfaces = [s1.line, s1.lineTitle, s1.desc, s1.sendDesc];
	const full = "Recalled into this field: Send (or Enter) sends these words again as a new message, with a new request";
	check("atlas-composer fix (b): after this tab's own send, Up brings the words back and the line reads 'Recalled · Send sends it again'; its title, the line's description and Send's description carry the recalled wording; none says 'Added to conversation'",
		s0.line === "Added to conversation" && s1.value === "p2fix own recall" && s1.line === "Recalled · Send sends it again" && s1.lineTitle === full && s1.desc.includes(full) && s1.sendDesc.includes(full)
		&& !surfaces.some((t) => /Added to conversation/.test(t ?? "")) && t26falseClaims(s1).length === 0 && !s1.sendOff,
		JSON.stringify({ s0: s0.line, s1: { value: s1.value, line: s1.line, title: s1.lineTitle, desc: s1.desc, sendDesc: s1.sendDesc, sendOff: s1.sendOff } }));
	await ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(null, "Enter"); await wait(1500);
	const log1 = await ev(`window.__mock.sharedLog?.() ?? []`), s2 = await ev(T26_STATE);
	check("atlas-composer fix (c): one Enter after that Up sends the recalled words exactly once, with a request id different from the first send's; the line then reads 'Added to conversation'",
		log0.length === 2 && log1.length === 3 && log1[2].text === "p2fix own recall" && log1[2].request_id !== log1[1].request_id && log1[1].text === "p2fix own recall" && s2.line === "Added to conversation",
		JSON.stringify({ log: log1.map((x) => ({ text: x.text, rid: x.request_id })), line: s2.line }));
});
// ---- ATLAS COMPOSER FIX END ---------------------------------------------------------------------------------------------------------

test("Task 26 (007-01 and 007-02, t4c): tab B EDITED the draft before A sent: B keeps it, 'Not sent. Another tab sent “…”' (never 'Added'), Send on; after both reload B's edit is still the draft; only B's deliberate send sends it", mockChecks(
	"Task 26 (007-01, edited): before any reload, B keeps its edited draft and says 'Not sent. Another tab sent “…”' (the accepted words in full in its description), never 'Added to conversation'; Send stays on",
	"Task 26 (007-02, edited): A's send did not clear the stored draft, which held B's different edit (A's field is empty, A's line 'Added to conversation')",
	"Task 26 (007-01, edited): the 'Not sent' line is drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-02, t4c): after both tabs reload, B's edit is the draft in both (nothing lost)",
	"Task 26 (007-01, edited): only B's deliberate send sends the extra words; the shared request store holds A's send and B's, once each"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	await h.t25type(null, "t26 shared base"); await wait(900);
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b);
		await h.t25type(b, " plus B's own edit"); await wait(900);
		const s0 = await ev(T26_STORED);
		await h.t25front(null); await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(1600);
		const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED);
		await h.t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE), fit = await x.t26fit(b, "#send-line");
		check("Task 26 (007-01, edited): before any reload, B keeps its edited draft and says 'Not sent. Another tab sent “…”' (the accepted words in full in its description), never 'Added to conversation'; Send stays on",
			s0?.text === "t26 shared base plus B's own edit" && b1.value === "t26 shared base plus B's own edit" && /^Not sent\. Another tab sent “/.test(b1.line ?? "") && /t26 shared base/.test(b1.desc) && /t26 shared base/.test(b1.sendDesc)
			&& !/Added to conversation/.test(`${b1.line} ${b1.desc}`) && b1.sendOff === false, JSON.stringify({ s0: s0?.text, b1 }));
		check("Task 26 (007-02, edited): A's send did not clear the stored draft, which held B's different edit (A's field is empty, A's line 'Added to conversation')",
			s1?.text === "t26 shared base plus B's own edit" && a1.value === "" && a1.line === "Added to conversation", JSON.stringify({ s1, a1 }));
		check("Task 26 (007-01, edited): the 'Not sent' line is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Not sent\. Another tab sent “/), JSON.stringify(fit));
		await x.t26reload(b);
		const a2 = await ev(T26_STATE), b2 = await b.ev(T26_STATE);
		check("Task 26 (007-02, t4c): after both tabs reload, B's edit is the draft in both (nothing lost)", a2.value === "t26 shared base plus B's own edit" && b2.value === "t26 shared base plus B's own edit", JSON.stringify({ a2: a2.value, b2: b2.value }));
		await h.t25front(b); await b.ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(b, "Enter"); await wait(1500);
		const log = await b.ev(`(window.__mock.sharedLog?.() ?? []).map((x) => x.text)`);
		check("Task 26 (007-01, edited): only B's deliberate send sends the extra words; the shared request store holds A's send and B's, once each",
			log.length === 2 && log[0] === "t26 shared base" && log[1] === "t26 shared base plus B's own edit", JSON.stringify(log));
	} finally { await b.close(); }
});

test("Task 26 (007-01 and 007-02): identical text with DIFFERENT chips is a different draft ('Not sent'); B's chips and guests left out survive A's send and both reloads", mockChecks(
	"Task 26 (007-01): B's draft has the same text but one chip fewer: B says 'Not sent. Another tab sent “t26 same words”', keeps its 19 chips and the guests left out, Send on",
	"Task 26 (007-01): 'Not sent…' with the draft's omission ('· 19 of 22 guests included') is drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-02): after both reload, B's draft is recoverable with its own chips (19, by uuid) and its omission state (3 guests left out)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	const g = (await h.t16rows()).filter((r) => r.uuid).slice(0, 23).map((r) => ({ uuid: r.uuid, name: r.name }));
	const ctx = g.slice(0, 20), left = g.slice(20);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t26 same words", ctx: ${JSON.stringify(ctx)}, left: ${JSON.stringify(left)}, at: Date.now(), rev: "t26-r0" } })), true)`);
	await con.go(T26_HASH); await h.t25ops(null);
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b);
		await h.t25front(b); await b.ev(`(document.querySelector("#composer-ctx .ctx-chip .ctx-x").click(), true)`); await wait(900);
		const s0 = await ev(T26_STORED);
		await h.t25front(null); await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(1800);
		await h.t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE);
		check("Task 26 (007-01): B's draft has the same text but one chip fewer: B says 'Not sent. Another tab sent “t26 same words”', keeps its 19 chips and the guests left out, Send on",
			s0?.ctx.length === 19 && b1.value === "t26 same words" && /^Not sent\. Another tab sent “/.test(b1.line ?? "") && !/Added/.test(b1.line ?? "") && b1.chips.length === 19 && /^Not included: /.test(b1.more ?? "") && !b1.sendOff,
			JSON.stringify({ s0: s0 && { ctx: s0.ctx.length, left: s0.left.length }, b1: { ...b1, chips: b1.chips.length } }));
		const fitC = await x.t26fit(b, "#send-line");
		check("Task 26 (007-01): 'Not sent…' with the draft's omission ('· 19 of 22 guests included') is drawn whole in at most two lines at the default dock and at 1440 x 920",
			t26fits(fitC, /^Not sent\. Another tab sent “.*” · 19 of 22 guests included$/), JSON.stringify(fitC));
		await x.t26reload(b);
		const a2 = await ev(T26_STATE), b2 = await b.ev(T26_STATE), s2 = await ev(T26_STORED);
		check("Task 26 (007-02): after both reload, B's draft is recoverable with its own chips (19, by uuid) and its omission state (3 guests left out)",
			b2.value === "t26 same words" && b2.chips.join() === ctx.slice(1).map((c) => c.uuid).join() && /^Not included: /.test(b2.more ?? "") && s2?.left.join() === left.map((c) => c.uuid).join() && a2.chips.length === 19,
			JSON.stringify({ b2: { value: b2.value, chips: b2.chips.length, more: b2.more }, s2: s2 && { ctx: s2.ctx.length, left: s2.left.length } }));
	} finally { await b.close(); }
});

test("Task 26 (007-02, t3b): A's Up over the draft B just restored parks B's restored text as 'Unsent draft from another tab'; after both reload it comes back with Restore to draft", mockChecks(
	"Task 26 (007-02, t3b): A's Up writes its recall, and B's restored text is kept as one parked entry (not lost); A says 'Another tab's draft kept as unsent'",
	"Task 26 (007-02): the parked-entry notice is drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-02): beside A's own draft the parked entry holds nothing off: Send is on; Restore to draft is off and says to send or clear this draft first (a real way out for this kind)",
	"Task 26 (007-02): beside a parked draft, 'Send or clear yours to restore it' (a draft here) and 'Unsent draft from another tab kept' (none) are each drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-02, t3b): after both reload, B shows the parked draft ('other tab'); with B's field cleared, Restore to draft brings 't26 restore me' back"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	await ev(`window.__mock.sendMode("ok")`); await h.t11type("t26 accepted baseline"); await h.t11submit(); await wait(1300);
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("t26 restore me"); await h.t11submit(); await wait(900);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b);
		await h.t25front(b); await b.ev(`(document.querySelector("#send-again").click(), true)`); await wait(700);
		const b0 = await b.ev(T26_STATE);
		await h.t25front(null); await wait(300);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await x.key("ArrowUp"); await wait(1000);
		const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED), fit = await x.t26fit(null, "#send-line");
		check("Task 26 (007-02, t3b): A's Up writes its recall, and B's restored text is kept as one parked entry (not lost); A says 'Another tab's draft kept as unsent'",
			b0.value === "t26 restore me" && a1.value === "t26 accepted baseline" && s1?.text === "t26 accepted baseline" && s1.kept.filter((k) => k.why === "parked").length === 1
			&& s1.kept.find((k) => k.why === "parked")?.text === "t26 restore me" && a1.line === "Another tab's draft kept as unsent" && a1.sent === "t26 restore me" && a1.sentState === "other tab",
			JSON.stringify({ b0: b0.value, a1, s1 }));
		check("Task 26 (007-02): the parked-entry notice is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Another tab's draft kept as unsent$/), JSON.stringify(fit));
		check("Task 26 (007-02): beside A's own draft the parked entry holds nothing off: Send is on; Restore to draft is off and says to send or clear this draft first (a real way out for this kind)",
			a1.sendOff === false && a1.againOff === true && /send or clear it first/.test(a1.againWhy), JSON.stringify(a1));
		await x.t26reload(b);
		const b2 = await b.ev(T26_STATE), fitO = await x.t26fit(b, "#send-line");
		await h.t25front(b); await x.t26set(b, ""); await wait(500);
		const fitI = await x.t26fit(b, "#send-line");
		check("Task 26 (007-02): beside a parked draft, 'Send or clear yours to restore it' (a draft here) and 'Unsent draft from another tab kept' (none) are each drawn whole in at most two lines at the default dock and at 1440 x 920",
			t26fits(fitO, /^Send or clear yours to restore it$/) && t26fits(fitI, /^Unsent draft from another tab kept$/), JSON.stringify({ fitO, fitI }));
		await b.ev(`(document.querySelector("#send-again").click(), true)`); await wait(700);
		const b3 = await b.ev(T26_STATE);
		check("Task 26 (007-02, t3b): after both reload, B shows the parked draft ('other tab'); with B's field cleared, Restore to draft brings 't26 restore me' back",
			b2.value === "t26 accepted baseline" && b2.sent === "t26 restore me" && b2.sentState === "other tab" && /Unsent draft from another tab/.test(b2.sentLabel ?? "") && b3.value === "t26 restore me" && b3.sent === null,
			JSON.stringify({ b2, b3 }));
	} finally { await b.close(); }
});

test("Task 26 (R7-A): this tab's own queued send, settled by another tab's lookup, still reads 'Added to conversation' here before any reload, and Up recalls it", mockChecks(
	"Task 26 (R7-A): A's own send, settled by B (B's lookup), reads 'Added to conversation' in A (its submitted line gone), never a blank line; Up in A recalls it"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await h.t11page(); // (each tab its own mock: tab B's post seam places the send in B's mock, so B's own lookup settles it)
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("t26 queued own"); await h.t11submit(); await wait(900);
	const rid = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`);
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		const b0 = await b.ev(T26_STATE);
		await h.t25front(b); await b.ev(`window.__mock.post("ops", "t26 queued own", ${JSON.stringify(rid)})`); await wait(2000);
		await h.t25front(null); await wait(300);
		const a1 = await ev(T26_STATE);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await x.key("ArrowUp"); await wait(400);
		const a2 = await ev(T26_STATE);
		check("Task 26 (R7-A): A's own send, settled by B (B's lookup), reads 'Added to conversation' in A (its submitted line gone), never a blank line; Up in A recalls it",
			typeof rid === "string" && (b0.send === "queued" || b0.send === "unknown") && a1.sent === null && a1.line === "Added to conversation" && a2.value === "t26 queued own", JSON.stringify({ rid, b0: b0.send, a1, a2: a2.value }));
	} finally { await b.close(); }
});

test("Task 26 (R7-A): 'Not sent. Another tab sent “…”' beside a parked draft (Restore to draft on show) still fits its two lines", mockChecks(
	"Task 26 (R7-A): with Restore to draft on show beside it, 'Not sent. Another tab sent “…”' is drawn whole in at most two lines at the default dock and at 1440 x 920"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t26 base words", ctx: [], at: Date.now(), rev: "t26-rn", kept: [{ id: "t26-pk-n", at: Date.now() - 5000, text: "t26 an older draft", ctx: [], why: "parked" }] } })), true)`);
	await con.go(T26_HASH); await h.t25ops(null);
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b);
		await h.t25type(b, " plus mine"); await wait(900);
		await h.t25front(null); await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(1600);
		await h.t25front(b); await wait(300);
		const b1 = await b.ev(T26_STATE), fit = await x.t26fit(b, "#send-line");
		check("Task 26 (R7-A): with Restore to draft on show beside it, 'Not sent. Another tab sent “…”' is drawn whole in at most two lines at the default dock and at 1440 x 920",
			b1.again && b1.value === "t26 base words plus mine" && t26fits(fit, /^Not sent\. Another tab sent “/), JSON.stringify({ b1: { line: b1.line, again: b1.again }, fit }));
	} finally { await b.close(); }
});

test("Task 26 (007-02): alternating saves in both tabs (7 saves) park each displaced draft exactly once; the kept cap is unharmed", mockChecks(
	"Task 26 (007-02): after 7 alternating saves of the same two drafts, exactly two parked entries: 't26 draft X two' and 't26 draft Y' (one per distinct displaced draft), nothing else kept",
	"Task 26 (007-02): once B sends 't26 draft Y', its parked copy ends (stored and in tab A); 't26 draft X two' stays kept"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	await h.t25type(null, "t26 draft X"); await wait(900);
	const b = await h.t25tab();
	try {
		await b.go(x.T26_URL); await h.t25ops(b);
		await h.t25front(null); await h.t25type(null, " two"); await wait(900); // (A changes the stored draft; B still shows the old one)
		await h.t25front(b); await x.t26set(b, "t26 draft Y"); await wait(900); // (B, stale: a conflict; X two is parked, Y written)
		const toggle = (t) => (t ? t.ev : ev)(`(() => { const p = document.querySelector("#prompt"); p.focus(); p.value += "!"; p.dispatchEvent(new Event("input")); p.value = p.value.slice(0, -1); p.dispatchEvent(new Event("input")); return true; })()`);
		for (let i = 0; i < 3; i++) { await h.t25front(null); await toggle(null); await wait(800); await h.t25front(b); await toggle(b); await wait(800); }
		const s = await ev(T26_STORED), parked = (s?.kept ?? []).filter((k) => k.why === "parked").map((k) => k.text);
		check("Task 26 (007-02): after 7 alternating saves of the same two drafts, exactly two parked entries: 't26 draft X two' and 't26 draft Y' (one per distinct displaced draft), nothing else kept",
			parked.length === 2 && parked.includes("t26 draft X two") && parked.includes("t26 draft Y") && s.kept.length === 2 && s.text === "t26 draft Y", JSON.stringify(s));
		// B sends its draft "t26 draft Y": the parked copy of that same instruction ends in every tab (never offered again: Restore
		// and Send would deliver it twice); the other parked draft stays.
		await h.t25front(b); await b.ev(`window.__mock.sendMode("ok")`); await b.ev(`(document.querySelector("#prompt").focus(), true)`); await x.t26key(b, "Enter"); await wait(1600);
		await h.t25front(null); await wait(300);
		const s2 = await ev(T26_STORED), a2 = await ev(T26_STATE), parked2 = (s2?.kept ?? []).filter((k) => k.why === "parked").map((k) => k.text);
		check("Task 26 (007-02): once B sends 't26 draft Y', its parked copy ends (stored and in tab A); 't26 draft X two' stays kept",
			parked2.length === 1 && parked2[0] === "t26 draft X two" && a2.sent === "t26 draft X two", JSON.stringify({ parked2, a2: { sent: a2.sent, line: a2.line } }));
	} finally { await b.close(); }
});

test("Task 26 (007-02): at the parking cap nothing is overwritten: 'Draft not saved: another tab changed it'; after a discard the next change parks and saves", mockChecks(
	"Task 26 (007-02, cap): with 10 drafts already parked, this tab does not overwrite the other tab's draft: the stored draft is unchanged, nothing more is parked, the line says 'Draft not saved: another tab changed it'",
	"Task 26 (007-02, cap): the conflict line is drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-02, cap): after one kept draft is discarded the next change parks the other tab's draft and saves this one (10 parked again)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	const parked = Array.from({ length: 10 }, (_, i) => ({ id: `t26-pk-${i}`, at: Date.now() - 10000 + i, text: `t26 parked ${i}`, ctx: [], why: "parked" }));
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t26 mine", ctx: [], at: Date.now(), rev: "t26-ra", kept: ${JSON.stringify(parked)} } })), true)`);
	await con.go(T26_HASH); await h.t25ops(null);
	// Another tab's write, as storage would hold it (same page: no storage event): the stored draft and its revision moved.
	await ev(`(() => { const all = JSON.parse(localStorage.getItem("vmh-drafts")); all.ops.text = "t26 moved by another tab"; all.ops.rev = "t26-rb"; localStorage.setItem("vmh-drafts", JSON.stringify(all)); return true; })()`);
	await h.t11type(" more"); await wait(900);
	const a1 = await ev(T26_STATE), s1 = await ev(T26_STORED), fit = await x.t26fit(null, "#send-line");
	check("Task 26 (007-02, cap): with 10 drafts already parked, this tab does not overwrite the other tab's draft: the stored draft is unchanged, nothing more is parked, the line says 'Draft not saved: another tab changed it'",
		s1?.text === "t26 moved by another tab" && s1.kept.length === 10 && a1.line === "Draft not saved: another tab changed it" && /discard a kept one/.test(a1.desc) && a1.value === "t26 mine more", JSON.stringify({ a1, s1: s1 && { text: s1.text, kept: s1.kept.length } }));
	check("Task 26 (007-02, cap): the conflict line is drawn whole in at most two lines at the default dock and at 1440 x 920", t26fits(fit, /^Draft not saved: another tab changed it$/), JSON.stringify(fit));
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(400);
	await h.t11type("!"); await wait(900);
	const s2 = await ev(T26_STORED);
	check("Task 26 (007-02, cap): after one kept draft is discarded the next change parks the other tab's draft and saves this one (10 parked again)",
		s2?.text === "t26 mine more!" && s2.kept.length === 10 && s2.kept.some((k) => k.text === "t26 moved by another tab"), JSON.stringify(s2 && { text: s2.text, kept: s2.kept.map((k) => k.text) }));
});

test("Task 26 (007-03, R7-B): Up from the transcript leaves a generated-looking first line out VISIBLY ('Left out: …', Put it back as plain text); structured recall is unchanged", mockChecks(
	"Task 26 (007-03): an authored quoted line, a real generated line, an authored uuid-bearing line and the first of two authored lines are each left out VISIBLY ('Left out: “…”', the whole line and 'the console may have written it' in its description); Put it back inserts the line as plain text at the top, no chip",
	"Task 26 (007-03): the left-out line is drawn whole in at most two lines at the default dock and at 1440 x 920",
	"Task 26 (007-03): Up of this page's own send (structured recall) names nothing as left out"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await x.t26page();
	const u = (await h.t16rows()).find((r) => r.name === "web-01")?.uuid ?? null;
	const cases = [["authored quoted line", 'About: "db-01"\nCheck it.', "Check it.", 'About: "db-01"'],
		["real generated line", `About: "web-01" (uuid ${u})\nrestart it`, "restart it", `About: "web-01" (uuid ${u})`],
		["authored uuid-bearing line", `About: web-01 (uuid ${u}) only\nhi`, "hi", `About: web-01 (uuid ${u}) only`],
		["two successive authored lines", 'About: "a"\nAbout: "b"\nthe words', 'About: "b"\nthe words', 'About: "a"']];
	const res = [];
	let n = 0, fit = null;
	for (const [name, text, typed, line] of cases) {
		await h.t24empty();
		await ev(`window.__mock.post("ops", ${JSON.stringify(text)}, "t26-tr-${++n}")`); await wait(2500);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await x.key("ArrowUp"); await wait(400);
		const s0 = await ev(T26_STATE);
		if (!fit) fit = await x.t26fit(null, "#recall-omit-text");
		await ev(`(document.querySelector("#recall-putback")?.click(), true)`); await wait(400);
		const s1 = await ev(T26_STATE);
		res.push({ name, ok: s0.value === typed && s0.chips.length === 0 && s0.omit?.startsWith("Left out: “") && s0.omitFull?.includes(line) && /the console may have written it/.test(s0.omitFull ?? "") && s0.putBack
			&& s1.value === `${line}\n${typed}` && s1.chips.length === 0 && s1.omit === null, s0: { value: s0.value, omit: s0.omit, full: s0.omitFull }, s1: { value: s1.value, chips: s1.chips.length } });
	}
	const bad = res.filter((r) => !r.ok);
	check("Task 26 (007-03): an authored quoted line, a real generated line, an authored uuid-bearing line and the first of two authored lines are each left out VISIBLY ('Left out: “…”', the whole line and 'the console may have written it' in its description); Put it back inserts the line as plain text at the top, no chip",
		res.length === 4 && bad.length === 0, JSON.stringify(bad.length ? bad : res.map((r) => r.name)));
	check("Task 26 (007-03): the left-out line is drawn whole in at most two lines at the default dock and at 1440 x 920", fit !== null && t26fits(fit, /^Left out: “About: /), JSON.stringify(fit));
	// Structured provenance (this page's own send with a chip): unchanged since b921373: nothing is named as left out.
	await h.t24empty(); await ev(`window.__mock.sendMode("ok")`);
	await h.t11type("t26 own words"); await h.t11submit(); await wait(1500);
	await ev(`(document.querySelector("#prompt").focus(), true)`); await x.key("ArrowUp"); await wait(400);
	const own = await ev(T26_STATE);
	check("Task 26 (007-03): Up of this page's own send (structured recall) names nothing as left out", own.value === "t26 own words" && own.omit === null, JSON.stringify(own));
});

test("Task 26 (R7-C): while approvals or delegations are unknown, cached plan and window cards show 'deadline recorded HH:MM' (no live countdown) and the plan footer is past tense; a good read puts both back", mockChecks(
	"Task 26 (R7-C): a cached plan card shows 'deadline recorded HH:MM' and 'was waiting for your decision at the last good read', no live countdown and no present tense; it does not tick",
	"Task 26 (R7-C): a cached window card shows 'deadline recorded HH:MM' instead of 'ends in …', and it does not tick",
	"Task 26 (R7-C): a good read puts the live countdowns and the present-tense footer back"), async ({ con, check }) => {
	const { ev, wait } = con;
	await con.go("#theme=atlas&tab=environment&dock=agent&running=0");
	await ev(`(window.__t26p = window.__mock.misc.approvals.pending, window.__t26w = window.__mock.misc.delegations, true)`);
	// (the words a card shows: hidden parts left out)
	const vis = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const walk = (n) => n.nodeType === 3 ? n.textContent : n.nodeType === 1 && !n.hidden ? [...n.childNodes].map(walk).join("") : ""; return walk(e); })()`);
	const PLAN = "#approvals > article.plan:not(.running):not(.window) > .row .hint", WIN = "#approvals article.plan.window > .row .hint";
	await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(700);
	const p0 = await vis(PLAN), w0 = await vis(WIN);
	await ev(`window.__mock.bodyGet("/api/approvals", { pending: [window.__t26p[0], null], recent: [], running: [] })`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(700);
	const p1 = await vis(PLAN);
	await ev(`window.__mock.bodyGet("/api/delegations", [...window.__t26w, {}])`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(700);
	const w1 = await vis(WIN);
	await wait(1300); // (measures: a live countdown would have ticked in 1.3 s; the cached cards must not)
	const p1b = await vis(PLAN), w1b = await vis(WIN);
	check("Task 26 (R7-C): a cached plan card shows 'deadline recorded HH:MM' and 'was waiting for your decision at the last good read', no live countdown and no present tense; it does not tick",
		/expires in/.test(p0 ?? "") && /deadline recorded \d\d:\d\d/.test(p1 ?? "") && /was waiting for your decision at the last good read/.test(p1 ?? "") && !/expires in|waits until you decide/.test(p1 ?? "") && p1b === p1,
		JSON.stringify({ p0, p1, p1b }));
	check("Task 26 (R7-C): a cached window card shows 'deadline recorded HH:MM' instead of 'ends in …', and it does not tick",
		/ends in/.test(w0 ?? "") && /deadline recorded \d\d:\d\d/.test(w1 ?? "") && !/ends in/.test(w1 ?? "") && w1b === w1, JSON.stringify({ w0, w1, w1b }));
	await ev(`window.__mock.bodyGet("/api/approvals")`); await ev(`window.__mock.bodyGet("/api/delegations")`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(800);
	const p2 = await vis(PLAN), w2 = await vis(WIN);
	check("Task 26 (R7-C): a good read puts the live countdowns and the present-tense footer back", /expires in/.test(p2 ?? "") && /waits until you decide/.test(p2 ?? "") && !/deadline recorded/.test(p2 ?? "") && /ends in/.test(w2 ?? ""), JSON.stringify({ p2, w2 }));
});

test("Task 26 (item 6): the shared request store is opt-in: without sharedstore=1 the mock keeps no shared log", mockChecks(
	"Task 26 (item 6): without the flag sharedLog() is null (every existing check runs against its own mock as before)"), async ({ con, check }) => {
	await con.go(T25_HASH);
	check("Task 26 (item 6): without the flag sharedLog() is null (every existing check runs against its own mock as before)", (await con.ev(`window.__mock.sharedLog?.()`)) === null);
});

// ---- ROUND 4: the activity strip's throttle holds when its timer fires early ---------------------------------------------------------
// activity.js paints the strip at most once per 250 ms with one timer. A timer can fire a fraction of a millisecond early measured by
// performance.now(); the callback must check the time again and wait for the rest, or a fifth paint lands inside one second. Deterministic:
// performance.now() is stubbed inside the page to read 300 ms early while the throttle's timer is due, so the timer fires "early"; no
// paint may happen then, and once the clock is true again the newest state is painted, once. (The in-page pauses MEASURE time: they stay.)
test("round 4: the activity strip's throttle timer, firing early by performance.now(), waits for the rest instead of painting; the newest state is still painted, once", mockChecks(
	"round 4: an early-firing throttle timer paints nothing; once the clock reaches the throttle's time the newest partial ('r4 two') is painted exactly once"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await con.go(T25_HASH); await h.t25ops(null); await wait(800);
	const r = await ev(`(async () => {
		const st = () => window.__mock.activityStats()?.paints ?? -1, real = performance.now.bind(performance), pause = (ms) => new Promise((res) => setTimeout(res, ms));
		let lag = 0;
		performance.now = () => real() - lag;
		try {
			window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "r4 one" }, { at: 40, busy: true, partial: "r4 two" }, { at: 1400, busy: false }]);
			await pause(120);
			const p1 = st(); lag = 300; // (the first event painted at once; the second waits on the timer, due about 250 ms after that paint)
			await pause(330);
			const p2 = st(); lag = 0; // (the timer fired while the clock read 300 ms early: no paint)
			await pause(500);
			return { p1, p2, p3: st(), text: document.querySelector("#act-partial")?.textContent ?? "" };
		} finally { delete performance.now; }
	})()`);
	await wait(1200); // (as the runner: the stream's last event, at 1.4 s, lands before the test ends)
	check("round 4: an early-firing throttle timer paints nothing; once the clock reaches the throttle's time the newest partial ('r4 two') is painted exactly once",
		r.p1 > 0 && r.p2 === r.p1 && r.p3 === r.p1 + 1 && /r4 two/.test(r.text), JSON.stringify(r));
});
