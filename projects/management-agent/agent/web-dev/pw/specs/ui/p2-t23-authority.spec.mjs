// p2-t23-authority.spec.mjs: ui-test.mjs 3036-3303, Atlas Task 23 (authority answers you can trust: Codex 005-01, 005-02, 005-06,
// hypothesis 3), final review A3/A5/A7 and A4 (the agent's waits, the window chip, a new stream's state, +N's severity and focus),
// and final review B1 (a uuid that no longer resolves is never looked up by name). One test per old t3section; each loads its own
// page. The loops' check names carry the loop's value (`${name}`, `${src}`): the arrays and name templates below are the old ones,
// used for the declarations AND the checks, so the two cannot drift apart.
// The waits are placed against the mock's seams (a held read, a scripted answer order, an awaited reviewsRead/readShared): each
// out-of-order case depends on when each read lands, so they stay as the old runner had them.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120, chipsRead, netQuiet } from "./p2-helpers.mjs";

const ENV0 = "#theme=atlas&tab=environment&dock=agent&running=0";

const LOCK_BAD = [["{}", {}], ["null", null], ["held as a string", { held: "false", patch_run: false }], ["held missing", { patch_run: false }]];
const APPR_BAD = [["{}", {}], ["null", null], ["pending as an object", { pending: {}, recent: [], running: [] }], ["pending null", { pending: null, recent: [], running: [] }]];
const DELEG_BAD = [["{}", {}], ["null", null], ["a wrapped list", { windows: [] }], ["a string", "none"]];
const lockName = (name) => `Task 23: a lock answer of ${name} → header 'lock · unknown' (reason 'unreadable answer'), evidence unknown, scene label and broker card unknown (last good held), padlock unknown, the control flow stops; never free`;
const apprName = (name) => `Task 23: an approvals answer of ${name} → 'reviews · unknown', 'Could not read approvals (unreadable answer)', the card kept and marked from the last good read, no 'Nothing waits', no exception`;
const delegName = (name) => `Task 23: a delegations answer of ${name} → 'window · unknown' (unreadable answer), the window card kept from the last good read, no 'Nothing waits'`;
const COLD = [["lock", "/api/view/lock", {}], ["approvals", "/api/approvals", { pending: null }], ["delegations", "/api/delegations", {}]];
const coldName = (src, body) => `Task 23: cold start with ${src} answering ${JSON.stringify(body)} → unknown (never read), never free, 0 or none; no 'Nothing waits'`;

test("Task 23: an answer of the wrong shape is a failed read on every surface (005-01)", mockChecks(
	"Task 23: the starting state is read well (lock held by t23 holder, one plan waiting, one window open)",
	...LOCK_BAD.map(([n]) => lockName(n)), ...APPR_BAD.map(([n]) => apprName(n)), ...DELEG_BAD.map(([n]) => delegName(n)),
	"Task 23: after good reads again every surface is current (held, one plan with no marker, one window)"), async ({ con, context, check, problems }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, t23 = h.t23;
	await con.go(ENV0);
	await chipsRead(con); // (the old 4.5 s settle: the first reads have landed before the seams are set)
	const HH = "\\d\\d:\\d\\d";
	// A held lock, one pending plan and one open window, all read well.
	await ev(`(window.__mock.misc.lock = { held: true, patch_run: false, info: { holder: "t23 holder" } }, true)`);
	await ev(`window.__mock.readShared().then(() => true)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(700);
	const base = { lock: await t23.lockSay(), rev: await t23.revSay(), win: await t23.winSay() };
	check("Task 23: the starting state is read well (lock held by t23 holder, one plan waiting, one window open)",
		base.lock.chip === "lock · t23 holder" && base.lock.flow === true && base.rev.btn === "reviews · 1" && base.rev.cards.length === 1 && base.win.chip === "window · 1", JSON.stringify(base));
	// The lock fed each bad shape: unknown everywhere (last good held), never free, with the reason.
	for (const [name, body] of LOCK_BAD) {
		await ev(`window.__mock.bodyGet("/api/view/lock", ${JSON.stringify(body)})`); await ev(`window.__mock.readShared().then(() => true)`); await wait(700);
		const s = { ...(await t23.lockSay()), card: await t23.brokerCard() };
		await ev(`window.__mock.bodyGet("/api/view/lock")`); await ev(`window.__mock.readShared().then(() => true)`); await wait(500);
		const unk = new RegExp(`unknown \\(last good: held by t23 holder, ${HH}\\)`);
		check(lockName(name),
			s.chip === "lock · unknown" && /unreadable answer/.test(s.title ?? "") && /^unknown/.test(s.evid ?? "") && /unreadable answer/.test(s.evid ?? "") && unk.test(s.label ?? "") && unk.test(s.card ?? "") && !/ops lockfree/.test(s.card ?? "") && s.pad === "unknown" && s.flow === false
			&& !/free/.test(`${s.chip}${s.evid}`), JSON.stringify(s));
	}
	// The approvals list fed each bad shape: unknown, the card kept (marked from the last good read), never 0 or "Nothing waits".
	for (const [name, body] of APPR_BAD) {
		const p0 = problems.length;
		await ev(`window.__mock.bodyGet("/api/approvals", ${JSON.stringify(body)})`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(400);
		const s = await t23.revSay(), tray = await t23.trayText();
		const scene = { label: await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`), card: await t23.brokerCard() };
		await ev(`window.__mock.bodyGet("/api/approvals")`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(300);
		check(apprName(name),
			s.btn === "reviews · unknown" && /Could not read approvals \(unreadable answer\)/.test(s.unread ?? "") && !s.empty && s.cards.length === 1 && new RegExp(`last good read ${HH}`).test(s.cards[0])
			&& !/Nothing waits|reviews · 0|undefined/.test(`${tray}${s.btn}${s.strip}`) && problems.length === p0
			// (the scene's plans waiting: unknown with the last good count on the broker label and card, never 0)
			&& new RegExp(`plans waiting for your approval: unknown, last good 1 at ${HH}`).test(scene.label ?? "") && new RegExp(`plans waitingunknown, last good 1 at ${HH}`).test(scene.card ?? ""), JSON.stringify({ s, scene, errs: problems.slice(p0) }));
	}
	// The delegations fed each bad shape: unknown, the window card kept (cached), never "none open".
	for (const [name, body] of DELEG_BAD) {
		await ev(`window.__mock.bodyGet("/api/delegations", ${JSON.stringify(body)})`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(400);
		const s = await t23.winSay();
		await ev(`window.__mock.bodyGet("/api/delegations")`); await ev(`window.__mock.reviewsRead({ list: false }).then(() => true)`); await wait(300);
		check(delegName(name),
			s.chip === "window · unknown" && s.hidden === false && /unreadable answer/.test(s.title ?? "") && new RegExp(`open at the last good read ${HH}`).test(s.card ?? "")
			&& /Could not read delegations \(unreadable answer\)/.test(s.unread ?? "") && !s.empty, JSON.stringify(s));
	}
	const back = { lock: await t23.lockSay(), rev: await t23.revSay(), win: await t23.winSay() };
	await ev(`(window.__mock.misc.lock = { held: false }, true)`);
	check("Task 23: after good reads again every surface is current (held, one plan with no marker, one window)",
		back.lock.chip === "lock · t23 holder" && back.rev.btn === "reviews · 1" && back.rev.cards.length === 1 && !/last good/.test(back.rev.cards[0]) && back.win.chip === "window · 1" && !/last good/.test(back.win.card ?? ""), JSON.stringify(back));
});

test("Task 23: a cold start fed an answer of the wrong shape never says free, 0 or none (005-01)", mockChecks(...COLD.map(([src, , body]) => coldName(src, body))), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev } = con, t23 = h.t23;
	for (const [src, pre, body] of COLD) {
		await con.go(`${ENV0}&getbody=${encodeURIComponent(JSON.stringify({ [pre]: body }))}`);
		const sel = src === "lock" ? "#chip-lock" : src === "approvals" ? "#reviews-btn" : "#chip-window";
		const read = await t23.until(`/unknown/.test(document.querySelector("${sel}")?.textContent ?? "")`, 10000);
		const s = { lock: await t23.lockSay(), rev: await t23.revSay(), win: await t23.winSay(), tray: await t23.trayText() };
		await ev(`window.__mock.bodyGet(${JSON.stringify(pre)})`);
		const ok = src === "lock" ? s.lock.chip === "lock · unknown" && /no good read yet/.test(s.lock.title ?? "") && /unknown \(never read\)/.test(s.lock.label ?? "") && !/free/.test(`${s.lock.evid}${s.lock.label}`) && s.lock.flow === false
			: src === "approvals" ? s.rev.btn === "reviews · unknown" && /Could not read approvals \(unreadable answer\) · never read/.test(s.rev.unread ?? "") && !s.rev.empty && !/reviews · 0|no reviews waiting/.test(`${s.rev.btn}${s.rev.strip}`)
			: s.win.chip === "window · unknown" && s.win.hidden === false && /Could not read delegations \(unreadable answer\) · never read/.test(s.win.unread ?? "") && !s.win.empty;
		check(coldName(src, body), read && ok && !/Nothing waits/.test(s.tray), JSON.stringify(s));
	}
});

test("Task 23: lock reads are ordered: an older answer never overwrites a newer one (005-02)", mockChecks(
	"Task 23: older free lands after newer held → header, evidence, scene label stay held by 't23 newer' and the control flow moves",
	"Task 23: older held lands after newer free → every surface stays free and the control flow does not move",
	"Task 23: older free lands after a newer failure → every surface stays unknown (never free)",
	"Task 23: an older failure lands after a newer held answer → every surface stays held (the failure is dropped)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, t23 = h.t23;
	await con.go(ENV0);
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await ev(`window.__mock.readShared().then(() => true)`); await wait(500);
	// Read A (older) is held for 1.5 s; read B (newer) answers at once; then A lands. The 30 s lock job must not take a scripted
	// entry meanwhile: the run is repeated (at most 3 times) when the job's run count moved during it.
	const race = async (older, newer) => {
		for (let i = 0; i < 3; i++) {
			const runs0 = await ev(`window.__mock.pollRuns()?.lock ?? 0`);
			await ev(`window.__mock.scriptGet("/api/view/lock", ${JSON.stringify([{ ms: 1500, ...older }, { ms: 0, ...newer }])})`);
			await ev(`(window.__t23race = window.__mock.readShared(), true)`); await wait(250);
			await ev(`window.__mock.readShared().then(() => true)`); await wait(150);
			const mid = await ev(`document.querySelector("#chip-lock")?.textContent ?? null`);
			await ev(`window.__t23race.then(() => true)`); await wait(700);
			const runs1 = await ev(`window.__mock.pollRuns()?.lock ?? 0`), left = await ev(`window.__mock.scriptLeft("/api/view/lock")`);
			await ev(`window.__mock.scriptGet("/api/view/lock", [])`);
			if (runs1 === runs0 && left === 0) return { mid, ...(await t23.lockSay()) };
		}
		return { mid: null, chip: "the lock job kept interfering" };
	};
	const a = await race({ body: { held: false, patch_run: false } }, { body: { held: true, patch_run: false, info: { holder: "t23 newer" } } });
	check("Task 23: older free lands after newer held → header, evidence, scene label stay held by 't23 newer' and the control flow moves",
		a.mid === "lock · t23 newer" && a.chip === "lock · t23 newer" && /held by t23 newer/.test(a.evid ?? "") && /t23 newer/.test(a.label ?? "") && a.flow === true, JSON.stringify(a));
	const b = await race({ body: { held: true, patch_run: false, info: { holder: "t23 older" } } }, { body: { held: false, patch_run: false } });
	check("Task 23: older held lands after newer free → every surface stays free and the control flow does not move",
		b.chip === "lock · free" && /^free/.test(b.evid ?? "") && !/t23 older/.test(`${b.label}${b.title}`) && b.flow === false, JSON.stringify(b));
	const c = await race({ body: { held: false, patch_run: false } }, { status: 502 });
	check("Task 23: older free lands after a newer failure → every surface stays unknown (never free)",
		c.chip === "lock · unknown" && /^unknown/.test(c.evid ?? "") && /unknown/.test(c.label ?? "") && !/^free/.test(c.evid ?? ""), JSON.stringify(c));
	const d = await race({ status: 502 }, { body: { held: true, patch_run: false, info: { holder: "t23 after fail" } } });
	check("Task 23: an older failure lands after a newer held answer → every surface stays held (the failure is dropped)",
		d.chip === "lock · t23 after fail" && /held by t23 after fail/.test(d.evid ?? "") && d.flow === true, JSON.stringify(d));
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await ev(`window.__mock.readShared().then(() => true)`);
});

test("Task 23: the tray never keeps 'Nothing waits' or an old list while the delegations read is out (005-06)", mockChecks(
	"Task 23: approvals failing at once with delegations held → the tray drops 'Nothing waits for you' within the hold (text and accessible names), and says approvals could not be read",
	"Task 23: a new plan is drawn (card, 'reviews · 1', no 'Nothing waits') while the delegations read is still held"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con), t23 = h.t23;
	await con.go(ENV0);
	await ev(`(window.__t23a = { ...window.__mock.misc.approvals }, window.__mock.misc.approvals.pending = [], window.__mock.misc.approvals.recent = [], window.__mock.misc.approvals.running = [], window.__mock.misc.delegations.forEach((w) => { w.ended = true; }), true)`);
	await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(200);
	await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(300);
	const before = { empty: await ev(`!!document.querySelector("#approvals .reviews-empty")`), open: await ev(`!document.querySelector("#reviews-tray").hidden`) };
	// The approvals read fails at once; the delegations read is held 3 s. Within the hold the assurance must already be gone.
	await ev(`(window.__mock.failGet("/api/approvals", 502), window.__mock.delayGet("/api/delegations", 3000), window.__t23o = window.__mock.openReview("p-abcdefghij12"), true)`);
	const gone = await t23.until(`!document.querySelector("#approvals .reviews-empty") && /Could not read approvals/.test(document.querySelector("#approvals > .reviews-unread")?.textContent ?? "")`, 1500);
	const during = { tray: await t23.trayText(), a11y: await ev(`[...document.querySelectorAll("#reviews-tray *")].filter((e) => e.checkVisibility?.() ?? true).map((e) => e.getAttribute("aria-label") ?? "").join(" ")`), unread: await ev(`document.querySelector("#approvals > .reviews-unread")?.getAttribute("role") ?? null`) };
	await ev(`window.__t23o.then(() => true)`);
	check("Task 23: approvals failing at once with delegations held → the tray drops 'Nothing waits for you' within the hold (text and accessible names), and says approvals could not be read",
		before.empty && before.open && gone && !/Nothing waits/.test(`${during.tray} ${during.a11y}`) && during.unread === "status", JSON.stringify({ before, gone, during }));
	// The success twin: a new plan is drawn as soon as the list answers, not after the delegations read.
	await ev(`(window.__mock.failGet("/api/approvals", 0), window.__mock.delayGet("/api/delegations", 0), true)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(200);
	const emptyAgain = await ev(`!!document.querySelector("#approvals .reviews-empty")`);
	const pid = await ev(`window.__t23a.pending[0].id`);
	await ev(`(window.__mock.misc.approvals.pending = [window.__t23a.pending[0]], window.__mock.delayGet("/api/delegations", 3000), window.__t23r = window.__mock.reviewsRead(), true)`);
	const drawn = await t23.until(`!!document.querySelector('#approvals > article.plan[data-plan="${pid}"]') && document.querySelector("#reviews-btn").textContent === "reviews · 1" && !document.querySelector("#approvals .reviews-empty")`, 1500);
	await ev(`window.__t23r.then(() => true)`);
	await ev(`(window.__mock.delayGet("/api/delegations", 0), window.__mock.misc.delegations.forEach((w) => { delete w.ended; }), Object.assign(window.__mock.misc.approvals, window.__t23a), true)`);
	await ev(`window.__mock.reviewsRead().then(() => true)`); await key("Escape");
	check("Task 23: a new plan is drawn (card, 'reviews · 1', no 'Nothing waits') while the delegations read is still held", emptyAgain && drawn, JSON.stringify({ emptyAgain, drawn }));
});

test("Task 23: at 720 x 460 every cached plan card says it is from the last good read (hypothesis 3, ruling R5-C)", mockChecks(
	"Task 23: with the tray scrolled past its warning, every plan card names the last good read HH:MM in its label, its note and its accessible name, and each card in view shows the label or the note on screen; the cards are kept (not rebuilt)",
	"Task 23: a running card from the cached read says '| running at the last good read HH:MM' (label, note, accessible name), is the same node and keeps its job lines",
	"Task 23: a good read takes the marker off again (label, note and accessible name), pending and running, on the same nodes"), async ({ con, page, check }) => {
	const { ev, wait } = con, key = key120(con);
	await page.setViewportSize({ width: 720, height: 460 });
	await con.go(ENV0);
	await ev(`(window.__t23h = { ...window.__mock.misc.approvals }, window.__mock.misc.approvals.pending = ["p-t23aaaaaaaaa1", "p-t23aaaaaaaaa2", "p-t23aaaaaaaaa3"].map((id, i) => ({ ...window.__t23h.pending[0], id, summary: "t23 plan " + (i + 1) })), true)`);
	await ev(`window.__mock.addRunning("p-t23run000001", "t23 job line")`);
	await ev(`window.__mock.reviewsRead().then(() => true)`); await wait(200);
	await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(300);
	await ev(`([...document.querySelectorAll("#approvals > article.plan:not(.window)")].forEach((c) => { c.__t23 = 1; }), true)`);
	await ev(`window.__mock.failApprovals(true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(300);
	await ev(`(document.querySelector("#reviews-tray").scrollTop = 1e6, true)`); await wait(200);
	const seen = JSON.parse(await ev(`JSON.stringify((() => { const tray = document.querySelector("#reviews-tray").getBoundingClientRect(); return [...document.querySelectorAll("#approvals > article.plan:not(.window)")].map((c) => { const r = c.getBoundingClientRect(); const lab = c.querySelector(".label"); const lr = lab.getBoundingClientRect(); const nr = c.querySelector(".cached-note")?.getBoundingClientRect(); return { id: c.dataset.plan, running: c.classList.contains("running"), job: c.querySelector(".job-lines")?.textContent ?? null, kept: c.__t23 === 1, inView: r.bottom > tray.top && r.top < tray.bottom, labelInView: lr.bottom > tray.top && lr.top < tray.bottom, noteInView: !!nr && nr.bottom > tray.top && nr.top < tray.bottom, label: lab.textContent, name: c.getAttribute("aria-label") ?? "", note: c.querySelector(".cached-note")?.textContent ?? null }; }); })())`));
	const headInView = await ev(`(() => { const t = document.querySelector("#reviews-tray").getBoundingClientRect(), h = document.querySelector("#reviews-tray .reviews-currency").getBoundingClientRect(); return h.bottom > t.top && h.top < t.bottom; })()`);
	await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(300);
	const after = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll("#approvals > article.plan:not(.window)")].map((c) => ({ running: c.classList.contains("running"), kept: c.__t23 === 1, label: c.querySelector(".label").textContent, name: c.getAttribute("aria-label"), note: !!c.querySelector(".cached-note") })))`));
	const HH = /last good read \d\d:\d\d/;
	const visible = seen.filter((c) => c.inView);
	check("Task 23: with the tray scrolled past its warning, every plan card names the last good read HH:MM in its label, its note and its accessible name, and each card in view shows the label or the note on screen; the cards are kept (not rebuilt)",
		// (on screen: every card in view shows its label or its note, the note sitting just above the card's controls)
		!headInView && visible.length >= 1 && visible.every((c) => c.labelInView || c.noteInView) && seen.filter((c) => !c.running).length === 3 && seen.every((c) => c.kept && HH.test(c.label) && HH.test(c.name) && HH.test(c.note ?? "")) && !seen.some((c) => c.label === "| approval needed"), JSON.stringify({ headInView, seen }));
	const run = seen.find((c) => c.running);
	check("Task 23: a running card from the cached read says '| running at the last good read HH:MM' (label, note, accessible name), is the same node and keeps its job lines",
		!!run && /^\| running at the last good read \d\d:\d\d$/.test(run.label) && HH.test(run.name) && HH.test(run.note ?? "") && run.kept && /t23 job line/.test(run.job ?? ""), JSON.stringify(run));
	check("Task 23: a good read takes the marker off again (label, note and accessible name), pending and running, on the same nodes",
		after.length === 4 && after.every((c) => c.kept && c.label === (c.running ? "| running" : "| approval needed") && c.name === null && !c.note), JSON.stringify(after));
	await ev(`(Object.assign(window.__mock.misc.approvals, window.__t23h), true)`); await ev(`window.__mock.reviewsRead().then(() => true)`); await key("Escape");
});

test("final review A3/A5/A7: the agent's waits, the window chip and a new stream's state", mockChecks(
	"final review A3 (PAR-1): a parked change tool makes the agent chip and #run-state say 'waiting for approval'",
	"final review A3 (TST-6): a tool waiting on its child tasks reads 'waiting' (chip) and 'waiting on its sub-tasks' (strip), never running",
	"final review A5: the window chip reads 'window · 1' in full, is a keyboard control, and its disclosure names conversation, guests and the local end time (TRI-5)",
	"final review A7 (ST-8): a newly opened conversation's stream chip says connecting, not the old stream's live; a new name says none"), async ({ con, page, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con);
	// (At 2560 px the header has room for the agent chip's whole words; at 1440 px it may show the compact form: see "activity:
	// header room in every agent state".)
	await page.setViewportSize({ width: 2560, height: 900 });
	await con.go("#theme=atlas&tab=fleet&dock=agent");
	await h.t9ops();
	const agent = () => ev(`({ chip: document.querySelector("#chip-agent").textContent, run: document.querySelector("#run-state").textContent, rows: [...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.className + " | " + r.textContent) })`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }])`); await wait(700);
	const sleeping = await agent();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "spawn_tasks", status: "waiting" }] }])`); await wait(700);
	const children = await agent();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500);
	check("final review A3 (PAR-1): a parked change tool makes the agent chip and #run-state say 'waiting for approval'",
		sleeping.chip === "agent · waiting for approval" && sleeping.run === "waiting for approval", JSON.stringify(sleeping));
	check("final review A3 (TST-6): a tool waiting on its child tasks reads 'waiting' (chip) and 'waiting on its sub-tasks' (strip), never running",
		children.chip === "agent · waiting" && children.rows.some((r) => /act-tool children/.test(r) && /spawn_tasks · waiting on its sub-tasks · since/.test(r)) && !children.rows.some((r) => /spawn_tasks · running/.test(r)), JSON.stringify(children));
	// A5: the window chip reads "window · 1", is a button the keyboard reaches, and its disclosure names conversation, guests and
	// the end in local time.
	const end = await ev(`new Date(window.__mock.misc.delegations[0].end).toLocaleTimeString("en-GB").slice(0, 5)`);
	await ev(`document.querySelector("#chip-window").focus(), true`);
	const focused = await ev(`document.activeElement?.id ?? null`);
	await key("Enter"); await wait(200);
	const win = { text: await ev(`document.querySelector("#chip-window").textContent`), tag: await ev(`document.querySelector("#chip-window").tagName`), exp: await ev(`document.querySelector("#chip-window").getAttribute("aria-expanded")`), detail: await ev(`document.querySelector("#window-detail")?.textContent ?? ""`), title: await ev(`document.querySelector("#chip-window").title`) };
	await key("Escape"); await wait(150);
	check("final review A5: the window chip reads 'window · 1' in full, is a keyboard control, and its disclosure names conversation, guests and the local end time (TRI-5)",
		win.text === "window · 1" && win.tag === "BUTTON" && focused === "chip-window" && win.exp === "true" && win.detail.includes(`"lab-03-setup" may change web-01 without asking until ${end}`) && win.title.includes(`until ${end}`)
		&& (await ev(`document.activeElement?.id ?? null`)) === "chip-window", JSON.stringify({ win, focused, end }));
	// A7: a conversation just opened never keeps the previous stream's "live"; a new name has no stream.
	const opened = await ev(`(() => { const b = document.querySelector('#conv-list button[data-conv="watch"]') ?? document.querySelector('#conv-list button:not(.active)'); b.click(); return document.querySelector("#chip-stream").textContent; })()`);
	await wait(800);
	const later = await ev(`document.querySelector("#chip-stream").textContent`);
	await ev(`(document.querySelector("#conv-switch").click(), true)`); await wait(100);
	await ev(`(document.querySelector("#new-conv-name").value = "fresh-a7", document.querySelector("#new-conv").requestSubmit(), true)`); await wait(200);
	const fresh = await ev(`document.querySelector("#chip-stream").textContent`);
	check("final review A7 (ST-8): a newly opened conversation's stream chip says connecting, not the old stream's live; a new name says none",
		opened === "stream · connecting" && later === "stream · live" && fresh === "stream · none", JSON.stringify({ opened, later, fresh }));
});

test("final review A4: +N shows the most severe state it hides, and keeps the keyboard focus across a relayout", mockChecks(
	"final review A4 (P5-B): +N names how many are folded and the most severe state first (the folded Watch problem: one alert), then every other folded kind",
	"final review A4 (P5-B): another folded chip in fault (health unknown) is counted: glyph and count, bad colour, spoken name",
	"final review A4 (Codex H4): keyboard focus inside the +N list survives a relayout (unchanged: the same element; changed: the same chip's entry)"), async ({ con, page, check }) => {
	const { ev, wait } = con, key = key120(con);
	await page.setViewportSize({ width: 1180, height: 900 });
	await con.go("#theme=atlas&tab=environment&dock=agent");
	// (the old 4.5 s settle: the folded chips' first reads, the Watch problem among them, have landed)
	await chipsRead(con, ["chip-lock", "chip-window", "reviews-btn", "chip-health", "chip-model", "watch-tag"]);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	// (pre-005, ruling P5-B: +N now names EVERY folded kind that is not plain status, worst first, not only the worst; `kinds` is
	// each folded chip's kind, as runtime.js severity() judges it, and a4want() the label the rule gives for them: the words, or
	// glyph and count only ("compact") when the words would push the header past its width)
	const more = () => ev(`({ text: document.querySelector("#chip-more").textContent, cls: document.querySelector("#chip-more").className, label: document.querySelector("#chip-more").getAttribute("aria-label"), off: [...document.querySelectorAll(".chip-off")].map((c) => c.id || "extra"),
		kinds: [...document.querySelectorAll(".chip-off")].map((c) => c.classList.contains("bad") ? "alert" : c.classList.contains("warn") ? "warning" : c.classList.contains("live") || (c.id === "chip-window" && !c.hasAttribute("data-auth-unknown")) ? "active" : "plain") })`);
	const a4want = (m) => {
		const parts = [["alert", "✕", "alerts"], ["warning", "▲", "warnings"], ["active", "●", "active"]].map(([k, g, pl]) => { const n = m.kinds.filter((x) => x === k).length; return n ? { g, n, w: `${n} ${n > 1 ? pl : k}` } : null; }).filter(Boolean);
		return { full: [`+${m.off.length}`, ...parts.map((x) => `${x.g} ${x.w}`)].join(" · "), compact: parts.length > 1 ? [`+${m.off.length}`, ...parts.map((x) => `${x.g} ${x.n}`)].join(" · ") : null,
			label: `${m.off.length} more status chips${parts.map((x) => `, ${x.w}`).join("")}` };
	};
	const a4ok = (m) => { const w = a4want(m); return (m.text === w.full || m.text === w.compact) && m.label === w.label; };
	const m0 = await more();
	// Open +N and put the focus on its first entry; an unchanged refresh must not rebuild it (the same element keeps the focus).
	await ev(`document.querySelector("#chip-more").click(), true`); await wait(150);
	const first = await ev(`(() => { const b = document.querySelector("#chip-overflow .ov-item"); b.__mark = 1; b.focus(); return b.dataset.for; })()`);
	await ev(`(document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1800); // measures: a "keeps" read after the wake's repaint
	const kept = await ev(`document.activeElement?.__mark === 1`);
	// A folded chip turns bad (health unknown): +N says so; the list is rebuilt and the focus goes back to the same chip's entry.
	await ev(`(window.__mock.failGet("/api/view/health", 502), document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1800);
	const m1 = await more();
	const refocus = await ev(`({ for: document.activeElement?.dataset?.for ?? null, inList: !!document.activeElement?.closest?.("#chip-overflow") })`);
	await ev(`(window.__mock.failGet("/api/view/health", 0), true)`); await key("Escape");
	// (At 1180 px the Watch chip, bad with one duty not ok, is folded too: +N already names one alert.)
	check("final review A4 (P5-B): +N names how many are folded and the most severe state first (the folded Watch problem: one alert), then every other folded kind",
		m0.off.includes("watch-tag") && m0.text.startsWith(`+${m0.off.length} · ✕ 1`) && /\bbad\b/.test(m0.cls) && a4ok(m0) && m0.label.startsWith(`${m0.off.length} more status chips, 1 alert`), JSON.stringify({ m0, want: a4want(m0) }));
	check("final review A4 (P5-B): another folded chip in fault (health unknown) is counted: glyph and count, bad colour, spoken name",
		m1.off.includes("chip-health") && m1.text.startsWith(`+${m1.off.length} · ✕ 2`) && /\bbad\b/.test(m1.cls) && a4ok(m1) && m1.label.startsWith(`${m1.off.length} more status chips, 2 alerts`), JSON.stringify({ m1, want: a4want(m1) }));
	check("final review A4 (Codex H4): keyboard focus inside the +N list survives a relayout (unchanged: the same element; changed: the same chip's entry)",
		kept === true && refocus.inList && refocus.for === first, JSON.stringify({ first, kept, refocus }));
});

test("final review B1: a uuid that no longer resolves is never looked up by name", mockChecks(
	"final review B1: a selection event for a uuid that is gone says 'removed / not found' and shows no other guest of that name",
	"final review B1: an explicit open of a gone uuid opens nothing and says 'removed / not found'"), async ({ con, check }) => {
	const { ev, wait, inspTitle, rowNames } = con;
	// Guest A (web-03, uuid U1) is selected; A is destroyed and another guest (web-04's uuid) is renamed web-03. A later selection
	// event or explicit open for U1 must say "removed / not found", never show the other guest as if it were the selected one.
	await con.go("#theme=atlas&tab=fleet&dock=inspector");
	const u1 = await ev(`window.__mock.inventory.vms.find((x) => x.vm === "web-03").uuid`);
	await ev(`window.__mock.select({ uuid: ${JSON.stringify(u1)}, name: "web-03" })`); await wait(400);
	const before = await inspTitle();
	await ev(`(window.__mock.select(null), window.__mock.removeVm("web-03"), window.__mock.renameVm("web-04", "web-03"), document.dispatchEvent(new Event("visibilitychange")), true)`);
	for (let t0 = Date.now(); Date.now() - t0 < 5000;) { if ((await rowNames()).filter((n) => n === "web-03").length === 1 && !(await rowNames()).includes("web-04")) break; await wait(150); }
	await ev(`window.__mock.select({ uuid: ${JSON.stringify(u1)}, name: "web-03" })`); await wait(400);
	const sel = { title: await inspTitle(), text: await ev(`document.querySelector("#insp-dock #inspector")?.textContent ?? ""`) };
	await ev(`(window.__mock.select(null), true)`); await wait(200);
	await ev(`window.__mock.openInspector({ uuid: ${JSON.stringify(u1)}, name: "web-03" })`); await wait(400);
	const open = { title: await inspTitle(), notice: await ev(`document.querySelector("#panel-notice")?.textContent ?? ""`), sel: await ev(`JSON.stringify(window.__mock.selection())`) };
	check("final review B1: a selection event for a uuid that is gone says 'removed / not found' and shows no other guest of that name",
		before === "web-03" && sel.title === null && /web-03: removed \/ not found/.test(sel.text), JSON.stringify({ before, sel }));
	check("final review B1: an explicit open of a gone uuid opens nothing and says 'removed / not found'",
		open.title === null && /web-03: removed \/ not found/.test(open.notice) && open.sel === "null", JSON.stringify(open));
});
