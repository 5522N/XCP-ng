// p3-t24.spec.mjs: ui-test.mjs 5674-5848, Task 24: guest context in the composer (Codex 005-03, 005-04, the rename to "Restore to
// draft", hypothesis 2). Up never recalls a generated About line; Edit and Restore to draft are off while the draft holds text or
// guests; a stored guest draft on a view that reads no fleet asks for its own read.
//
// One test per old t3section. The t24 helpers (lib/ui-helpers.mjs) keep their own fixed settles, as in the runner. Loads with
// fleetdelay keep the runner's settle and skip the ready rule: the state under test is the window while that read is held. Kept,
// commented: the "sends nothing" reads, the runner's 2 s between recall cases, and the 600 ms that outlasts a due draft save before
// storage is seeded by hand.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

const T24_WHY = (what) => `Edit and Restore to draft are off while the draft holds ${what}: clear the ${what === "text" ? "field" : "draft"}, or discard the kept message`;
const N4 = (name) => [
	`Task 24 (005-04 ${name}): with a guest chipped through Ask (no text), Edit and Restore to draft are both off, each described '${T24_WHY("guests")}'`,
	`Task 24 (005-04 ${name}): pressing it then (Enter and a click) changes nothing: the draft keeps the new guest's chip alone, the message stays kept`,
	`Task 24 (005-04 ${name}): with text and a guest, both say '${T24_WHY("text and guests")}'`,
	`Task 24 (005-04 ${name}): once the draft is cleared, it restores the kept message's own text and its own chip alone (never merged), and the kept message ends`];

test("Task 24 (005-03): Up never recalls a generated About line; this console's own send comes back with its chip, judged like any chip", mockChecks(
	"Task 24 (005-03 a): Up after the guest was replaced recalls the typed text alone (no 'About:', no uuid) and rebuilds the send's chip by its uuid, marked removed; Send is off",
	"Task 24 (005-03 a): Enter then sends nothing (the removed chip blocks it)",
	"Task 24 (005-03 b): with the new web-01 already chipped through Ask, Up leaves the occupied draft alone (field empty, the new guest's chip alone); Enter sends nothing and no send ever carried two About lines",
	"Task 24 (005-03 c): with no chips on the draft, Up then removing the recalled removed chip sends exactly the typed text (no About line, no obsolete uuid)",
	"Task 24 (005-03 d): a CLI or MCP message's About line is never recalled: Up gives its text alone, with no chip, and Enter sends that text alone",
	"Task 24 (005-03 e): recall seeded from a fresh view's backlog (as after a reload) is the text alone: no About line, no chip; Enter sends no obsolete uuid"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t24log("recall");
	await h.t11page();
	await ev(`window.__mock.sendMode("ok")`);
	const u = (await h.t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	await h.t24ask([u]);
	const sentText = await h.t20send("t24 recall me");
	await p.until(h.t11, (x) => x.send === "accepted"); // (the runner's 800 ms: the send settled)
	// The guest is replaced by a new one under the same name, and a fleet read lands.
	const u2 = await ev(`window.__mock.replaceVm(${JSON.stringify(u)})`);
	await h.t16wake(async () => (await h.t16rows()).some((r) => r.uuid === u2)); await wait(400); // (the runner's 400 ms: the read drawn)
	// (a) Up into the empty draft, then Enter.
	await h.t24empty(); await h.t24up();
	const a = await h.t24state(), n0 = await h.t24sends();
	await h.t24enter();
	const n1 = await h.t24sends();
	check("Task 24 (005-03 a): Up after the guest was replaced recalls the typed text alone (no 'About:', no uuid) and rebuilds the send's chip by its uuid, marked removed; Send is off",
		typeof sentText === "string" && sentText.startsWith(`About: "web-01" (uuid ${u})\n`) && a.value === "t24 recall me" && !a.value.includes("About:") && !a.value.includes(u)
		&& a.chips.length === 1 && a.chips[0].uuid === u && a.chips[0].mark === "removed" && a.sendOff === true, JSON.stringify({ sentText, a, u }));
	check("Task 24 (005-03 a): Enter then sends nothing (the removed chip blocks it)", n1 === n0, JSON.stringify({ n0, n1 }));
	// (b) The new web-01 chipped through Ask first (no typing), then Up: the draft is occupied, so Up recalls nothing into it.
	await h.t24empty(); await h.t24ask([u2]); await h.t24up();
	const b = await h.t24state();
	await h.t24enter();
	const n2 = await h.t24sends(), twoAbout = await ev(`window.__mock.sendLog.some((x) => (x.text.match(/^About: /gm) ?? []).length > 1)`);
	check("Task 24 (005-03 b): with the new web-01 already chipped through Ask, Up leaves the occupied draft alone (field empty, the new guest's chip alone); Enter sends nothing and no send ever carried two About lines",
		b.value === "" && b.chips.length === 1 && b.chips[0].uuid === u2 && n2 === n1 && twoAbout === false, JSON.stringify({ b, n1, n2, twoAbout }));
	// (c) No chips on the draft: Up, remove the recalled (removed) chip, Enter: exactly the typed text goes out.
	await h.t24empty(); await h.t24up();
	const c0 = await h.t24state();
	await ev(`(document.querySelector("#composer-ctx .ctx-chip .ctx-x")?.click(), true)`);
	await p.until(h.t24state, (x) => x.chips.length === 0 && x.sendOff === false); // (the runner's 300 ms)
	await h.t24enter();
	const c1 = { n: await p.until(h.t24sends, (n) => n === n2 + 1), last: await h.t24last() };
	check("Task 24 (005-03 c): with no chips on the draft, Up then removing the recalled removed chip sends exactly the typed text (no About line, no obsolete uuid)",
		c0.chips.length === 1 && c0.chips[0].mark === "removed" && c1.n === n2 + 1 && c1.last === "t24 recall me", JSON.stringify({ c0, c1 }));
	// (d) A message from another client (the CLI, MCP) arrives on the stream carrying an About line: Up recalls its text only.
	await wait(2000); await h.t24empty(); // (the runner's 2 s between cases: the last send settles and its line clears)
	await ev(`window.__mock.streamRun("ops", [{ at: 0, entries: [{ role: "user", text: ${JSON.stringify(`About: "web-01" (uuid ${u})\nt24 from the cli`)} }] }])`);
	await p.until(() => ev(`[...document.querySelectorAll("#transcript .msg.user .body")].some((b) => b.textContent.includes("t24 from the cli"))`), (v) => v === true); await wait(200); // (the runner's 900 ms: the entry landed)
	await h.t24up();
	const d = await h.t24state();
	await h.t24enter();
	const d1 = await h.t24last();
	check("Task 24 (005-03 d): a CLI or MCP message's About line is never recalled: Up gives its text alone, with no chip, and Enter sends that text alone",
		d.value === "t24 from the cli" && d.chips.length === 0 && d1 === "t24 from the cli", JSON.stringify({ d, d1 }));
	// (e) As after a reload: recall seeded from a fresh view's backlog (a conversation this page has not opened yet, whose last owner
	// message carries an About line naming the replaced guest's uuid).
	await wait(2000); await h.t24empty(); // (the runner's 2 s between cases)
	await ev(`window.__mock.streamRun("triage", [{ at: 0, entries: [{ role: "user", text: ${JSON.stringify(`About: "web-01" (uuid ${u})\nt24 from the backlog`)} }] }])`); await wait(400); // (the runner's 400 ms: the mock stores the entry)
	await h.t9open("triage", 1500); await h.t24empty(); await h.t24up();
	const e = await h.t24state();
	await h.t24enter();
	const e1 = await ev(`window.__mock.sendLog.at(-1) ?? null`);
	check("Task 24 (005-03 e): recall seeded from a fresh view's backlog (as after a reload) is the text alone: no About line, no chip; Enter sends no obsolete uuid",
		e.value === "t24 from the backlog" && e.chips.length === 0 && e1?.conv === "triage" && e1?.text === "t24 from the backlog", JSON.stringify({ e, e1 }));
});

test("Task 24 (005-04, rename): Edit and Restore to draft are off while the draft holds text or guests (one reason); on an empty draft each restores the kept message's own text and chip alone", mockChecks(
	...N4("edit"), ...N4("restore"),
	"Task 24 (rename): the button reads 'restore to draft'; on an empty draft it is on, its title and description 'Put the kept message back into the field; press Send to send it as a new request'",
	"Task 24 (005-04, 20 chips): with 20 guests chipped, Edit and Restore to draft are off with the reason, and pressing them leaves the 20 chips, no guest left out (no 'Not included: web-01'), the message kept",
	"Task 24 (005-04, 20 chips): cleared, Restore to draft brings back the kept guest alone (one chip, nothing left out)"), async ({ con, context, check }) => {
	test.setTimeout(120_000);
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	h.t24log("occupied");
	await h.t11page();
	const rows = await h.t16rows();
	const u = rows.find((x) => x.name === "web-01")?.uuid ?? null, w2 = rows.find((x) => x.name === "web-02")?.uuid ?? null;
	const seed = async () => {
		await wait(600); // (a save still due from the last edit lands first: the page's pagehide would write it over the seed)
		await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: Date.now(), kept: { text: 'About: "web-01" (uuid ${u})\\nt24 reboot it tonight', ctx: [{ uuid: ${JSON.stringify(u)}, name: "web-01" }], why: "withdrawn" } } })), true)`);
		await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops"); await h.t9ops();
	};
	// MEASURES "changes nothing": the Enter and the click each get the runner's 300 ms
	const press = async (sel) => { await ev(`(document.querySelector("${sel}").focus(), true)`); await p.key("Enter"); await wait(300); await ev(`(document.querySelector("${sel}").click(), true)`); await wait(300); };
	const res = {};
	for (const [name, sel] of [["edit", "#sent-edit"], ["restore", "#send-again"]]) {
		h.t24log(`occupied: ${name}`);
		await seed();
		const e0 = await h.t24state();
		await h.t24ask([w2]);
		const g = await h.t24state();
		await press(sel);
		const g1 = await h.t24state();
		await h.t11type("t24 typed");
		const tg = await p.read(400, h.t24state, (x) => x.edit.desc === T24_WHY("text and guests")); // (the runner's 400 ms)
		await h.t24empty();
		await ev(`(document.querySelector("${sel}").focus(), true)`); await p.key("Enter");
		res[name] = { e0, g, g1, tg, r: await p.read(400, h.t24state, (x) => x.value === "t24 reboot it tonight" && x.sent === null) }; // (the runner's 400 ms)
		await h.t24empty();
	}
	for (const [name, x] of Object.entries(res)) {
		check(`Task 24 (005-04 ${name}): with a guest chipped through Ask (no text), Edit and Restore to draft are both off, each described '${T24_WHY("guests")}'`,
			x.g.edit.off && x.g.again.off && x.g.edit.desc === T24_WHY("guests") && x.g.again.desc === T24_WHY("guests"), JSON.stringify(x.g));
		check(`Task 24 (005-04 ${name}): pressing it then (Enter and a click) changes nothing: the draft keeps the new guest's chip alone, the message stays kept`,
			x.g1.chips.length === 1 && x.g1.chips[0].uuid === w2 && x.g1.value === "" && x.g1.sent === "t24 reboot it tonight", JSON.stringify(x.g1));
		check(`Task 24 (005-04 ${name}): with text and a guest, both say '${T24_WHY("text and guests")}'`,
			x.tg.edit.off && x.tg.again.off && x.tg.edit.desc === T24_WHY("text and guests") && x.tg.again.desc === T24_WHY("text and guests"), JSON.stringify(x.tg));
		check(`Task 24 (005-04 ${name}): once the draft is cleared, it restores the kept message's own text and its own chip alone (never merged), and the kept message ends`,
			x.r.value === "t24 reboot it tonight" && x.r.chips.length === 1 && x.r.chips[0].uuid === u && x.r.more === null && x.r.sent === null, JSON.stringify(x.r));
	}
	const e0 = res.restore?.e0;
	check("Task 24 (rename): the button reads 'restore to draft'; on an empty draft it is on, its title and description 'Put the kept message back into the field; press Send to send it as a new request'",
		!!e0 && e0.again.shown && !e0.again.off && e0.again.text === "restore to draft" && e0.again.title === h.T24_WHAT && e0.again.desc === h.T24_WHAT && !e0.edit.off, JSON.stringify(e0));
	// At the cap: 20 other guests chipped; the kept guest must never land among the guests left out.
	h.t24log("occupied: 20 chips");
	await seed();
	const twenty = (await h.t16rows()).filter((x) => x.name !== "web-01").slice(0, 20).map((x) => x.uuid);
	await h.t24ask(twenty);
	const f0 = await h.t24state();
	await press("#sent-edit"); await press("#send-again");
	const f1 = await h.t24state();
	check("Task 24 (005-04, 20 chips): with 20 guests chipped, Edit and Restore to draft are off with the reason, and pressing them leaves the 20 chips, no guest left out (no 'Not included: web-01'), the message kept",
		f0.chips.length === 20 && f0.edit.off && f0.again.off && f0.again.desc === T24_WHY("guests") && f1.chips.length === 20 && !f1.chips.some((c) => c.uuid === u) && f1.more === null && f1.sent === "t24 reboot it tonight",
		JSON.stringify({ f0: { n: f0.chips.length, edit: f0.edit, again: f0.again }, f1: { n: f1.chips.length, more: f1.more, sent: f1.sent } }));
	await h.t24empty();
	await ev(`(document.querySelector("#send-again").focus(), true)`); await p.key("Enter");
	const f2 = await p.read(400, h.t24state, (x) => x.value === "t24 reboot it tonight"); // (the runner's 400 ms)
	check("Task 24 (005-04, 20 chips): cleared, Restore to draft brings back the kept guest alone (one chip, nothing left out)",
		f2.value === "t24 reboot it tonight" && f2.chips.length === 1 && f2.chips[0].uuid === u && f2.more === null, JSON.stringify(f2));
	await con.clearComposer();
});

test("Task 24 (hypothesis 2): a stored guest draft on a view that reads no fleet asks for its own read: 'checking guests…' while it is out, then removed; 'not checked' when it fails", mockChecks(
	"Task 24 (H2): opened on the host view with a stored chip, the composer's own fleet read is out: Send is off, described 'Send is off: checking guests…', and the line says 'checking guests…'",
	"Task 24 (H2): Enter while the guests are being checked sends nothing",
	"Task 24 (H2): once that one read answers, the chip says removed and blocks Send as today (one fleet read, none issued twice)",
	"Task 24 (H2): when the read fails the chip says 'not checked' (on screen and in its ×'s accessible name), Send stays on and its description says the guests could not be checked",
	"Task 24 (H2): with the read failed the send line says 'guests not checked: the fleet read failed', and Send's description names the failed read",
	"Task 24 (H2): sent unchecked, the guest's uuid still travels in the About line"), async ({ con, context, check }) => {
	const { ev, wait } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const rnd = crypto.randomUUID(); // (a guest the fixtures do not hold: destroyed since the draft was stored)
	const seedH2 = `(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "t24 h2 words", ctx: [{ name: "web-01", uuid: ${JSON.stringify(rnd)} }], at: Date.now() } })), true)`;
	h.t24log("h2: read held");
	await p.loaded(); // (storage needs a page: about:blank refuses it)
	await wait(600); await ev(seedH2); // (after any due save, which pagehide would write over the seed)
	// MEASURES: the state while the composer's own fleet read is held (4 s): read at the runner's 1.5 s, no ready wait
	await con.go("#theme=atlas&tab=host&dock=agent&conv=ops&fleetdelay=4000", { ready: false }); await wait(1500);
	const h0 = await h.t24state(), n0 = await h.t24sends();
	await h.t24enter();
	const n1 = await h.t24sends();
	await wait(4200); // MEASURES: the held read answers (4 s) and nothing issues a second one
	const h1 = { ...(await h.t24state()), reads: await ev(`window.__mock.apiCount("/api/view/vms")`) };
	check("Task 24 (H2): opened on the host view with a stored chip, the composer's own fleet read is out: Send is off, described 'Send is off: checking guests…', and the line says 'checking guests…'",
		h0.value === "t24 h2 words" && h0.chips.length === 1 && h0.chips[0].uuid === rnd && h0.sendOff === true && h0.sendWhy === "Send is off: checking guests…" && /checking guests…/.test(h0.line ?? ""), JSON.stringify(h0));
	check("Task 24 (H2): Enter while the guests are being checked sends nothing", n1 === n0, JSON.stringify({ n0, n1 }));
	check("Task 24 (H2): once that one read answers, the chip says removed and blocks Send as today (one fleet read, none issued twice)",
		h1.chips[0]?.mark === "removed" && h1.sendOff === true && /remove the chip marked removed/.test(h1.sendWhy) && h1.reads === 1, JSON.stringify(h1));
	h.t24log("h2: read failed");
	await ev(seedH2);
	// MEASURES: the failure is set inside the held read's 3 s (at the runner's 800 ms), then read after it answers (3.6 s)
	await con.go("#theme=atlas&tab=host&dock=agent&conv=ops&fleetdelay=3000", { ready: false }); await wait(800);
	await ev(`window.__mock.failGet("/api/view/vms", 502)`);
	await wait(3600);
	const f = await h.t24state();
	check("Task 24 (H2): when the read fails the chip says 'not checked' (on screen and in its ×'s accessible name), Send stays on and its description says the guests could not be checked",
		f.chips.length === 1 && f.chips[0].mark === "not checked" && / · not checked$/.test(f.chips[0].vis) && /not checked/.test(f.chips[0].x) && f.sendOff === false && /could not be checked/.test(f.sendWhy), JSON.stringify(f));
	// (final review 2, T2 and Task 24 Minor 4: the line itself, which names the failed read only because one failed)
	check("Task 24 (H2): with the read failed the send line says 'guests not checked: the fleet read failed', and Send's description names the failed read",
		/guests not checked: the fleet read failed/.test(f.line ?? "") && /\(the fleet read failed\)/.test(f.sendWhy), JSON.stringify({ line: f.line, why: f.sendWhy }));
	await h.t24enter();
	const sentF = await p.read(300, h.t24last, (t) => t === `About: "web-01" (uuid ${rnd})\nt24 h2 words`); // (the runner's 300 ms after t24enter's 700)
	check("Task 24 (H2): sent unchecked, the guest's uuid still travels in the About line", sentF === `About: "web-01" (uuid ${rnd})\nt24 h2 words`, JSON.stringify(sentF));
	await ev(`window.__mock.failGet("/api/view/vms", 0)`);
	await con.clearComposer();
});
