// p2-t5-reviews.spec.mjs: ui-test.mjs 2164-2339, Atlas phase 1 Task 5: the reviews tray (spec §4.1 and §12, 001-05; ruling T5-a).
// The header's #reviews-btn opens a non-modal popover #reviews-tray holding #approvals (the existing cards: deny, withdraw, revoke
// and Stop unchanged). The tray says how current it is; cards are keyed by plan id + digest; recent plans show decision, execution
// and verification on separate lines; the Agent dock has a one-line strip #review-strip and a sleeping tool pulses the count once.
// One test per old t3section; each loaded its own page. t5open and t5wake (lib/ui-helpers.mjs) keep their original waits: a wake
// re-reads every job, and the reads below compare what the page shows after it.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120, netQuiet } from "./p2-helpers.mjs";

const ATLAS = "#theme=atlas&tab=environment&dock=agent";

test("reviews: header and tray", mockChecks(
	"reviews: the header button shows the pending count and stays in the header",
	"reviews: the button opens the tray (a non-modal popover holding #approvals with the cards on show); Esc closes it and focus returns to the button"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con), T5_TRAY = h.T5_TRAY;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	const b0 = await ev(`(() => { const b = document.querySelector("#reviews-btn"); if (!b) return null; return { text: b.textContent, inRow: b.parentElement?.id === "status-tags", shown: b.getClientRects().length > 0 && !b.classList.contains("chip-off"), rank: b.dataset.rank, exp: b.getAttribute("aria-expanded"), ctl: b.getAttribute("aria-controls"), old: !!document.querySelector("#approval-tag") }; })()`);
	// With nothing pending the button stays (the tray still holds Stop, revoke and withdraw), and says 0.
	await ev(`(window.__t5pending = window.__mock.misc.approvals.pending, window.__mock.misc.approvals.pending = [], true)`); await h.t5wake();
	const b1 = await ev(`(() => { const b = document.querySelector("#reviews-btn"); return { text: b.textContent, shown: b.getClientRects().length > 0 && !b.classList.contains("chip-off") }; })()`);
	await ev(`(window.__mock.misc.approvals.pending = window.__t5pending, true)`); await h.t5wake();
	check("reviews: the header button shows the pending count and stays in the header",
		!!b0 && b0.text === "reviews · 1" && b0.inRow && b0.shown && b0.rank === "10" && b0.exp === "false" && b0.ctl === "reviews-tray" && !b0.old && b1.text === "reviews · 0" && b1.shown
		&& (await ev(`document.querySelector("#reviews-btn").textContent`)) === "reviews · 1", JSON.stringify({ b0, b1 }));
	// The tray: a non-modal popover (aria-expanded), opened by the button; Esc closes it and the focus returns to the button.
	await ev(`(document.querySelector("#reviews-btn").focus(), document.querySelector("#reviews-btn").click(), true)`); await wait(200);
	const o = await ev(`(() => { const t = ${T5_TRAY}; return { exp: document.querySelector("#reviews-btn").getAttribute("aria-expanded"), shown: !!t && !t.hidden && t.getClientRects().length > 0, holds: !!t?.querySelector("#approvals"), modal: t?.getAttribute("aria-modal") ?? null,
		card: (() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); return !!c && c.getClientRects().length > 0 && [...c.querySelectorAll("button")].some((x) => x.textContent === "deny"); })() }; })()`);
	await key("Escape"); await wait(150);
	const s = { exp: await ev(`document.querySelector("#reviews-btn").getAttribute("aria-expanded")`), hidden: await ev(`${T5_TRAY}.hidden`), focus: await ev(`document.activeElement?.id ?? null`) };
	check("reviews: the button opens the tray (a non-modal popover holding #approvals with the cards on show); Esc closes it and focus returns to the button",
		o.exp === "true" && o.shown && o.holds && o.modal !== "true" && o.card && s.exp === "false" && s.hidden === true && s.focus === "reviews-btn", JSON.stringify({ o, s }));
});

test("reviews: currency line", mockChecks("reviews: the tray says 'current broker record, read HH:MM:SS'; after a failed read it says when the last good read was"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev } = con;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await h.t5open();
	const c0 = await ev(`document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null`);
	await ev(`window.__mock.failApprovals(true)`); await h.t5wake(2500);
	const c1 = await ev(`document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null`);
	await ev(`window.__mock.failApprovals(false)`); await h.t5wake(2500);
	const c2 = await ev(`document.querySelector("#reviews-tray .reviews-currency")?.textContent ?? null`);
	const good = /^current broker record, read (\d\d:\d\d:\d\d)$/.exec(c0 ?? "");
	check("reviews: the tray says 'current broker record, read HH:MM:SS'; after a failed read it says when the last good read was",
		!!good && /^the broker record could not be read at \d\d:\d\d:\d\d; last good read \d\d:\d\d:\d\d$/.test(c1 ?? "") && (c1 ?? "").endsWith(`last good read ${good[1]}`) && /^current broker record, read \d\d:\d\d:\d\d$/.test(c2 ?? ""), JSON.stringify([c0, c1, c2]));
});

test("reviews: cards keyed by plan id + digest", mockChecks("reviews: a card is keyed by plan id + digest: a changed digest replaces the card with 'changed since this page first read it'"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev } = con;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await h.t5open();
	const card = `document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]')`;
	await ev(`(${card}.__t5 = 1, true)`); await h.t5wake();
	const same = await ev(`${card}?.__t5 === 1 && !${card}.querySelector(".changed-note")`);
	const NEW = "abcdef01" + "23".repeat(28);
	await ev(`window.__mock.setDigest("p-7f31aa00bb", ${JSON.stringify(NEW)})`); await h.t5wake();
	const after = await ev(`(() => { const c = ${card}; if (!c) return null; const d = [...c.querySelectorAll(".meta-row")].find((r) => r.querySelector("dt")?.textContent === "digest")?.querySelector("dd")?.textContent;
		return { fresh: c.__t5 !== 1, key: c.dataset.key, digest: d, note: c.querySelector(".changed-note")?.textContent ?? null, link: /abcdef01/.test(c.querySelector(".broker-link")?.textContent ?? ""), count: document.querySelectorAll('#approvals .plan[data-plan="p-7f31aa00bb"]').length }; })()`);
	await h.t5wake();
	const sticky = await ev(`/changed since this page first read it/.test(${card}?.querySelector(".changed-note")?.textContent ?? "")`);
	check("reviews: a card is keyed by plan id + digest: a changed digest replaces the card with 'changed since this page first read it'",
		same === true && !!after && after.fresh && after.key === `p-7f31aa00bb:abcdef01` && after.digest === "abcdef01" && /changed since this page first read it/.test(after.note ?? "") && /5e0d2c7a/.test(after.note ?? "") && after.link && after.count === 1 && sticky,
		JSON.stringify({ same, after, sticky }));
});

test("reviews: decision, execution and verification", mockChecks("reviews: decision, execution and verification are separate lines; an executed plan reads 'executed · verification pending' until the inventory is newer"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	const nowIso = await ev(`new Date().toISOString()`);
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t5justdone01", verb: "vm_clean_reboot", status: "done", summary: "T5 reboot web-03", created: ${JSON.stringify(nowIso)}, decision: { at: ${JSON.stringify(nowIso)} }, final_at: ${JSON.stringify(nowIso)} }), true)`);
	await h.t5wake(); await h.t5open();
	await ev(`(document.querySelector("#approvals .recent-plans").open = true, true)`); await wait(150);
	const lines = (id) => ev(`(() => { const r = document.querySelector('#approvals .recent-plans [data-plan="${id}"]'); if (!r) return null; const g = (c) => r.querySelector(c);
		const els = [g(".rv-decision"), g(".rv-exec"), g(".rv-verify")]; if (els.some((e) => !e)) return { missing: true };
		const tops = els.map((e) => Math.round(e.getBoundingClientRect().top));
		return { decision: els[0].textContent, exec: els[1].textContent, verify: els[2].textContent, separate: tops[0] < tops[1] && tops[1] < tops[2] }; })()`);
	const l0 = await lines("p-t5justdone01");
	await ev(`(window.__mock.inventory.generated_at = new Date(Date.now() + 1000).toISOString(), true)`); await h.t5wake(2500);
	const l1 = await lines("p-t5justdone01");
	check("reviews: decision, execution and verification are separate lines; an executed plan reads 'executed · verification pending' until the inventory is newer",
		!!l0 && l0.separate && /^approved \d\d:\d\d$/.test(l0.decision) && /^executed \d\d:\d\d$/.test(l0.exec) && l0.verify === "verification pending" && `${l0.exec.split(" ")[0]} · ${l0.verify}` === "executed · verification pending"
		&& !!l1 && /^inventory read after it \(\d\d:\d\d\)$/.test(l1.verify), JSON.stringify({ l0, l1 }));
});

test("reviews: dock strip", mockChecks("reviews: the dock strip reads '1 review waiting: <summary> → open' and the transcript's top does not move when it appears"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T5_TRAY = h.T5_TRAY;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await ev(`(window.__t5pending = window.__mock.misc.approvals.pending, window.__mock.misc.approvals.pending = [], true)`); await h.t5wake();
	const top0 = await ev(`document.querySelector("#transcript").getBoundingClientRect().top`);
	const s0 = await ev(`document.querySelector("#review-strip")?.textContent ?? null`);
	await ev(`(window.__mock.misc.approvals.pending = window.__t5pending, true)`); await h.t5wake();
	const top1 = await ev(`document.querySelector("#transcript").getBoundingClientRect().top`);
	const s1 = await ev(`document.querySelector("#review-strip")?.textContent ?? null`);
	const above = await ev(`document.querySelector("#review-strip").getBoundingClientRect().bottom <= document.querySelector("#transcript").getBoundingClientRect().top + 0.5`);
	await ev(`document.querySelector("#review-strip button")?.click(), true`); await wait(200);
	const opened = await ev(`${T5_TRAY}.hidden === false && document.querySelector("#reviews-btn").getAttribute("aria-expanded") === "true"`);
	check("reviews: the dock strip reads '1 review waiting: <summary> → open' and the transcript's top does not move when it appears",
		s0 === "no reviews waiting" && /^1 review waiting: Reboot db-01 to finish the kernel update.* → open$/.test(s1 ?? "") && Math.abs(top1 - top0) < 0.5 && above && opened, JSON.stringify({ s0, s1, top0, top1, above, opened }));
});

test("reviews: the count pulses once", mockChecks("reviews: a sleeping tool pulses the count once (one animation, none after 10 s)"), async ({ con, check }) => {
	const { ev, wait } = con;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await ev(`(window.__t5anims = 0, document.querySelector("#reviews-btn").addEventListener("animationstart", () => { window.__t5anims++; }), true)`);
	const conv = await ev(`document.querySelector("#conv-title")?.textContent ?? "ops"`);
	const sleeping = { busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] };
	await ev(`window.__mock.streamRun(${JSON.stringify(conv)}, ${JSON.stringify([0, 2500, 5000, 7500].map((at) => ({ at, ...sleeping })))})`);
	await wait(10_500); // measures: "once", over the 10 s of sleeping events (a count over time)
	const n = await ev(`window.__t5anims`), running = await ev(`document.querySelector("#reviews-btn").getAnimations().length`);
	await ev(`window.__mock.streamRun(${JSON.stringify(conv)}, [{ at: 0, busy: false }])`); await wait(500);
	check("reviews: a sleeping tool pulses the count once (one animation, none after 10 s)", n === 1 && running === 0, JSON.stringify({ animations: n, running }));
});

test("reviews: links", mockChecks("reviews: no approve button, the only link is the broker window for a PLAN_ID_RE id"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev } = con;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await ev(`(window.__mock.misc.approvals.pending.push({ ...window.__mock.misc.approvals.pending[0], id: "p-T5 bad/shape", summary: "T5 plan id of another shape" }), true)`);
	await h.t5wake(); await h.t5open();
	const l = await ev(`(() => { const zones = [document.querySelector("#reviews-tray"), document.querySelector("#review-strip"), document.querySelector("#reviews-btn")];
		const links = zones.flatMap((z) => [...z.querySelectorAll("a")]);
		const bad = links.filter((a) => { const m = /^http:\\/\\/localhost:8471\\/approve\\/(p-[a-z0-9]{10,40})$/.exec(a.getAttribute("href") ?? ""); return !m || a.closest("[data-plan]")?.dataset.plan !== m[1]; }).map((a) => a.getAttribute("href"));
		const approveBtn = zones.flatMap((z) => [...z.querySelectorAll("button")]).concat(zones[2]).filter((b) => /approve|touch id/i.test(b.textContent)).map((b) => b.textContent);
		const odd = document.querySelector('#approvals .plan[data-plan="p-T5 bad/shape"]');
		return { links: links.length, bad, approveBtn, odd: !!odd, oddLink: odd ? odd.querySelectorAll("a").length : -1 }; })()`);
	check("reviews: no approve button, the only link is the broker window for a PLAN_ID_RE id",
		l.links >= 1 && l.bad.length === 0 && l.approveBtn.length === 0 && l.odd && l.oddLink === 0, JSON.stringify(l));
});

test("reviews: openReview", mockChecks("reviews: openReview opens the tray at the card, or says the plan is no longer pending (with its status), or not in the current list"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T5_TRAY = h.T5_TRAY;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	// (openReview re-reads the list itself; the old runner's 1.5 s after each call is kept: it reads the tray once the call settled,
	// and the calls run one after another on one tray)
	await ev(`window.__mock.openReview("p-7f31aa00bb")`); await wait(1500);
	const a = await ev(`(() => { const c = document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]'); const t = ${T5_TRAY}; return { open: !t.hidden, focused: document.activeElement === c, note: t.querySelector(".reviews-note")?.textContent ?? "" }; })()`);
	await ev(`(document.querySelector("#reviews-btn").click(), true)`); await wait(150);
	// (the fixture's own recent ids are short placeholders, not of the broker's shape: an invented one of the right shape)
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t5denied0001", verb: "vm_clean_shutdown", status: "denied", summary: "T5 shut down web-04", created: new Date().toISOString(), decision: { at: new Date().toISOString() } }), true)`);
	const denied = "p-t5denied0001";
	await ev(`window.__mock.openReview(${JSON.stringify(denied)})`); await wait(1500);
	const b = await ev(`${T5_TRAY}.querySelector(".reviews-note")?.textContent ?? ""`);
	await ev(`window.__mock.openReview("p-t5unknown0001")`); await wait(1500);
	const c = await ev(`${T5_TRAY}.querySelector(".reviews-note")?.textContent ?? ""`);
	await ev(`window.__mock.openReview("not a plan")`); await wait(800);
	const d = await ev(`${T5_TRAY}.querySelector(".reviews-note")?.textContent ?? ""`);
	check("reviews: openReview opens the tray at the card, or says the plan is no longer pending (with its status), or not in the current list",
		a.open && a.focused && a.note === "" && !!denied && new RegExp(`^${denied} is no longer pending \\(\\w+\\)$`).test(b) && c === "p-t5unknown0001 is not in the current list" && d === "not a plan id",
		JSON.stringify({ a, denied, b, c, d }));
});

// Task 5 fix round 1 (review I2): the existing deny flow, run again with the tray OPEN: the card kept (the same node, buttons
// disabled) across a refresh while the deny is in flight, the outcome on show in the open tray, then the plan under recent
// decisions with its decision line.
test("reviews: deny with the tray open", mockChecks("reviews: with the tray open, deny keeps its busy card across a refresh, reports the outcome, and the plan moves to recent decisions"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T5_TRAY = h.T5_TRAY;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await h.t5open();
	const card = `document.querySelector('#approvals .plan[data-plan="p-7f31aa00bb"]')`;
	await ev(`(${card}.__t5 = 1, window.__mock.postDelay(1500), true)`);
	await ev(`[...${card}.querySelectorAll("button")].find((b) => b.textContent === "deny").click(), true`); await wait(300);
	await h.t5wake(600); // a refresh while the deny is in flight (the POST is held 1.5 s: these waits place the refresh inside it)
	const busy = await ev(`(() => { const c = ${card}; return !!c && c.__t5 === 1 && [...c.querySelectorAll("button")].every((b) => b.disabled) && c.getClientRects().length > 0; })()`);
	let outcome = "";
	for (let t0 = Date.now(); Date.now() - t0 < 5000 && !/Denied/.test(outcome); await wait(100)) outcome = await ev(`${card}?.querySelector(".outcome")?.textContent ?? ""`);
	const trayOpen = await ev(`${T5_TRAY}.hidden === false`);
	await ev(`window.__mock.postDelay(0)`); await wait(2500); // the card's own refresh 1.5 s after the answer
	await ev(`(document.querySelector("#approvals .recent-plans").open = true, true)`); await wait(150);
	const rec = await ev(`(() => { const r = [...document.querySelectorAll('#approvals .recent-plans .rv-plan')].find((x) => x.dataset.plan === "p-7f31aa00bb"); return r ? { text: r.querySelector(".rv-summary")?.textContent ?? "", decision: r.querySelector(".rv-decision")?.textContent ?? "", shown: r.getClientRects().length > 0 } : null; })()`);
	check("reviews: with the tray open, deny keeps its busy card across a refresh, reports the outcome, and the plan moves to recent decisions",
		busy && /Denied \(denied\)\. Nothing was changed\./.test(outcome) && trayOpen && !!rec && /Reboot db-01/.test(rec.text) && /^denied \d\d:\d\d$/.test(rec.decision) && rec.shown
		&& (await ev(`!${card}`)) === true, JSON.stringify({ busy, outcome, trayOpen, rec }));
});

// Task 5 fix round 1 (review I1): a failed Revoke or Withdraw gives its button back and says why, as deny and Stop do, even
// though reviews.js keeps the window card and the recent block while their contents are unchanged.
test("reviews: a failed revoke or withdraw", mockChecks(
	"reviews: a failed revoke gives the button back and shows the error (also after a refresh that keeps the card)",
	"reviews: a failed withdraw gives the button back and shows the error (also after a refresh that keeps the block)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await con.go(ATLAS);
	await netQuiet(con); // (the first reads have finished before the first wake or read: see p2-helpers.mjs netQuiet)
	await ev(`(window.__mock.misc.approvals.recent.unshift({ id: "p-t5approved01", verb: "vm_clean_reboot", status: "approved", summary: "T5 approved, not started", created: new Date().toISOString(), decision: { at: new Date().toISOString() } }), true)`);
	await h.t5wake(); await h.t5open();
	await ev(`window.__mock.failPost("/api/delegations/", true)`);
	const rv = `[...document.querySelectorAll("#approvals article.plan.window button")].find((b) => b.textContent === "revoke now")`;
	await ev(`${rv}.click(), true`); await wait(1200);
	const r1 = await ev(`(() => { const b = ${rv}; return { enabled: !!b && !b.disabled, error: b?.closest("article")?.querySelector(".act-outcome")?.textContent ?? "" }; })()`);
	await h.t5wake();
	const r2 = await ev(`(() => { const b = ${rv}; return !!b && !b.disabled; })()`);
	await ev(`window.__mock.failPost("/api/delegations/", false)`);
	check("reviews: a failed revoke gives the button back and shows the error (also after a refresh that keeps the card)",
		r1.enabled && /^Not done: /.test(r1.error) && r2, JSON.stringify({ r1, r2 }));
	await ev(`(document.querySelector("#approvals .recent-plans").open = true, window.__mock.failPost("/api/approvals/", true), true)`); await wait(150);
	const wd = `[...document.querySelectorAll('#approvals .recent-plans .rv-plan')].find((x) => x.dataset.plan === "p-t5approved01")`;
	await ev(`[...${wd}.querySelectorAll("button")].find((b) => b.textContent === "withdraw").click(), true`); await wait(1200);
	const w1 = await ev(`(() => { const r = ${wd}; const b = r && [...r.querySelectorAll("button")].find((x) => x.textContent === "withdraw"); return { enabled: !!b && !b.disabled, error: r?.querySelector(".act-outcome")?.textContent ?? "" }; })()`);
	await h.t5wake();
	const w2 = await ev(`(() => { const r = ${wd}; const b = r && [...r.querySelectorAll("button")].find((x) => x.textContent === "withdraw"); return !!b && !b.disabled; })()`);
	await ev(`window.__mock.failPost("/api/approvals/", false)`);
	check("reviews: a failed withdraw gives the button back and shows the error (also after a refresh that keeps the block)",
		w1.enabled && /^Not done: /.test(w1.error) && w2, JSON.stringify({ w1, w2 }));
});
