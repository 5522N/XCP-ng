// p2-a1-t19-authority.spec.mjs: ui-test.mjs 2859-3035, Atlas final review group A1 (a failed lock, windows or reviews read is
// never shown as current) and Atlas Task 19 (Codex 004-01, 004-02, hypotheses 1-2): one authority model for the lock and the
// plans. One test per old t3section; each loads its own page.
// The waits here are placed against the mock's seams (delayGet holds a read for 1.5 s, reviewsRead/readShared are awaited): the
// out-of-order cases depend on WHEN each read lands, so those waits are part of the scenario and stay.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { key120, chipsRead, netQuiet } from "./p2-helpers.mjs";

test("final review A1: a failed lock, windows or reviews read is never shown as current", mockChecks(
	"final review A1: failed lock, windows and reviews reads say so (unknown; P5-E), never the last answer as current",
	"final review A1: an open window never vanishes because a read failed: the window chip's detail names the last confirmed window, marked stale",
	"final review A1: good answers again clear the marks, and a good EMPTY windows answer hides the chip (not a failure)",
	"final review A1 (TRI-7): an older read answering after a newer failed one does not clear the failure",
	"final review A1 (TRI-7, Codex H3): a plan chip opened during a failed re-read says the broker record could not be read, never 'no longer pending' or 'not in the current list'"), async ({ con, check, checkPoll }) => {
	const { ev, wait } = con, key = key120(con);
	// The broker stops answering the lock, the delegated windows and the plans list. No chip may keep its last answer in normal
	// colours: "lock · unknown", "window · unknown" (the window the last good read listed stays named, marked stale, and the chip does
	// not vanish), "reviews · unknown" (ruling P5-E) and the strip "reviews not read since …"; a good EMPTY windows answer then hides
	// the chip (distinct from a failure). Then the out-of-order case (TRI-7): a newer failed read is not cleared by an older read.
	await con.go("#theme=atlas&tab=environment&dock=agent");
	await chipsRead(con); // (the old 4.5 s settle: the chips' first reads have landed before "before" is read)
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	const read = () => ev(`(() => { const t = (id) => { const c = document.querySelector("#" + id); return c ? { text: c.textContent, title: c.title, hidden: c.hidden, warn: c.classList.contains("warn") } : null; };
		return { lock: t("chip-lock"), window: t("chip-window"), reviews: t("reviews-btn"), strip: document.querySelector("#review-strip")?.textContent ?? null, currency: document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null }; })()`);
	const before = await read();
	await ev(`(window.__mock.failGet("/api/view/lock", 502), window.__mock.failGet("/api/delegations", 502), window.__mock.failApprovals(true), document.dispatchEvent(new Event("visibilitychange")), true)`);
	await wait(2000); // (the wake's re-reads all fail and repaint; the whole state is read once below)
	const failed = await read();
	await ev(`document.querySelector("#chip-window").click(), true`); await wait(200);
	const detail = { exp: await ev(`document.querySelector("#chip-window").getAttribute("aria-expanded")`), text: await ev(`document.querySelector("#window-detail")?.hidden !== false ? null : document.querySelector("#window-detail").textContent`) };
	await key("Escape"); await wait(150);
	check("final review A1: failed lock, windows and reviews reads say so (unknown; P5-E), never the last answer as current",
		before.lock?.text === "lock · free" && before.window?.text === "window · 1" && before.reviews?.text === "reviews · 1"
		&& failed.lock?.text === "lock · unknown" && failed.lock.warn && /could not be read/.test(failed.lock.title) && /last good read \d\d:\d\d: free/.test(failed.lock.title)
		&& failed.window?.text === "window · unknown" && !failed.window.hidden && failed.window.warn && /1 open then/.test(failed.window.title)
		&& failed.reviews?.text === "reviews · unknown" && failed.reviews.warn && /could not be read/.test(failed.reviews.title)
		&& /reviews not read since \d\d:\d\d:\d\d \(1 waiting then\)/.test(failed.strip ?? "") && !/no reviews waiting/.test(failed.strip ?? "")
		&& /delegated windows not read since/.test(failed.currency ?? ""), JSON.stringify({ before, failed }));
	check("final review A1: an open window never vanishes because a read failed: the window chip's detail names the last confirmed window, marked stale",
		detail.exp === "true" && /could not be read/.test(detail.text ?? "") && /"lab-03-setup" may change web-01 without asking until \d\d:\d\d/.test(detail.text ?? ""), JSON.stringify(detail));
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.failGet("/api/delegations", 0), window.__mock.failApprovals(false), window.__mock.misc.delegations.forEach((w) => { w.ended = true; }), document.dispatchEvent(new Event("visibilitychange")), true)`);
	// (the old 2 s settle: the good answers arrive by themselves, so the check polls)
	await checkPoll("final review A1: good answers again clear the marks, and a good EMPTY windows answer hides the chip (not a failure)", read,
		(empty) => empty.lock?.text === "lock · free" && !empty.lock.warn && empty.window?.hidden === true && empty.reviews?.text === "reviews · 1" && !/not read since/.test(empty.strip ?? ""), { detail: (e) => JSON.stringify(e) });
	await ev(`(window.__mock.misc.delegations.forEach((w) => { delete w.ended; }), true)`);
	// TRI-7 (out of order): read 1 is slow and succeeds; read 2 starts later and fails first. Read 1's late answer must not say current.
	// (with the page hidden, so no scheduler job lands a good read of its own in between: only these two reads run)
	await ev(`window.__mock.setHidden(true)`); await wait(300);
	await ev(`(window.__mock.delayGet("/api/approvals", 1500), window.__mock.reviewsRead({ windows: false }), true)`); await wait(350);
	await ev(`(window.__mock.delayGet("/api/approvals", 0), window.__mock.failApprovals(true), true)`);
	await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`);
	await ev(`(window.__mock.failApprovals(false), true)`); await wait(1800); // measures: read 1's held answer lands (1.5 s hold)
	const order = await read();
	await ev(`window.__mock.setHidden(false)`); await wait(500);
	check("final review A1 (TRI-7): an older read answering after a newer failed one does not clear the failure",
		/could not be read/.test(order.currency ?? "") && order.reviews?.text === "reviews · unknown", JSON.stringify(order));
	// openReview during a failed re-read: the note says the record could not be read; a cached card is not focused as current.
	const pid = await ev(`window.__mock.misc.approvals.pending[0].id`);
	await ev(`(window.__mock.failApprovals(true), true)`);
	await ev(`window.__mock.openReview(${JSON.stringify(pid)}).then(() => true)`); await wait(200);
	const opened = { note: await ev(`document.querySelector("#reviews-tray .reviews-note")?.textContent ?? null`), focus: await ev(`document.activeElement?.dataset?.plan ?? document.activeElement?.id ?? null`) };
	await ev(`window.__mock.openReview("p-zzzzzzzzzzzzzz").then(() => true)`); await wait(200);
	const unknown = await ev(`document.querySelector("#reviews-tray .reviews-note")?.textContent ?? null`);
	await ev(`(window.__mock.failApprovals(false), true)`); await key("Escape");
	check("final review A1 (TRI-7, Codex H3): a plan chip opened during a failed re-read says the broker record could not be read, never 'no longer pending' or 'not in the current list'",
		/could not be read/.test(opened.note ?? "") && /may have changed/.test(opened.note ?? "") && opened.focus !== pid
		&& /could not be read/.test(unknown ?? "") && /not known whether p-zzzzzzzzzzzzzz is pending/.test(unknown ?? "") && !/no longer pending|not in the current list/.test(`${opened.note} ${unknown}`), JSON.stringify({ opened, unknown }));
});

test("Task 19: the lock and the plans say unknown everywhere after a failed read, never the last answer as current", mockChecks(
	"Task 19: start free, fail the lock read → header, broker card, agent card, broker label and control flow all say unknown (last good: free, HH:MM); the control flow does not move",
	"Task 19: start held, fail the lock read → all say unknown (last good: held by …, HH:MM) and the control flow stops",
	"Task 19: recovery restores agreement (header, cards, label and flow all free, no 'unknown')",
	"Task 19: a failed plans read says 'unknown, last good N at HH:MM' on the broker card and the flow's card; a good read brings the count back",
	"Task 19: a first-load lock failure is 'unknown (never read)' in the header's title, both cards, the label and the flow; never 'free'"), async ({ con, check }) => {
	const { ev, wait } = con, key = key120(con);
	// The header, the scene's broker and agent cards, the broker label and the control flow read ONE model: a failed lock read
	// (from free, from held), and a first-load failure, are "unknown" everywhere with the last good answer and its time, and the
	// control flow does not move. Recovery brings them back into agreement. The plans waiting follow the same rule.
	const card = async (k) => {
		await ev(`(document.querySelector('.s3-lbl[data-key="${k}"]')?.click(), true)`); await wait(450);
		const t = await ev(`document.querySelector("#s3-card:not([hidden])")?.textContent ?? null`);
		await key("Escape"); await wait(150);
		return t;
	};
	const say = async () => {
		const flows = JSON.parse(await ev(`JSON.stringify(window.__mock.sceneStats?.()?.flows ?? null)`)) ?? [];
		const ctl = flows.find((f) => f.key === "flow:control") ?? null;
		return { chip: await ev(`document.querySelector("#chip-lock")?.textContent ?? null`), chipTitle: await ev(`document.querySelector("#chip-lock")?.title ?? null`), broker: await card("c:broker"), agent: await card("c:agent"),
			label: await ev(`document.querySelector('.s3-lbl[data-key="c:broker"]')?.getAttribute("aria-label") ?? null`),
			ctl: ctl ? { active: ctl.active, rows: ctl.rows ?? null } : null };
	};
	const rowsText = (s) => JSON.stringify(s.ctl?.rows ?? []);
	// (Re-read the shared sources directly and await them (each read has its own time limit, so this cannot hang), then give the
	// scene its redraw from the vmh:shared event.)
	const reread = async () => { await ev(`window.__mock.readShared().then(() => true)`); await wait(700); };
	/** Wait (at most ms) until the page expression is true; → whether it became true (a false result fails the check, never hangs). */
	const until = async (expr, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(200)) if (await ev(expr)) return true; return false; };
	const HH = "\\d\\d:\\d\\d";
	await con.go("#theme=atlas&tab=environment&dock=agent&running=0");
	await ev(`(window.__mock.misc.lock = { held: false }, true)`); await reread();
	const free = await say();
	await ev(`window.__mock.failGet("/api/view/lock", 502)`); await reread();
	const fromFree = await say();
	const unkFree = new RegExp(`unknown \\(last good: free, ${HH}\\)`);
	check("Task 19: start free, fail the lock read → header, broker card, agent card, broker label and control flow all say unknown (last good: free, HH:MM); the control flow does not move",
		free.chip === "lock · free" && /ops lockfree/.test(free.broker ?? "")
		&& fromFree.chip === "lock · unknown" && unkFree.test(fromFree.broker ?? "") && unkFree.test(fromFree.agent ?? "") && unkFree.test(fromFree.label ?? "")
		&& !/ops lockfree/.test(`${fromFree.broker}${fromFree.agent}`) && fromFree.ctl?.active === false && unkFree.test(rowsText(fromFree)) && /unknown/.test(JSON.stringify(fromFree.ctl?.rows?.[0] ?? "")),
		JSON.stringify({ free, fromFree }));
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.misc.lock = { held: true, info: { holder: "t19 patch web-01" } }, true)`); await reread();
	const held = await say();
	await ev(`window.__mock.failGet("/api/view/lock", 502)`); await reread();
	const fromHeld = await say();
	const unkHeld = new RegExp(`unknown \\(last good: held by t19 patch web-01, ${HH}\\)`);
	check("Task 19: start held, fail the lock read → all say unknown (last good: held by …, HH:MM) and the control flow stops",
		held.chip === "lock · t19 patch web-01" && held.ctl?.active === true && /held · t19 patch web-01/.test(held.broker ?? "")
		&& fromHeld.chip === "lock · unknown" && unkHeld.test(fromHeld.broker ?? "") && unkHeld.test(fromHeld.agent ?? "") && unkHeld.test(fromHeld.label ?? "")
		&& fromHeld.ctl?.active === false && unkHeld.test(rowsText(fromHeld)),
		JSON.stringify({ held, fromHeld }));
	await ev(`(window.__mock.failGet("/api/view/lock", 0), window.__mock.misc.lock = { held: false }, true)`); await reread();
	const back = await say();
	check("Task 19: recovery restores agreement (header, cards, label and flow all free, no 'unknown')",
		back.chip === "lock · free" && /ops lockfree/.test(back.broker ?? "") && /ops lockfree/.test(back.agent ?? "") && /ops lock free/.test(back.label ?? "")
		&& back.ctl?.active === false && !/unknown/.test(`${back.broker}${back.agent}${back.label}${rowsText(back)}`), JSON.stringify(back));
	// The plans waiting: a failed list read → "unknown, last good N at HH:MM" on the broker card and the control flow's card.
	const n = await ev(`window.__mock.misc.approvals.pending.length`);
	await ev(`window.__mock.failApprovals(true)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(600);
	const plans = await say();
	await ev(`window.__mock.failApprovals(false)`); await ev(`window.__mock.reviewsRead({ windows: false }).then(() => true)`); await wait(600);
	const plansBack = await say();
	const unkPlans = new RegExp(`plans waitingunknown, last good ${n} at ${HH}`);
	check("Task 19: a failed plans read says 'unknown, last good N at HH:MM' on the broker card and the flow's card; a good read brings the count back",
		unkPlans.test(plans.broker ?? "") && new RegExp(`unknown, last good ${n} at ${HH}`).test(rowsText(plans)) && /plans waiting/.test(plans.label ?? "") && /unknown/.test(plans.label ?? "")
		&& new RegExp(`plans waiting${n}`).test(plansBack.broker ?? "") && !/unknown/.test(plansBack.broker ?? ""), JSON.stringify({ n, plans, plansBack }));
	// A first-load failure (no good read yet): "unknown (never read)", never "free".
	await con.go("#theme=atlas&tab=environment&dock=agent&running=0&lockfail=1");
	const firstRead = await until(`/could not be read/.test(document.querySelector("#chip-lock")?.title ?? "")`); await wait(700);
	const never = await say();
	await ev(`window.__mock.failGet("/api/view/lock", 0)`);
	check("Task 19: a first-load lock failure is 'unknown (never read)' in the header's title, both cards, the label and the flow; never 'free'",
		firstRead && never.chip === "lock · unknown" /* (Task 22, carried from Task 19's review: exactly, never the shortened "…") */ && /no good read yet/.test(never.chipTitle ?? "") && /unknown \(never read\)/.test(never.broker ?? "") && /unknown \(never read\)/.test(never.agent ?? "") && /unknown \(never read\)/.test(never.label ?? "")
		&& never.ctl?.active === false && !/ops lockfree/.test(`${never.broker}${never.agent}`), JSON.stringify(never));
});

test("Task 19: the reviews tray says 'Nothing waits' only after good reads; window reads are ordered; a 404 is a failed read", mockChecks(
	"Task 19: from an empty list, 'Nothing waits for you' only while both sources read well",
	"Task 19: approvals failed alone (also on the windows-only job) → no 'Nothing waits', 'Could not read approvals · last good HH:MM'",
	"Task 19: delegations failed alone → no 'Nothing waits', 'Could not read delegations · last good HH:MM'",
	"Task 19: both failed → no 'Nothing waits', both sources named",
	"Task 19: a window card from a cached read says 'open at the last good read HH:MM' (and plain 'open' again after a good read)",
	"Task 19: a delayed older delegations success after a newer failure leaves the failure shown (chip unknown, tray line, cached label)",
	"Task 19: a delegations 404 is a failed read: 'windows: route not found', the window chip unknown (not hidden), no 'Nothing waits'"), async ({ con, check }) => {
	const { ev, wait } = con;
	await con.go("#theme=atlas&tab=environment&dock=agent&running=0");
	const box = () => ev(`document.querySelector("#approvals")?.textContent ?? ""`);
	const read = (o = {}) => ev(`window.__mock.reviewsRead(${JSON.stringify(o)}).then(() => true)`);
	const NOTHING = /Nothing waits for you/, HH = "\\d\\d:\\d\\d";
	// From an empty list: nothing pending, running or recent, no window open. (Each read is awaited; the 200 ms after it is the
	// tray's draw, read once: kept from the old runner.)
	await ev(`(window.__t19a = { ...window.__mock.misc.approvals }, window.__mock.misc.approvals.pending = [], window.__mock.misc.approvals.recent = [], window.__mock.misc.approvals.running = [], window.__mock.misc.delegations.forEach((w) => { w.ended = true; }), true)`);
	await read(); await wait(200);
	const empty = await box();
	await ev(`window.__mock.failApprovals(true)`); await read(); await wait(200);
	const apprOnly = await box();
	await read({ list: false }); await wait(200); // (the 30 s windows-only job draws while the list read is failed)
	const apprWinJob = await box();
	await ev(`(window.__mock.failApprovals(false), window.__mock.failGet("/api/delegations", 502), true)`); await read(); await wait(200);
	const delegOnly = await box();
	await ev(`window.__mock.failApprovals(true)`); await read(); await wait(200);
	const both = await box();
	await ev(`(window.__mock.failApprovals(false), window.__mock.failGet("/api/delegations", 0), true)`); await read(); await wait(200);
	const again = await box();
	check("Task 19: from an empty list, 'Nothing waits for you' only while both sources read well",
		NOTHING.test(empty) && NOTHING.test(again), JSON.stringify({ empty, again }));
	check("Task 19: approvals failed alone (also on the windows-only job) → no 'Nothing waits', 'Could not read approvals · last good HH:MM'",
		!NOTHING.test(apprOnly) && new RegExp(`Could not read approvals · last good ${HH}`).test(apprOnly) && !NOTHING.test(apprWinJob) && /Could not read approvals/.test(apprWinJob), JSON.stringify({ apprOnly, apprWinJob }));
	check("Task 19: delegations failed alone → no 'Nothing waits', 'Could not read delegations · last good HH:MM'",
		!NOTHING.test(delegOnly) && new RegExp(`Could not read delegations · last good ${HH}`).test(delegOnly) && !/Could not read approvals/.test(delegOnly), delegOnly);
	check("Task 19: both failed → no 'Nothing waits', both sources named", !NOTHING.test(both) && /Could not read approvals/.test(both) && /Could not read delegations/.test(both), both);
	// A window card from a cached read: "open at the last good read HH:MM", never plain "open".
	await ev(`(window.__mock.misc.delegations.forEach((w) => { delete w.ended; }), true)`); await read(); await wait(200);
	const winGood = await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`);
	await ev(`window.__mock.failGet("/api/delegations", 502)`); await read({ list: false }); await wait(200);
	const winCached = await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`);
	await ev(`window.__mock.failGet("/api/delegations", 0)`); await read({ list: false }); await wait(200);
	const winBack = await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`);
	check("Task 19: a window card from a cached read says 'open at the last good read HH:MM' (and plain 'open' again after a good read)",
		winGood === "| delegated window open" && new RegExp(`^\\| delegated window open at the last good read ${HH}$`).test(winCached ?? "") && winBack === "| delegated window open", JSON.stringify({ winGood, winCached, winBack }));
	// Ordered window reads (hypothesis 1): an older success answering after a newer failure leaves the failure shown.
	await ev(`window.__mock.setHidden(true)`); await wait(300);
	await ev(`(window.__mock.delegationsDelay.ms = 1500, window.__mock.reviewsRead({ list: false }), true)`); await wait(350);
	await ev(`(window.__mock.delegationsDelay.ms = 0, window.__mock.failGet("/api/delegations", 502), true)`); await read({ list: false });
	await ev(`window.__mock.failGet("/api/delegations", 0)`); await wait(1800); // measures: the older held read (1.5 s) lands after the newer failure
	const order = { chip: await ev(`document.querySelector("#chip-window")?.textContent ?? null`), box: await box(), card: await ev(`document.querySelector("#approvals article.plan.window .label")?.textContent ?? null`) };
	await ev(`window.__mock.setHidden(false)`); await wait(300);
	check("Task 19: a delayed older delegations success after a newer failure leaves the failure shown (chip unknown, tray line, cached label)",
		order.chip === "window · unknown" && /Could not read delegations/.test(order.box) && /open at the last good read/.test(order.card ?? ""), JSON.stringify(order));
	await read({ list: false }); await wait(200);
	// A 404 is a failed read ("windows: route not found"), never "none open".
	await ev(`window.__mock.failGet("/api/delegations", 404)`); await read(); await wait(300);
	const nf = { chip: await ev(`(() => { const c = document.querySelector("#chip-window"); return c ? { text: c.textContent, hidden: c.hidden, title: c.title } : null; })()`), box: await box() };
	await ev(`(window.__mock.failGet("/api/delegations", 0), Object.assign(window.__mock.misc.approvals, window.__t19a), true)`); await read(); await wait(200);
	check("Task 19: a delegations 404 is a failed read: 'windows: route not found', the window chip unknown (not hidden), no 'Nothing waits'",
		nf.chip?.text === "window · unknown" && nf.chip.hidden === false && /windows: route not found/.test(nf.chip.title) && /Could not read delegations \(windows: route not found\)/.test(nf.box) && !NOTHING.test(nf.box), JSON.stringify(nf));
});
