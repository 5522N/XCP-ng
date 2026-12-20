// p2-t9-transcript.spec.mjs: ui-test.mjs 2486-2710, Atlas phase 2 Task 9: the transcript and the conversation switcher.
// One scroll container (#transcript) follows new entries only while the reader is within 48 px of its bottom; scrolled up, new
// entries leave it where it is and the "N new ↓" pill counts them; the pill jumps to the bottom and leaves a return point; each
// conversation keeps its scroll position across switches; a transient drop replays duplicates without moving anything; a closed
// stream backs off and reconnects with the current after; "load earlier" prepends 100 older entries keeping the first visible one;
// Home/End/PageUp/PageDown scroll it with focus; a 200-entry backlog is appended in one batch with one layout read.
//
// One test per old t3section. Four old sections ("keys", "the dock hidden and the live box", "a closed stream", "switching keeps
// each conversation's place") ran on the page "following, pill and return point" left: ops open with 47 appended entries (taller
// than two boxes), at its bottom, no pill. Each loads that state itself (t9tall below), which is all those sections read.
// The small waits after a scroll, an append or a click are kept: the reads after them are intermediate values (positions, ids) that
// the checks compare with each other, so there is nothing to poll for.
import { test, expect, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { key120 } from "./p2-helpers.mjs";

const FLEET = "#theme=atlas&tab=fleet&dock=agent";

/** The state "following, pill and return point" left: ops on show with 47 new entries, read to the bottom, no pill. */
async function t9tall(con, h) {
	await con.go(FLEET); await h.t9ops();
	await con.ev(`window.__mock.appendEntries("ops", 47)`);
	await expect.poll(async () => (await h.t9ids()).length >= 47 && (await h.t9atBottom()), { timeout: 10_000 }).toBe(true);
	await con.wait(300); // (as the old 700 ms after an append: the follow-to-bottom has run)
}

test("transcript: following, pill and return point", mockChecks(
	"transcript: at the bottom, new entries keep it at the bottom",
	"transcript: scrolled up 300 px, 5 new entries leave scrollTop unchanged (±2) and the pill reads '5 new ↓'",
	"transcript: a transient drop replays duplicates: scrollTop unchanged, the pill count unchanged, no duplicate node",
	"transcript: the pill scrolls to the bottom and disappears, and the return point reads '↑ back to #<id>'",
	"transcript: the return point takes the reader back to the same first visible entry",
	"transcript: reaching the bottom by hand clears the pill"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T9 = h.T9;
	await con.go(FLEET);
	await h.t9ops();
	await ev(`window.__mock.appendEntries("ops", 40)`); await wait(700);
	check("transcript: at the bottom, new entries keep it at the bottom", await h.t9atBottom(), JSON.stringify(await h.t9m()));
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight - t.clientHeight - 300; return true; })()`); await wait(250);
	const s0 = (await h.t9m()).top;
	await ev(`window.__mock.appendEntries("ops", 5)`); await wait(700);
	const s1 = (await h.t9m()).top, p1 = await h.t9pill();
	check("transcript: scrolled up 300 px, 5 new entries leave scrollTop unchanged (±2) and the pill reads '5 new ↓'", Math.abs(s1 - s0) <= 2 && p1 === "5 new ↓", JSON.stringify({ s0, s1, p1 }));
	// Review Focus 1: the stream drops and EventSource reconnects with the ORIGINAL ?after= (0 here: ops was opened fresh), so the
	// server replays every entry; nothing may move, the pill may not count them and no entry may be drawn twice.
	const d0 = (await h.t9stats()).dups, n0 = (await h.t9ids()).length;
	await ev(`window.__mock.dropStream("ops", "transient", 800)`); await wait(2000); // measures: the drop, the reconnect and its replay
	const s2 = (await h.t9m()).top, p2 = await h.t9pill(), ids = await h.t9ids(), d1 = (await h.t9stats()).dups;
	check("transcript: a transient drop replays duplicates: scrollTop unchanged, the pill count unchanged, no duplicate node",
		Math.abs(s2 - s0) <= 2 && p2 === "5 new ↓" && ids.length === n0 && new Set(ids).size === ids.length && d1 - d0 >= n0, JSON.stringify({ s0, s2, p2, n0, n: ids.length, dupsReplayed: d1 - d0 }));
	const fv = await h.t9first();
	await ev(`document.querySelector("#new-pill").click(), true`); await wait(500);
	check("transcript: the pill scrolls to the bottom and disappears, and the return point reads '↑ back to #<id>'",
		(await h.t9atBottom()) && (await h.t9pill()) === null && (await h.t9ret()) === `↑ back to #${fv?.id}`, JSON.stringify({ fv, ret: await h.t9ret(), pill: await h.t9pill(), m: await h.t9m() }));
	await ev(`document.querySelector("#return-point").click(), true`); await wait(400);
	const fv2 = await h.t9first();
	check("transcript: the return point takes the reader back to the same first visible entry", fv2?.id === fv?.id && Math.abs(fv2.off - fv.off) <= 2 && (await h.t9ret()) === null, JSON.stringify({ fv, fv2 }));
	// Scrolling back to the bottom by hand clears a pill too (following again).
	await ev(`(() => { const t = ${T9}; t.scrollTop = 0; return true; })()`); await wait(200);
	await ev(`window.__mock.appendEntries("ops", 2)`); await wait(600);
	const p3 = await h.t9pill();
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight; return true; })()`); await wait(300);
	check("transcript: reaching the bottom by hand clears the pill", p3 === "2 new ↓" && (await h.t9pill()) === null, JSON.stringify({ p3, after: await h.t9pill() }));
});

test("transcript: keys", mockChecks("transcript: Home, End, PageUp and PageDown scroll it when it has focus"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con), T9 = h.T9;
	await t9tall(con, h);
	// (ops, Fleet on show: Home/End are the fleet's keys on the page, never while the transcript has focus)
	await ev(`(document.activeElement?.blur(), true)`); await key("j"); await key("j"); // a fleet cursor that Home/End would move
	const cur0 = await ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm ?? null`);
	await ev(`(${T9}.focus(), true)`);
	await key("Home"); await wait(150); const home = (await h.t9m()).top;
	await key("PageDown"); await wait(150); const pd = await h.t9m();
	await key("End"); await wait(150); const end = await h.t9atBottom();
	await key("PageUp"); await wait(150); const pu = await h.t9m();
	const cur1 = await ev(`document.querySelector("tr.vrow.is-cursor")?.dataset.vm ?? null`);
	check("transcript: Home, End, PageUp and PageDown scroll it when it has focus",
		home === 0 && pd.top > pd.ch * 0.5 && pd.top <= pd.ch && end && pu.sh - pu.ch - pu.top >= pu.ch * 0.5 && cur0 !== null && cur1 === cur0 && (await ev(`document.activeElement?.id`)) === "transcript",
		JSON.stringify({ home, pd, end, pu, cur0, cur1 }));
});

test("transcript: the dock hidden and the live box", mockChecks(
	"transcript: hidden behind the Inspector, new entries leave the reader's place and the pill counts them",
	"transcript: at the bottom, a run in the activity strip leaves the transcript's height alone and a new entry keeps it at the bottom"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, key = key120(con), T9 = h.T9;
	await t9tall(con, h);
	// The ResizeObserver's two jobs: a reader scrolled up whose dock is hidden (Inspector shown) while entries arrive finds the same
	// first visible entry and the pill counting them when the Agent comes back; a reader at the bottom stays there when the live
	// box (a multi-line partial answer) takes room from the transcript and an entry follows.
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight - t.clientHeight - 300; return true; })()`); await wait(250);
	const f0 = await h.t9first();
	await ev(`(document.activeElement?.blur(), true)`); await key("i"); await wait(300);
	const hidden = (await h.t9m()).ch === 0;
	await ev(`window.__mock.appendEntries("ops", 3)`); await wait(600);
	await key("c"); await wait(500);
	const f1 = await h.t9first(), p1 = await h.t9pill();
	check("transcript: hidden behind the Inspector, new entries leave the reader's place and the pill counts them",
		hidden && f1?.id === f0?.id && Math.abs(f1.off - f0.off) <= 2 && p1 === "3 new ↓", JSON.stringify({ hidden, f0, f1, p1 }));
	await ev(`document.querySelector("#new-pill").click(), true`); await wait(300);
	await ev(`document.querySelector("#return-point").hidden || document.querySelector("#return-point").click(), true`); await wait(200);
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight; return true; })()`); await wait(300);
	const ch0 = (await h.t9m()).ch;
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "one\\ntwo\\nthree\\nfour\\nfive\\nsix" }, { at: 400, entries: [{ role: "assistant", text: "A reply while the live box shows." }] }])`); await wait(1000);
	const m = await h.t9m(), bottom = await h.t9atBottom();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(400);
	// (Atlas Task 10: the live box became the activity strip, whose row is reserved: the transcript keeps its height.)
	check("transcript: at the bottom, a run in the activity strip leaves the transcript's height alone and a new entry keeps it at the bottom", m.ch === ch0 && bottom, JSON.stringify({ ch0, m, bottom }));
});

test("transcript: a closed stream", mockChecks("transcript: a closed stream backs off and reconnects with the current after"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await t9tall(con, h);
	const last = Math.max(...(await h.t9ids()));
	await ev(`window.__mock.dropStream("ops", "closed")`); await wait(1500); // measures: no reconnect within the first 1.5 s (the back-off)
	const early = await ev(`window.__mock.streamStates().filter((s) => s.conv === "ops" && s.readyState !== 2).length`);
	await wait(3000); // measures: the reconnect after the back-off
	const st = await ev(`window.__mock.streamStates().filter((s) => s.conv === "ops")`);
	check("transcript: a closed stream backs off and reconnects with the current after",
		early === 0 && st.length === 1 && new URL(st[0].url, "http://x").searchParams.get("after") === String(last), JSON.stringify({ early, st, last }));
});

test("transcript: switching keeps each conversation's place", mockChecks("transcript: each conversation keeps its scroll position across switches"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T9 = h.T9;
	await t9tall(con, h);
	// ops: somewhere in the middle; long-run: somewhere else; triage: at its bottom (short). Each comes back where it was.
	await ev(`(() => { const t = ${T9}; t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 3); return true; })()`); await wait(250);
	const fOps = await h.t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("long-run", 1500);
	await ev(`(() => { const t = ${T9}; t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2) + 7; return true; })()`); await wait(250);
	const fLong = await h.t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("triage");
	const triBottom = await h.t9atBottom();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("ops");
	const bOps = await h.t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("long-run", 1200);
	const bLong = await h.t9first();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("triage");
	const bTri = await h.t9atBottom();
	check("transcript: each conversation keeps its scroll position across switches",
		fOps && fLong && bOps?.id === fOps.id && Math.abs(bOps.off - fOps.off) <= 2 && bLong?.id === fLong.id && Math.abs(bLong.off - fLong.off) <= 2 && triBottom && bTri,
		JSON.stringify({ fOps, bOps, fLong, bLong, triBottom, bTri }));
});

test("transcript: load earlier and the backlog batch", mockChecks(
	"transcript: 200-entry backlog is appended in one batch (one layout read)",
	"load earlier: shown for the long conversation, prepends 100, keeps the first visible entry at the same offset (±2 px), and disappears when more is false",
	"load earlier: not shown for a short conversation"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T9 = h.T9;
	// A fresh page; a MutationObserver records every batch of entry nodes the transcript receives while long-run opens.
	await con.go(FLEET);
	await ev(`(() => { window.__t9batches = []; new MutationObserver((recs) => { for (const r of recs) { const n = [...r.addedNodes].filter((x) => x.dataset?.id).length; if (n) window.__t9batches.push(n); } }).observe(${T9}, { childList: true }); return true; })()`);
	const r0 = (await h.t9stats()).reads;
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("long-run", 1500);
	const batches = await ev(`window.__t9batches`), st = await h.t9stats();
	check("transcript: 200-entry backlog is appended in one batch (one layout read)",
		JSON.stringify(batches) === "[200]" && st.lastBatch?.size === 200 && st.lastBatch?.reads === 1, JSON.stringify({ batches, lastBatch: st.lastBatch, readsSinceOpen: st.reads - r0 }));
	const btn = () => ev(`(() => { const b = document.querySelector("#load-earlier"); return b && !b.hidden && b.getClientRects().length ? b.textContent : null; })()`);
	const label0 = await btn();
	await ev(`(() => { const t = ${T9}; t.scrollTop = 140; return true; })()`); await wait(250);
	const steps = [];
	for (let i = 0; i < 3; i++) {
		const f0 = await h.t9first(), n0 = (await h.t9ids()).length;
		await ev(`document.querySelector("#load-earlier").click(), true`); await wait(700);
		const f1 = await h.t9first(), ids = await h.t9ids();
		steps.push({ f0, f1, added: ids.length - n0, min: Math.min(...ids), sorted: ids.every((x, k) => !k || ids[k - 1] < x), shown: await btn() });
	}
	const okStep = (s) => s.f1?.id === s.f0?.id && Math.abs(s.f1.off - s.f0.off) <= 2 && s.sorted;
	check("load earlier: shown for the long conversation, prepends 100, keeps the first visible entry at the same offset (±2 px), and disappears when more is false",
		/before #251/.test(label0 ?? "") && steps.every(okStep) && steps[0].added === 100 && steps[0].min === 151 && steps[1].added === 100 && steps[1].min === 51 && steps[2].added === 50 && steps[2].min === 1
		&& steps[0].shown !== null && steps[1].shown !== null && steps[2].shown === null, JSON.stringify({ label0, steps }));
	// A short conversation never shows it.
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("triage");
	check("load earlier: not shown for a short conversation", (await btn()) === null);
});

test("switcher", mockChecks("switcher: lists conversations with last active; archive, restore, select and new conversation still work"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	await con.go(FLEET);
	await h.t9ops();
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200);
	const rows0 = await ev(`[...document.querySelectorAll("#conv-list button.conv")].map((b) => ({ name: b.dataset.conv, ago: b.querySelector(".conv-ago")?.textContent ?? "", dot: !!b.querySelector(".conv-new"), run: !!b.querySelector(".conv-run") }))`);
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150);
	// Activity in a conversation this page is not showing: the next refresh (a wake runs the 30 s job at once) dots it.
	await ev(`window.__mock.post("triage", "Something happened elsewhere", "t9-dot-1")`); await wait(2400);
	await ev(`document.dispatchEvent(new Event("visibilitychange")), true`); await wait(800);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(400);
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200);
	const rows1 = await ev(`[...document.querySelectorAll("#conv-list button.conv")].map((b) => ({ name: b.dataset.conv, dot: !!b.querySelector(".conv-new"), run: !!b.querySelector(".conv-run") }))`);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(400);
	const runOff = await ev(`!document.querySelector("#conv-list .conv-run")`);
	await h.t9open("triage");
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(200);
	const triDotAfter = await ev(`!!document.querySelector('#conv-list button.conv[data-conv="triage"] .conv-new')`);
	// Select, archive, restore and a new conversation still work (the full checks with their own names run earlier in part 1).
	await ev(`document.querySelector("#conv-select").click(), true`); await wait(100);
	const ticks = await ev(`document.querySelectorAll("#conv-list .conv-row input[type=checkbox]").length`);
	await ev(`document.querySelector('#conv-list .conv-row[data-conv="lab-03-setup"] input').click(), true`);
	await ev(`document.querySelector("#conv-archive").click(), true`); await wait(600);
	const archived = await ev(`!!document.querySelector('#conv-archived-list button.conv[data-conv="lab-03-setup"]')`);
	await ev(`document.querySelector('#conv-archived-list .conv-row[data-conv="lab-03-setup"] input').click(), true`);
	await ev(`document.querySelector("#conv-restore").click(), true`); await wait(600);
	const restored = await ev(`!!document.querySelector('#conv-list button.conv[data-conv="lab-03-setup"]')`);
	await ev(`document.querySelector("#conv-done").click(), true`); await wait(150);
	await ev(`(() => { const i = document.querySelector("#new-conv-name"); i.value = "t9-new"; document.querySelector("#new-conv").requestSubmit(); return true; })()`); await wait(300);
	const newTitle = await ev(`document.querySelector("#conv-title").textContent`);
	const r = (rows, n) => rows.find((x) => x.name === n) ?? {};
	check("switcher: lists conversations with last active; archive, restore, select and new conversation still work",
		rows0.length >= 4 && rows0.every((x) => /ago|never/.test(x.ago)) && rows0.every((x) => !x.dot) && !r(rows0, "ops").run
		&& r(rows1, "triage").dot && !r(rows1, "ops").dot && r(rows1, "ops").run && rows1.filter((x) => x.run).length === 1 && runOff && !triDotAfter
		&& ticks >= 3 && archived && restored && newTitle === "t9-new",
		JSON.stringify({ rows0, rows1, runOff, triDotAfter, ticks, archived, restored, newTitle }));
});

test("transcript: fix round 1", mockChecks(
	"transcript: opening a tool result at the bottom stops following: the next entry leaves scrollTop unchanged and the pill reads '1 new ↓'",
	"load earlier: a view restarted by a gap while older entries were loading drops the stale page (no hole, oldest kept)",
	"switcher: a failed list read at start keeps the remembered conversation (not ops)"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, T9 = h.T9;
	// Review I1: a reader at the bottom who opens a tool result (content grows in place, no scroll event) is no longer at the
	// bottom: the next entry must leave them where they are and count in the pill.
	await con.go(FLEET);
	await h.t9ops();
	const big = JSON.stringify(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`vm-${i}`, { pending: i, kernel: "6.12.0" }])));
	await ev(`window.__mock.streamRun("ops", [{ at: 0, entries: [{ role: "toolResult", tool: "vm_inventory", text: ${JSON.stringify(big)} }] }])`); await wait(600);
	await ev(`(() => { const t = ${T9}; t.scrollTop = t.scrollHeight; return true; })()`); await wait(300);
	const atB = await h.t9atBottom();
	await ev(`(() => { const d = [...document.querySelectorAll("#transcript details.result")].at(-1); d.open = true; return true; })()`); await wait(400);
	const s0 = (await h.t9m()).top;
	await ev(`window.__mock.appendEntries("ops", 1)`); await wait(700);
	const s1 = (await h.t9m()).top, p1 = await h.t9pill();
	check("transcript: opening a tool result at the bottom stops following: the next entry leaves scrollTop unchanged and the pill reads '1 new ↓'",
		atB && Math.abs(s1 - s0) <= 2 && p1 === "1 new ↓", JSON.stringify({ atB, s0, s1, p1 }));

	// Review Minor 2: a hole restart (more than 200 entries arrived while the stream was closed) while "load earlier" is in flight:
	// the stale older page must not be prepended onto the restarted view.
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("long-run", 1500);
	await ev(`window.__mock.entriesDelay(5000)`);
	await ev(`document.querySelector("#load-earlier").click(), true`); await wait(100);
	await ev(`window.__mock.dropStream("long-run", "closed")`);
	await ev(`window.__mock.appendEntries("long-run", 250)`); await wait(6500); // measures: the 5 s held page lands after the restart
	await ev(`window.__mock.entriesDelay(0)`);
	const ids = await h.t9ids(), label = await ev(`(() => { const b = document.querySelector("#load-earlier"); return b && !b.hidden ? b.textContent : null; })()`);
	check("load earlier: a view restarted by a gap while older entries were loading drops the stale page (no hole, oldest kept)",
		ids.length === 200 && Math.min(...ids) >= 1000 && ids.every((x, k) => !k || ids[k - 1] < x) && label === `load earlier entries (before #${Math.min(...ids)})`,
		JSON.stringify({ n: ids.length, min: Math.min(...ids), max: Math.max(...ids), label }));

	// Review Minor 1: the agent not answering the list reads at start keeps the remembered conversation (here triage).
	await ev(`document.querySelector("#conv-switch").click(), true`); await wait(150); await h.t9open("triage");
	await con.go(`${FLEET}&convfail=2`);
	const title = await ev(`document.querySelector("#conv-title").textContent`), stored = await ev(`localStorage.getItem("vmh-conv")`);
	check("switcher: a failed list read at start keeps the remembered conversation (not ops)", title === "triage" && stored === "triage", JSON.stringify({ title, stored }));
});
