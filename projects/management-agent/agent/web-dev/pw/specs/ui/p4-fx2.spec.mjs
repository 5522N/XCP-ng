// p4-fx2.spec.mjs: ui-test.mjs lines 6127-6392, the second final review's fix wave (final2-fix-list.md: A1-A3, T1-T3, T5, T7,
// C1-C3, D1-D3). One test per old t3section, each on its own fresh page (a fresh context: empty storage, no earlier case's draft).
//
// Waits: page loads use con.go's ready rule in place of the runner's 2500/4500 ms. The waits INSIDE each chain stay as the runner had
// them: they order cross-tab and timer events that no single observable marks (the composer's 300 ms draft save, a queued send, a
// storage event reaching the other tab, a delayed read), and each composite check reads several snapshots taken between them, so a
// poll on one snapshot could not stand in for the order. Waits before a negative check ("Enter sends nothing") measure that nothing
// happened. The old section-end cleanups that only prepared the NEXT section (t25end's reload, restoring mock state) are not needed
// on a fresh page; a second tab is still closed.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p4, FX2_STORED, T25_HASH } from "./p4-helpers.mjs";

test("final review 2 (A1, ST-1): an untouched tab B that settles tab A's send never writes its stale field text over the stored draft", mockChecks(
	"final review 2 (A1): tab B, never typed in, settles A's send by its own lookup ('Sent from another tab', its unchanged field cleared: Task 26) and writes back the STORED (empty) text, not its stale field; a reload shows an empty field and Enter sends nothing"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), x = p4(con, h), { ev, wait } = con;
	await h.t11page();
	// A types; the 300 ms save stores it; B loads ops and shows that text in its field (B never types).
	await h.t25type(null, "fx2 a1 restart web-01"); await wait(900);
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		const b0 = await b.ev(h.T25_STATE);
		// A sends; the agent queues it (A settles later), so B adopts the pending send R from storage and keeps its own field text.
		await h.t25front(null);
		await ev(`window.__mock.sendMode("queued")`);
		await h.t11submit(); await wait(900);
		const rid = await ev(`JSON.parse(localStorage.getItem("vmh-drafts") ?? "{}").ops?.pending?.request_id ?? null`), s0 = await ev(FX2_STORED);
		await wait(400);
		const b1 = await b.ev(h.T25_STATE);
		// The entry reaches B's stream (B's own mock places R), so B's own lookup settles R: B's accept writes the draft.
		await b.ev(`window.__mock.post("ops", "fx2 a1 restart web-01", ${JSON.stringify(rid)})`); await wait(1800);
		const b2 = await b.ev(h.T25_STATE), s1 = await b.ev(FX2_STORED);
		// A fresh page (A reloaded): the field must be empty, with no send to make from the restored draft.
		await h.t25front(null); await con.go(T25_HASH); await h.t25ops(null);
		const a3 = await ev(h.T25_STATE), n0 = await ev(`window.__mock.sendLog.length`);
		await ev(`(document.querySelector("#prompt").focus(), true)`); await x.key("Enter"); await wait(600); // (measures: no send follows)
		const n1 = await ev(`window.__mock.sendLog.length`);
		// (Task 26, ruling R7-A rule 1, changed deliberately: B's field held exactly the instruction A sent, so B's own settlement now
		// clears it and says "Sent from another tab" (it said "Added to conversation" beside the stale field before))
		check("final review 2 (A1): tab B, never typed in, settles A's send by its own lookup ('Sent from another tab', its unchanged field cleared: Task 26) and writes back the STORED (empty) text, not its stale field; a reload shows an empty field and Enter sends nothing",
			// (b1: B shows A's send as queued, or as unknown when B took it while A's POST was still out: ST-7, outside this wave)
			b0.value === "fx2 a1 restart web-01" && typeof rid === "string" && s0?.text === "" && (b1.send === "queued" || b1.send === "unknown") && b2.line === "Sent from another tab" && b2.value === "" && s1?.text === "" && s1?.accepted === rid
			&& a3.value === "" && a3.sent === null && n1 === n0, JSON.stringify({ b0: b0.value, rid, s0, b1: b1.send, b2: b2.send, s1, a3, n0, n1 }));
	} finally { await b.close(); }
});

test("final review 2 (A2, ST-2): a parked tool's 'waiting' row follows the plans model when it changes with no live event", mockChecks(
	"final review 2 (A2): the waiting row reads the failed list first, then (no live event) 'waiting for your approval (reviews)' once the plans read answers with plans waiting"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await con.go("#theme=atlas&tab=fleet&dock=agent&running=0"); await h.t9ops();
	const row = () => ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent).join(" | ")`);
	// The plans read fails first, then the tool parks (one live event): the row says the list could not be read.
	await ev(`window.__mock.failApprovals(true)`); await ev(`window.__mock.reviewsRead().then(() => true, () => true)`); await wait(300);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }])`); await wait(900);
	const r0 = await row();
	// The read recovers with plans waiting; no live event follows (a parked tool sends none).
	await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(700);
	const r1 = await row(), pending = await ev(`window.__mock.misc.approvals.pending?.length ?? 0`);
	check("final review 2 (A2): the waiting row reads the failed list first, then (no live event) 'waiting for your approval (reviews)' once the plans read answers with plans waiting",
		/waiting \(the reviews list could not be read\)/.test(r0) && pending > 0 && /vm_clean_reboot · waiting for your approval \(reviews\)/.test(r1), JSON.stringify({ r0, r1, pending }));
});

test("final review 2 (A3, T3, T1): a kept message and a typed draft name the two ways out; Restore to draft looks off; Restore keeps an owner's own 'About:' line", mockChecks(
	"final review 2 (A3): with a kept message and typed text, the line, Send's and Edit's (and Restore to draft's) reasons all name clearing the field and discarding the kept message; none says 'send' or 'Edit' as a way out",
	"final review 2 (T3): Restore to draft, aria-disabled beside the typed draft, looks off like Edit (the muted colour, the default cursor)",
	"final review 2 (T1): Restore to draft gives back the owner's own text whole ('About: my notes' first), never the generated About line, with the kept guest's chip"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page(); await wait(600);
	const u = (await h.t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
	const own = `About: "web-01" (uuid ${u})\nAbout: my notes\nrestart it`;
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "", ctx: [], at: Date.now(), kept: [{ id: "fx2-k", rid: "fx2-r", at: Date.now() - 1000, text: ${JSON.stringify(own)}, ctx: [{ uuid: ${JSON.stringify(u)}, name: "web-01" }], why: "withdrawn" }] } })), true)`);
	await con.go(T25_HASH); await h.t25ops(null);
	await h.t11type("fx2 typed beside it"); await wait(400);
	const look = await ev(`(() => { const q = (s) => document.querySelector(s), desc = (b) => (b?.getAttribute("aria-describedby") ?? "").split(/\\s+/).filter(Boolean).map((i) => document.getElementById(i)?.textContent ?? "").join(" ").trim();
		const ag = q("#send-again"), ed = q("#sent-edit"), ca = getComputedStyle(ag), ce = getComputedStyle(ed), cs = getComputedStyle(q("#send-check"));
		return { line: q("#send-line").textContent, sendWhy: desc(q("#send")), editWhy: desc(ed), againWhy: desc(ag), againOff: ag.getAttribute("aria-disabled"), againColor: ca.color, editColor: ce.color, againCursor: ca.cursor }; })()`);
	check("final review 2 (A3): with a kept message and typed text, the line, Send's and Edit's (and Restore to draft's) reasons all name clearing the field and discarding the kept message; none says 'send' or 'Edit' as a way out",
		look.line === "Clear the field, or discard the kept one" && look.sendWhy === h.T25_WHY_TEXT
		&& look.editWhy === h.T24_WHY("text") && look.againWhy === h.T24_WHY("text") && ![look.line, look.sendWhy, look.editWhy].some((t) => /send or clear|Edit or discard/.test(t)), JSON.stringify(look));
	check("final review 2 (T3): Restore to draft, aria-disabled beside the typed draft, looks off like Edit (the muted colour, the default cursor)",
		look.againOff === "true" && look.againColor === look.editColor && look.againCursor === "default", JSON.stringify(look));
	// T1: clear the draft, then Restore to draft: the field takes the owner's own text whole, its first line "About: my notes" kept.
	await h.t24empty();
	await ev(`(document.querySelector("#send-again").click(), true)`); await wait(400);
	const r = await h.t24state();
	check("final review 2 (T1): Restore to draft gives back the owner's own text whole ('About: my notes' first), never the generated About line, with the kept guest's chip",
		r.value === "About: my notes\nrestart it" && r.chips.length === 1 && r.chips[0].uuid === u, JSON.stringify(r));
});

test("final review 2 (T2): a guest chip that no fleet read has judged, with none tried (the page hidden), never claims a failed read", mockChecks(
	"final review 2 (T2): no read tried (hidden) and none answered: the chip says 'not checked' and the line says 'guests not checked: no fleet read has answered yet', never 'the fleet read failed'"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	const rnd = crypto.randomUUID();
	// (the old section wrote storage on the page the section before it left open: a fresh test loads one first, the origin storage needs)
	await con.go(T25_HASH);
	await wait(600);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ triage: { text: "fx2 t2 words", ctx: [{ name: "web-01", uuid: ${JSON.stringify(rnd)} }], at: Date.now() } })), true)`);
	// The host view reads no fleet; the page is hidden before the draft opens, so the composer's own read is skipped (none tried).
	await con.go("#theme=atlas&tab=host&dock=agent&conv=ops"); await h.t9ops();
	await ev(`window.__mock.setHidden(true)`); await wait(200);
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150);
	await ev(`document.querySelector('#conv-list button.conv[data-conv="triage"]').click(), true`); await wait(900);
	const s = await h.t24state(), reads = await ev(`window.__mock.apiCount("/api/view/vms")`);
	check("final review 2 (T2): no read tried (hidden) and none answered: the chip says 'not checked' and the line says 'guests not checked: no fleet read has answered yet', never 'the fleet read failed'",
		reads === 0 && s.chips[0]?.mark === "not checked" && /guests not checked: no fleet read has answered yet/.test(s.line ?? "") && !/failed/.test(`${s.line} ${s.sendWhy}`), JSON.stringify({ s, reads }));
	await ev(`window.__mock.setHidden(false)`);
});

test("final review 2 (T5): a header popover that closes drops clampPopover's inline placement", mockChecks(
	"final review 2 (T5): the evidence panel (core.js disclosure) and the account menu (shell.js) carry clampPopover's placement while open and none once closed"), async ({ con, page, check }) => {
	const { ev, wait } = con;
	await page.setViewportSize({ width: 720, height: 460 }); // (the old Emulation.setDeviceMetricsOverride 720 x 460)
	await con.go(T25_HASH);
	const props = (sel) => ev(`(() => { const s = document.querySelector(${JSON.stringify(sel)}).style; return ["translate", "max-width", "min-width", "max-height", "overflow-y", "position", "top"].filter((p) => s.getPropertyValue(p) !== ""); })()`);
	const out = {};
	for (const [btn, panel] of [["#runtime-btn", "#evidence"], ["#account-btn", "#account-menu"]]) {
		await ev(`(document.querySelector(${JSON.stringify(btn)}).click(), true)`); await wait(300);
		const open = await props(panel);
		await ev(`(document.querySelector(${JSON.stringify(btn)}).click(), true)`); await wait(200);
		out[panel] = { open, closed: await props(panel), hidden: await ev(`document.querySelector(${JSON.stringify(panel)}).hidden`) };
	}
	check("final review 2 (T5): the evidence panel (core.js disclosure) and the account menu (shell.js) carry clampPopover's placement while open and none once closed",
		Object.values(out).every((x) => x.open.length > 0 && x.closed.length === 0 && x.hidden), JSON.stringify(out));
});

test("final review 2 (T7): the lock chip reads 'lock · …' while the first lock read is out, then the answer", mockChecks(
	"final review 2 (T7): before the first lock read answers the chip says 'lock · …' (not read yet), never free or unknown; then it shows the answer"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	// A measured wait, not the ready rule: the first lock read is held 6 s (lockdelay), and the "early" read must come while it is out,
	// 1.5 s after the load as the runner read it (the ready rule could wait for the held read itself).
	await con.go("#theme=atlas&tab=fleet&dock=agent&lockdelay=6000", { ready: false }); await wait(1500);
	const chip = () => ev(`(() => { const c = document.querySelector("#chip-lock"); return { text: c?.textContent ?? null, title: c?.title ?? null }; })()`);
	const early = await chip();
	const later = await h.t22until(async () => { const c = await chip(); return c.text !== "lock · …" ? c : null; }, 12000);
	await ev(`window.__mock.delayGet("/api/view/lock", 0)`);
	check("final review 2 (T7): before the first lock read answers the chip says 'lock · …' (not read yet), never free or unknown; then it shows the answer",
		early.text === "lock · …" && /not been read yet/.test(early.title ?? "") && later?.text === "lock · free", JSON.stringify({ early, later }));
});

test("final review 2 (C1, C2): format characters in a guest name and in the lock holder show as visible escapes, never applied", mockChecks(
	"final review 2 (C1): the chip shows the crafted name with its right-to-left override as a visible escape ('⟨U+202E⟩'), in its text, title and remove label, with no format character applied",
	"final review 2 (C2): the header's lock chip shows a holder's bidi control as a visible escape, in its text and title (the tray's cleaning)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	// (the crafted strings carry U+202E RIGHT-TO-LEFT OVERRIDE, written here as \u202E: the same characters as the old literals)
	const rnd = crypto.randomUUID(), crafted = `web\u202E10-bew" (uuid ${crypto.randomUUID()}), "x`;
	await con.go(T25_HASH); // (the origin storage needs; the old section wrote on the page the section before it left open)
	await wait(600);
	await ev(`(localStorage.setItem("vmh-drafts", JSON.stringify({ ops: { text: "fx2 c1", ctx: [{ name: ${JSON.stringify(crafted)}, uuid: ${JSON.stringify(rnd)} }], at: Date.now() } })), true)`);
	await con.go(T25_HASH); await h.t25ops(null);
	const c = await ev(`(() => { const n = document.querySelector("#composer-ctx .ctx-chip .ctx-name"); const x = document.querySelector("#composer-ctx .ctx-chip .ctx-x"); return { text: n?.textContent ?? null, title: n?.title ?? null, x: x?.getAttribute("aria-label") ?? null }; })()`);
	const cf = /\p{Cf}/u;
	check("final review 2 (C1): the chip shows the crafted name with its right-to-left override as a visible escape ('⟨U+202E⟩'), in its text, title and remove label, with no format character applied",
		c.text?.includes("⟨U+202E⟩") && !cf.test(c.text ?? "") && !cf.test(c.title ?? "") && !cf.test(c.x ?? ""), JSON.stringify(c));
	await con.clearComposer();
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: "fx2 patch \u202Eweb-01" } }, true)`); await ev(`window.__mock.readShared().then(() => true)`); await wait(400);
	const l = await ev(`(() => { const c = document.querySelector("#chip-lock"); return { text: c?.textContent ?? null, title: c?.title ?? null }; })()`);
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await ev(`window.__mock.readShared().then(() => true)`);
	check("final review 2 (C2): the header's lock chip shows a holder's bidi control as a visible escape, in its text and title (the tray's cleaning)",
		l.text === "lock · fx2 patch ⟨U+202E⟩web-01" && l.title === "lock held by fx2 patch ⟨U+202E⟩web-01", JSON.stringify(l));
});

test("final review 2 (C3): after a Retry's 401 the sign-in note is on screen at 1440 x 920 with the default dock, without hovering", mockChecks(
	"final review 2 (C3): the line leads with the outcome, then the sign-in note, and is drawn whole (no ellipsis, no clipped line) at 1440 x 920"), async ({ con, context, page, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await page.setViewportSize({ width: 1440, height: 920 }); // (the old Emulation.setDeviceMetricsOverride 1440 x 920)
	await h.t11page();
	await ev(`window.__mock.dropStream("ops", "transient", 6000)`); await wait(200);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await h.t11type("fx2 c3 words"); await h.t11submit(); await wait(700);
	await ev(`window.__mock.sendMode("unauthorised")`);
	await ev(`(document.querySelector("#send-retry").click(), true)`); await wait(700);
	const l = await ev(`(() => { const e = document.querySelector("#send-line"), r = e.getBoundingClientRect(); return { text: e.textContent, shown: e.getClientRects().length > 0, cutX: e.scrollWidth > e.clientWidth + 1, cutY: e.scrollHeight > e.clientHeight + 1, w: Math.round(r.width), h: Math.round(r.height), send: document.querySelector("#composer").dataset.send }; })()`);
	check("final review 2 (C3): the line leads with the outcome, then the sign-in note, and is drawn whole (no ellipsis, no clipped line) at 1440 x 920",
		l.send === "unknown" && /^Delivery unknown · /.test(l.text) && /sign in, then Check/.test(l.text) && l.shown && !l.cutX && !l.cutY, JSON.stringify(l));
});

// D1 runs two starting states in one page, as the old section did: "an empty tray" is reached from the first state by emptying the
// mock's lists in place (the read after it must restore every surface WITHOUT a reload, which is what the last check of each state
// asserts), so the loop is one chain.
const D1_STARTS = ["one plan and one window", "an empty tray"];
const D1_PLANS = ["pending [null]", "pending [{}]", "a mixed list"], D1_WINS = ["[null]", "a mixed list"];
const d1names = () => D1_STARTS.flatMap((start) => {
	const n = start === "an empty tray" ? 0 : 1;
	return [`final review 2 (D1, from ${start}): the starting state is read well`,
		...D1_PLANS.map((name) => `final review 2 (D1, from ${start}): approvals with ${name} → 'reviews · unknown', 'Could not read approvals (unreadable answer)', ${n ? "the card kept and marked from the last good read" : "no card"}, the scene unknown, never 0 or 'Nothing waits', no exception`),
		...D1_WINS.map((name) => `final review 2 (D1, from ${start}): delegations ${name} → 'window · unknown' (unreadable answer), ${n ? "the window card kept from the last good read" : "no window claimed"}, no exception`),
		`final review 2 (D1, from ${start}): a good read restores every surface without a reload (count, cards unmarked, window chip, scene)`];
});

test("final review 2 (D1, Codex 006-01): a plans or windows list holding an unusable member is a failed read on every surface; a good read restores them", mockChecks(...d1names()), async ({ con, context, problems, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await con.go("#theme=atlas&tab=environment&dock=agent&running=0");
	// (the old 4500 ms load also let the scene band mount: the checks read the broker label's accessible name, so wait for it)
	await h.t22until(() => ev(`!!document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label")`), 15000);
	const HH = "\\d\\d:\\d\\d";
	await ev(`(window.__fx2p = window.__mock.misc.approvals.pending, window.__fx2w = window.__mock.misc.delegations, true)`);
	const sceneLbl = () => ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`);
	for (const start of D1_STARTS) {
		if (start === "an empty tray") await ev(`(window.__mock.misc.approvals.pending = [], window.__mock.misc.delegations = [], true)`);
		await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(600);
		const s0 = { rev: await h.t23.revSay(), win: await h.t23.winSay() }, n = start === "an empty tray" ? 0 : 1;
		check(`final review 2 (D1, from ${start}): the starting state is read well`, s0.rev.btn === `reviews · ${n}` && s0.rev.cards.length === n, JSON.stringify(s0));
		for (const [name, body] of [["pending [null]", `{ pending: [null], recent: [], running: [] }`], ["pending [{}]", `{ pending: [{}], recent: [], running: [] }`],
			["a mixed list", `{ pending: [window.__fx2p[0], null], recent: [], running: [] }`]]) {
			const p0 = problems.length;
			await ev(`window.__mock.bodyGet("/api/approvals", ${body})`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(500);
			const s = await h.t23.revSay(), tray = await h.t23.trayText(), label = await sceneLbl();
			await ev(`window.__mock.bodyGet("/api/approvals")`);
			check(`final review 2 (D1, from ${start}): approvals with ${name} → 'reviews · unknown', 'Could not read approvals (unreadable answer)', ${n ? "the card kept and marked from the last good read" : "no card"}, the scene unknown, never 0 or 'Nothing waits', no exception`,
				s.btn === "reviews · unknown" && /Could not read approvals \(unreadable answer\)/.test(s.unread ?? "") && !s.empty && s.cards.length === n && (n === 0 || new RegExp(`last good read ${HH}`).test(s.cards[0]))
				&& !/Nothing waits|reviews · 0|undefined/.test(`${tray}${s.btn}${s.strip}`) && new RegExp(`plans waiting for your approval: unknown, last good ${n} at ${HH}`).test(label ?? "") && problems.length === p0,
				JSON.stringify({ s, label, errs: problems.slice(p0) }));
		}
		for (const [name, body] of [["[null]", `[null]`], ["a mixed list", `[...window.__fx2w, {}]`]]) {
			const p0 = problems.length;
			await ev(`window.__mock.bodyGet("/api/delegations", ${body})`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(500);
			const s = await h.t23.winSay();
			await ev(`window.__mock.bodyGet("/api/delegations")`);
			check(`final review 2 (D1, from ${start}): delegations ${name} → 'window · unknown' (unreadable answer), ${n ? "the window card kept from the last good read" : "no window claimed"}, no exception`,
				s.chip === "window · unknown" && /unreadable answer/.test(s.title ?? "") && /Could not read delegations \(unreadable answer\)/.test(s.unread ?? "") && !s.empty
				&& (n === 0 ? s.card === null : new RegExp(`open at the last good read ${HH}`).test(s.card ?? "")) && problems.length === p0, JSON.stringify({ s, errs: problems.slice(p0) }));
		}
		await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(600);
		const back = { rev: await h.t23.revSay(), win: await h.t23.winSay(), label: await sceneLbl() };
		check(`final review 2 (D1, from ${start}): a good read restores every surface without a reload (count, cards unmarked, window chip, scene)`,
			back.rev.btn === `reviews · ${n}` && back.rev.cards.length === n && !back.rev.cards.some((c) => /last good/.test(c)) && !/Could not read/.test(back.rev.unread ?? "")
			&& (n === 0 || (back.win.chip === "window · 1" && !/last good/.test(back.win.card ?? ""))) && !/unknown/.test(back.label ?? ""), JSON.stringify(back));
	}
});

test("final review 2 (D2, Codex 006-02): the owner's own 'About: …' lines come back exactly by Up, Edit and Restore to draft, with no chips or one; the generated line never", mockChecks(
	"final review 2 (D2): in all 12 cases (one or two typed 'About:' lines; no chips or one; Up, Edit, Restore to draft) the field gets exactly the owner's text, the chip comes back alone, no uuid enters the field, and the restored Send's body equals the original"), async ({ con, context, check }) => {
	test.setTimeout(240_000); // (12 cases, each a fresh page and the runner's send timings)
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	const T1 = "About: web-01 only\nCheck the failed service.", T2 = "About: web-01 only\nAbout: and db-01\nCheck the failed service.";
	const res = [];
	for (const [tn, text] of [["one About line", T1], ["two About lines", T2]]) for (const chips of [false, true]) for (const path of ["Up", "Edit", "Restore to draft"]) {
		await h.t11page();
		const u = (await h.t16rows()).find((x) => x.name === "web-01")?.uuid ?? null;
		if (chips) await h.t24ask([u]);
		await ev(`window.__mock.sendMode(${JSON.stringify(path === "Up" ? "ok" : "queued")})`);
		await ev(`(() => { const p = document.querySelector("#prompt"); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event("input")); return true; })()`);
		await h.t11submit(); await wait(1000);
		if (path === "Up") { await wait(600); await h.t24up(); }
		else {
			await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
			await ev(`(document.querySelector(${JSON.stringify(path === "Edit" ? "#sent-edit" : "#send-again")}).click(), true)`); await wait(400);
		}
		const st = await h.t24state();
		let body = null;
		if (path === "Restore to draft") { await ev(`window.__mock.sendMode("ok")`); await h.t11submit(); await wait(900); body = await h.t24last(); }
		const want = chips ? `About: "web-01" (uuid ${u})\n${text}` : text;
		res.push({ case: `${tn}, ${chips ? "one chip" : "no chips"}, ${path}`, ok: st.value === text && st.chips.length === (chips ? 1 : 0) && (!chips || st.chips[0].uuid === u) && !st.value.includes(u ?? "-") && (body === null || body === want), value: st.value, chips: st.chips.length, body });
	}
	const bad = res.filter((r) => !r.ok);
	check("final review 2 (D2): in all 12 cases (one or two typed 'About:' lines; no chips or one; Up, Edit, Restore to draft) the field gets exactly the owner's text, the chip comes back alone, no uuid enters the field, and the restored Send's body equals the original",
		res.length === 12 && bad.length === 0, JSON.stringify(bad.length ? bad : res.map((r) => r.case)));
});

test("final review 2 (D3, Codex 006-03): Up recalls the last ACCEPTED instruction, never a withdrawn, kept, discarded or another tab's restored attempt", mockChecks(
	"final review 2 (D3): with the attempt kept, Up gives the last accepted instruction (no second copy of the kept one); after Discard, Up still gives the accepted one, never the discarded attempt",
	"final review 2 (D3): after tab B restores A's withdrawn attempt (ended in A: 'Kept message ended in another tab'), Up in A gives A's last accepted instruction, not the attempt"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await h.t11page();
	await ev(`window.__mock.sendMode("ok")`); await h.t11type("fx2 d3 accepted"); await h.t11submit(); await wait(1300);
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("fx2 d3 attempt"); await h.t11submit(); await wait(900);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	await h.t24up();
	const kept = await h.t24state();
	await h.t24empty();
	await ev(`(document.querySelector("#sent-discard").click(), true)`); await wait(400);
	await h.t24up();
	const disc = await h.t24state();
	check("final review 2 (D3): with the attempt kept, Up gives the last accepted instruction (no second copy of the kept one); after Discard, Up still gives the accepted one, never the discarded attempt",
		kept.sent === "fx2 d3 attempt" && kept.value === "fx2 d3 accepted" && disc.sent === null && disc.value === "fx2 d3 accepted", JSON.stringify({ kept, disc }));
	await h.t24empty();
	// Tab B restores A's withdrawn attempt: A's Up still gives its last accepted instruction.
	await h.t11page();
	await ev(`window.__mock.sendMode("ok")`); await h.t11type("fx2 d3b accepted"); await h.t11submit(); await wait(1300);
	await ev(`window.__mock.sendMode("queued")`); await h.t11type("fx2 d3b attempt"); await h.t11submit(); await wait(900);
	await ev(`window.__mock.withdrawQueued("ops")`); await ev(`(document.querySelector("#send-check").click(), true)`); await wait(1000);
	const b = await h.t25tab();
	try {
		await b.go(h.T25_URL); await h.t25ops(b);
		const b0 = await b.ev(h.T25_STATE);
		await h.t25front(b); await b.ev(`(document.querySelector("#send-again").click(), true)`); await wait(600);
		await h.t25front(null); await wait(400);
		const a0 = await ev(h.T25_STATE);
		await h.t24up();
		const a1 = await h.t24state();
		check("final review 2 (D3): after tab B restores A's withdrawn attempt (ended in A: 'Kept message ended in another tab'), Up in A gives A's last accepted instruction, not the attempt",
			b0.sent === "fx2 d3b attempt" && a0.sent === null && a1.value === "fx2 d3b accepted", JSON.stringify({ b0: b0.sent, a0, a1 }));
	} finally { await b.close(); }
});
