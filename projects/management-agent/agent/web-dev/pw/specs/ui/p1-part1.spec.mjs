// p1-part1.spec.mjs: ui-test.mjs part 1, lines 94-363 (as last changed at 142db0a), the checks the trial (t0-*) did not port:
// the inventory refresh (409/429 on the mock's real timers), grouping and persistence across a reload, Enter on a summary, the
// running host-plan cards' Stop and job lines, the inspector's stop panel, a send with its streamed reply, theme and density,
// and the dock's handle (drag, keyboard, reload).
//
// The old runner drove ONE page through all of these. Each test here starts from the load the old block ran on (the same hash,
// so the same stored preferences: mock-shim.js writes them from the hash) and replays, as unnamed setup, only the steps its
// checks build on. Fixed settles before a check became checkPoll; waits that measure time stay, each with a comment.
import { test, mockChecks, expect } from "../../lib/fixtures.mjs";

/** Poll fn() until pred(value) holds or `timeout` passes; returns the last value (never throws: the check that reads it decides). */
async function pollValue(fn, pred, timeout = 8000, step = 100) {
	let v;
	for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, step))) { v = await fn(); if (pred(v) || Date.now() - t0 >= timeout) return v; }
}

test("inventory refresh: started, 409 while it runs, 429 within 2 minutes", mockChecks("collect now starts", "a second collect while running shows the 409 text",
	"collect again within 2 minutes shows the 429 text"), async ({ con, checkPoll }) => {
	test.setTimeout(90_000);
	const { ev } = con;
	await con.go("#theme=dark&tab=fleet");
	const out = () => ev(`document.querySelector("#fleet-refresh-out").textContent`);
	await ev(`document.querySelector("#fleet-collect").click(), true`);
	await checkPoll("collect now starts", async () => /Collecting/.test(await out()), true, { detail: out });
	// measures: the runner's timeline on the mock's real 20 s collection: the second click at 3.7 s (inside it), the third at
	// 21.7 s (after it, inside the 2 minutes): 500 + 3200 ms here, 500 + 17,500 ms below, as the runner did.
	await con.wait(500);
	await con.wait(3200);
	await ev(`document.querySelector("#fleet-collect").click(), true`);
	await checkPoll("a second collect while running shows the 409 text", async () => /Already collecting/.test(await out()), true, { detail: out });
	await con.wait(500);
	await con.wait(17_500); // measures: the mock's real 17.5 s timer (the collect has ended; the 2-minute window has not)
	await ev(`document.querySelector("#fleet-collect").click(), true`);
	await checkPoll("collect again within 2 minutes shows the 429 text", async () => /under 2 minutes/.test(await out()), true, { detail: out });
});

test("grouping, persistence across a reload, Enter on a summary", mockChecks("all groups collapsed: no 'no VM matches' row", "search and group-by survive a reload",
	"Enter on a summary opens it and leaves the inspector shut"), async ({ con, check, checkPoll }) => {
	const { ev, key, inspTitle, rowNames } = con;
	await con.go("#theme=dark&tab=fleet");
	// Grouping: collapse every group; the table must not claim that nothing matches.
	await ev(`(() => { const s = document.querySelectorAll(".fleet-tools select")[1]; s.value = "network"; s.dispatchEvent(new Event("change")); return true; })()`);
	await ev(`document.querySelectorAll(".grp-btn").forEach((b) => b.click()), true`);
	// A "no row" check: settle first (every row gone), then the runner's 200 ms in which a late "no VM matches" row would appear, then one read.
	await expect.poll(async () => (await rowNames()).length).toBe(0);
	await con.wait(200);
	check("all groups collapsed: no 'no VM matches' row", (await ev(`document.querySelectorAll("#fleet-body tr.empty").length`)) === 0 && (await rowNames()).length === 0);
	// Persistence across a reload (no hash this time, so the stored view is what loads).
	await ev(`(() => { const q = document.querySelector("#fleet-q"); q.value = "ci-"; q.dispatchEvent(new Event("input")); return true; })()`);
	await con.go("", { query: "reload=1" });
	check("search and group-by survive a reload", (await ev(`document.querySelector("#fleet-q").value`)) === "ci-" && (await ev(`document.querySelectorAll(".fleet-tools select")[1].value`)) === "network");
	// Enter on a <summary> in the transcript must open it, not the inspector.
	await ev(`(() => { const s = document.querySelector("#transcript details summary"); s.tabIndex = 0; s.focus(); return true; })()`);
	await key("Enter");
	// "leaves the inspector shut": settle (the summary open), then the runner's 200 ms in which a wrongly opened inspector would show, then one read.
	await expect.poll(() => ev(`document.querySelector("#transcript details").open`)).toBe(true);
	await con.wait(200);
	check("Enter on a summary opens it and leaves the inspector shut", (await ev(`document.querySelector("#transcript details").open`)) === true && (await inspTitle()) === null);
});

/** Wait until fn() returns the same value on two reads `ms` apart (a layout that has stopped moving); at most `timeout`. */
async function settled(fn, ms = 150, timeout = 5000) {
	let a = await fn();
	for (const t0 = Date.now(); Date.now() - t0 < timeout;) { await new Promise((r) => setTimeout(r, ms)); const b = await fn(); if (b === a) return b; a = b; }
	return a;
}

/** The load the old blocks from line 253 on ran on: the cold network tab with db-01 opened from the hash (the dock switches to
 *  the Inspector once the selection lands), then the runner's Esc (line 259) that cleared the selection again. */
async function coldNetwork(con) {
	await con.go("#theme=dark&tab=network&vm=db-01");
	await expect.poll(con.inspTitle).toBe("db-01");
	await expect.poll(con.dockMode).toBe("inspector");
	await con.key("Escape");
	await expect.poll(con.inspTitle).toBe(null);
}

const runCard = (id) => `document.querySelector('#approvals article.plan.running[data-plan="${id}"]')`;

test("running host_maintenance card: Stop confirmed POSTs the stop", mockChecks("Stop asks confirm, then POSTs /api/plans/<id>/stop"), async ({ con, checkPoll }) => {
	const { ev } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	await expect.poll(() => ev(`!!${runCard("p-hm9run0001")}?.querySelector("button.btn.stop")`)).toBe(true);
	// Setup replayed from the old chain (its condition counts two confirms): the first Stop, declined.
	await ev(`(window.__confirms = [], window.confirm = (m) => { window.__confirms.push(m); return false; }, window.__mock.stopLog.length = 0, true)`);
	await ev(`${runCard("p-hm9run0001")}.querySelector("button.btn.stop").click(), true`);
	await expect.poll(() => ev(`window.__confirms.length`)).toBe(1);
	await ev(`(window.confirm = (m) => { window.__confirms.push(m); return true; }, true)`);
	await ev(`${runCard("p-hm9run0001")}.querySelector("button.btn.stop").click(), true`);
	await checkPoll("Stop asks confirm, then POSTs /api/plans/<id>/stop",
		() => ev(`window.__confirms.length === 2 && window.__mock.stopLog.length === 1 && window.__mock.stopLog[0].path === "/api/plans/p-hm9run0001/stop" && /Stop requested/.test(${runCard("p-hm9run0001")}.querySelector(".stop-outcome").textContent)`), true);
});

test("new running cards: job lines at once, and a slow /api/delegations does not freeze them", mockChecks("a new running card shows its job lines within about a second of appearing",
	"a slow /api/delegations does not freeze the job lines (the timer outlives the detached first ticks)"), async ({ con, check }) => {
	test.setTimeout(120_000);
	const { ev } = con;
	await con.go("#theme=dark&tab=network&vm=db-01");
	// Fix round 1 (I2): a NEW running card shows its job lines as soon as it is on the page (its first read must not be skipped
	// for a card that is not attached yet), and a slow /api/delegations (which sits between building and attaching the card)
	// must not stop the refresh timer: later changes of the job log still arrive.
	const jobText = (id) => ev(`${runCard(id)}?.querySelector("pre")?.textContent ?? "(no card)"`);
	await ev(`window.__mock.addRunning("p-hm9run0003", "first line for card three"), true`);
	await pollValue(() => jobText("p-hm9run0003"), (t) => t !== "(no card)", 15_000, 500); // the runner's bounded wait for the card (30 x 500 ms)
	await con.wait(1000); // measures: "within about a second of appearing"
	check("a new running card shows its job lines within about a second of appearing", (await jobText("p-hm9run0003")) === "first line for card three", await jobText("p-hm9run0003"));
	await ev(`(window.__mock.delegationsDelay.ms = 7000, window.__mock.addRunning("p-hm9run0004", "slow card first"), true)`);
	await pollValue(() => jobText("p-hm9run0004"), (t) => t !== "(no card)", 30_000, 500); // the runner's bounded wait (60 x 500 ms)
	await ev(`(window.__mock.delegationsDelay.ms = 0, window.__mock.setJob("p-hm9run0004", "slow card second"), true)`);
	await con.wait(14_000); // measures: overlapping slow renders (the runner's 14 s): a card built later may be the one that ends up attached
	check("a slow /api/delegations does not freeze the job lines (the timer outlives the detached first ticks)", (await jobText("p-hm9run0004")) === "slow card second", await jobText("p-hm9run0004"));
});

test("the inspector's stop panel: short reason, sandbox at once, other VM waits for Touch ID", mockChecks("stop refuses a reason under 5 characters", "a sandbox stop runs at once",
	"any other VM's stop waits for Touch ID, and points at the reviews tray"), async ({ con, checkPoll }) => {
	const { ev, key } = con;
	await coldNetwork(con);
	await ev(`document.querySelector('.tabs [data-tab="fleet"]').click(), true`);
	await expect.poll(() => ev(`!!document.querySelector('tr.vrow[data-vm="sbx-alpha-01"]')`)).toBe(true);
	await ev(`document.querySelector('tr.vrow[data-vm="sbx-alpha-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("sbx-alpha-01");
	await key("7");
	await expect.poll(() => ev(`!!document.querySelector("#insp-body .stop-panel button")`)).toBe(true);
	const outcome = () => ev(`document.querySelector("#insp-body .stop-panel .outcome").textContent`);
	await ev(`[...document.querySelectorAll("#insp-body .stop-panel button")][0].click(), true`);
	await checkPoll("stop refuses a reason under 5 characters", async () => /5 characters/.test(await outcome()), true, { detail: outcome });
	await ev(`(() => { const i = document.querySelector("#insp-body .stop-panel input"); i.value = "probing the backend"; return true; })()`);
	await ev(`[...document.querySelectorAll("#insp-body .stop-panel button")][0].click(), true`);
	await checkPoll("a sandbox stop runs at once", async () => /Stopping: plan/.test(await outcome()), true, { detail: outcome });
	await ev(`document.querySelector('tr.vrow[data-vm="web-01"]').click(), true`);
	await expect.poll(con.inspTitle).toBe("web-01");
	await expect.poll(() => ev(`!!document.querySelector("#insp-body .stop-panel input")`)).toBe(true);
	await ev(`(() => { const i = document.querySelector("#insp-body .stop-panel input"); i.value = "sending spam"; return true; })()`);
	await ev(`[...document.querySelectorAll("#insp-body .stop-panel button")][0].click(), true`);
	// (Ruling T5-b: the text points at the reviews tray, where the card now lives, never "under approvals".)
	await checkPoll("any other VM's stop waits for Touch ID, and points at the reviews tray", async () => { const t = await outcome(); return /Waiting for your Touch ID/.test(t) && /reviews tray/.test(t) && !/under approvals/.test(t); }, true, { detail: outcome });
});

test("send shows the message and the streamed reply", mockChecks("send shows the message and the streamed reply"), async ({ con, checkPoll }) => {
	const { ev } = con;
	await coldNetwork(con);
	await expect.poll(() => ev(`document.querySelectorAll("#transcript .msg").length`)).toBeGreaterThan(0);
	const msgs = await ev(`document.querySelectorAll("#transcript .msg").length`);
	await ev(`(() => { const p = document.querySelector("#prompt"); p.value = "hello from the test"; document.querySelector("#composer").requestSubmit(); return true; })()`);
	// Atlas Task 10: while the reply streams, it is in the activity strip (labelled, not saved yet) and NOT in the transcript; once
	// saved it is in the transcript and the strip names it as the last saved entry. The runner read the mid-stream state at 800 ms;
	// here it is read as soon as the strip shows the running tool (bounded by 3 s), the same moment of the stream.
	const midExpr = `(() => { const t = (s) => document.querySelector(s)?.textContent ?? null; return { label: t("#act-label"), partial: t("#act-partial"), tools: [...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent), msgs: document.querySelectorAll("#transcript .msg").length }; })()`;
	const sendMid = await pollValue(() => ev(midExpr), (m) => m.label === "agent working · not saved yet" && /Looking at the inventory/.test(m.partial ?? "") && /^vm_inventory · running/.test(m.tools[0] ?? ""), 3000, 50);
	let sendEnd = null;
	await checkPoll("send shows the message and the streamed reply", async () => {
		sendEnd = await ev(`(() => { const last = [...document.querySelectorAll("#transcript .msg.agent")].at(-1); return { msgs: document.querySelectorAll("#transcript .msg").length, text: last?.textContent ?? "", id: last?.dataset.id ?? null, saved: document.querySelector("#act-saved")?.textContent ?? null }; })()`);
		return sendMid.label === "agent working · not saved yet" && /Looking at the inventory/.test(sendMid.partial ?? "") && /^vm_inventory · running/.test(sendMid.tools[0] ?? "") && sendMid.msgs === msgs + 1
			&& sendEnd.msgs === msgs + 2 && /mock-up/.test(sendEnd.text) && sendEnd.saved !== null && sendEnd.saved.startsWith(`last saved: agent · #${sendEnd.id} · `);
	}, true, { detail: () => JSON.stringify({ msgs, sendMid, sendEnd: sendEnd && { ...sendEnd, text: sendEnd.text.slice(0, 40) } }) });
});

test("theme toggles; density switches in the account menu", mockChecks("theme toggles", "density switches (the account menu's control)"), async ({ con, checkPoll }) => {
	const { ev } = con;
	await coldNetwork(con);
	const theme0 = await ev(`document.documentElement.dataset.theme`);
	await ev(`document.querySelector("#theme").click(), true`);
	await checkPoll("theme toggles", async () => (await ev(`document.documentElement.dataset.theme`)) !== theme0, true);
	// Atlas Task 3: density lives in the header's account menu.
	await ev(`document.querySelector('#account-menu .seg-opt[data-density="default"]')?.click(), true`);
	await checkPoll("density switches (the account menu's control)", () => ev(`document.documentElement.dataset.density`), "default");
	await ev(`document.querySelector('#account-menu .seg-opt[data-density="compact"]')?.click(), true`);
});

test("the dock's handle: drag, keyboard, width across a reload", mockChecks("dragging the handle widens the dock", "→ on the handle narrows it by 40 px", "the width survives a reload"), async ({ con, page, check, checkPoll }) => {
	const { ev } = con;
	await coldNetwork(con);
	// Layout: drag the dock's handle, keyboard on the handle, persistence across a reload (Atlas Task 2: the dock replaces the
	// panel; its width is the shown mode's, here the Agent's).
	await ev(`document.querySelector("#dock-agent-btn")?.click(), true`);
	await expect.poll(con.dockShown).toBe("agent");
	const dockW = () => ev(`document.querySelector("#dock")?.getBoundingClientRect().width ?? -1`);
	// (the runner's 200 ms settle: the click re-lays the dock out at the Agent's width; wait until the width holds for 150 ms)
	await settled(dockW);
	const w0 = await dockW();
	const hx = await ev(`(() => { const r = document.querySelector("#dock-handle")?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + 200] : [0, 0]; })()`);
	await page.mouse.move(hx[0], hx[1]);
	await page.mouse.down();
	for (let d = 20; d <= 200; d += 20) await page.mouse.move(hx[0] - d, hx[1]);
	await page.mouse.up();
	let w1 = w0;
	await checkPoll("dragging the handle widens the dock", async () => { w1 = await dockW(); return Math.abs(w1 - w0 - 200) <= 4; }, true, { detail: () => `${Math.round(w0)} → ${Math.round(w1)}` });
	await ev(`document.querySelector("#dock-handle")?.focus(), true`);
	await con.key("ArrowRight");
	let w2 = w1;
	await checkPoll("→ on the handle narrows it by 40 px", async () => { w2 = await dockW(); return Math.abs(w1 - w2 - 40) <= 2; }, true, { detail: () => `${Math.round(w1)} → ${Math.round(w2)}` });
	await con.go("", { query: "reload=2" });
	check("the width survives a reload", Math.abs((await dockW()) - w2) <= 2 && (await con.dockMode()) === "agent", `${Math.round(w2)} → ${Math.round(await dockW())}`);
});
