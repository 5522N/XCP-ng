// p2-t10-activity.spec.mjs: ui-test.mjs 2711-2858 and 3461-3481, Atlas phase 2 Task 10: the activity strip. The run in progress
// lives in a transient strip above the composer (#activity), never in the transcript: labelled "agent working · not saved yet",
// the partial rendered as rich text at most 4 times a second, the tools as rows that go running → finished with an "observed"
// duration, and the last durable entry. Its row is reserved, so the transcript's height never changes. The agent's state word
// (strip, #run-state and the header's agent chip) comes from the live events only.
// Every wait in these sections is placed against a scripted stream run (window.__mock.streamRun's `at` times): each read samples
// the strip at a known point of the script, so the waits MEASURE time and stay as the old runner had them.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { t10 } from "./p2-helpers.mjs";

const FLEET = "#theme=atlas&tab=fleet&dock=agent";

test("activity: a run in the strip", mockChecks(
	"activity: the strip is labelled 'agent working · not saved yet', shows the partial as rendered markdown (a <strong> from **bold**), at most 4 renders a second",
	"activity: tool rows go running → finished with an observed duration",
	"activity: a durable assistant entry mid-run lands in the transcript once (by id) and the strip says 'last saved: agent · #<id> · HH:MM:SS'",
	"activity: the transcript never holds a provisional node: its .msg count changes only with durable entries",
	"activity: when busy ends the strip shows only the last saved line"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, { T10S, t10text, t10stats, T10_SAVED_RE } = t10(con), T9 = h.T9;
	await con.go(FLEET);
	await h.t9ops();
	// Every node added to the transcript while the run streams (an entry carries data-id; anything else is a provisional node).
	await ev(`(() => { window.__t10adds = []; new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) if (n.nodeType === 1) window.__t10adds.push(n.dataset?.id ? Number(n.dataset.id) : "no id: " + n.className); }).observe(${T9}, { childList: true }); return true; })()`);
	const msg0 = await ev(`document.querySelectorAll("#transcript .msg").length`), ch0 = (await h.t9m()).ch;
	const strip0 = await ev(`(() => { const s = ${T10S}; return s ? Math.round(s.getBoundingClientRect().height) : null; })()`);
	// 40 live events 50 ms apart (20 a second): a growing partial with **bold**; vm_inventory runs for the first second, then leaves
	// the list; a durable assistant entry lands at 1050 ms; busy ends at 2400 ms.
	const steps = Array.from({ length: 40 }, (_, i) => ({ at: i * 50, busy: true, partial: `**Patch levels** first: ${"checked ".repeat(i + 1)}`, tools: i < 20 ? [{ name: "vm_inventory", status: "running" }] : [] }));
	steps.push({ at: 1050, entries: [{ role: "assistant", text: "A durable answer mid-run." }] });
	steps.push({ at: 2400, busy: false });
	const p0 = (await t10stats())?.paints ?? 0;
	await ev(`window.__mock.streamRun("ops", ${JSON.stringify(steps)})`); await wait(600); // measures: 600 ms into the script
	const label = await t10text("#act-label"), strong = await ev(`document.querySelector("#act-partial strong")?.textContent ?? null`);
	const rowRun = await ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent)`);
	const ch1 = (await h.t9m()).ch;
	await wait(800); // 1400 ms: the tool has left the list, the durable entry has landed
	const rowFin = await ev(`[...document.querySelectorAll("#act-tools .act-tool")].map((r) => r.textContent)`);
	const saved = await t10text("#act-saved");
	const lastAgent = await ev(`Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0)`);
	const once = await ev(`(() => { const id = Number([...document.querySelectorAll("#transcript .msg.agent")].at(-1)?.dataset.id ?? 0); return document.querySelectorAll('#transcript [data-id="' + id + '"]').length; })()`);
	const midText = await ev(`${T10S}.textContent`);
	await wait(1600); // 3000 ms: busy has ended
	const st = await t10stats(), ch2 = (await h.t9m()).ch;
	const paints = (st?.paints ?? 0) - p0, times = st?.times ?? [];
	let maxPerSecond = 0;
	for (const t of times) maxPerSecond = Math.max(maxPerSecond, times.filter((x) => x >= t && x < t + 1000).length);
	const endText = await ev(`(${T10S}?.innerText ?? "").trim()`), savedEnd = await t10text("#act-saved");
	const adds = await ev(`window.__t10adds`), msg1 = await ev(`document.querySelectorAll("#transcript .msg").length`);
	check("activity: the strip is labelled 'agent working · not saved yet', shows the partial as rendered markdown (a <strong> from **bold**), at most 4 renders a second",
		label === "agent working · not saved yet" && strong === "Patch levels" && paints >= 3 && maxPerSecond <= 4 && strip0 > 0 && ch1 === ch0 && ch2 === ch0,
		JSON.stringify({ label, strong, paints, maxPerSecond, strip0, ch0, ch1, ch2 }));
	check("activity: tool rows go running → finished with an observed duration",
		rowRun.length === 1 && /^vm_inventory · running · since \d\d:\d\d:\d\d$/.test(rowRun[0]) && rowFin.length === 1 && /^vm_inventory · finished · observed \d+\.\d s$/.test(rowFin[0]),
		JSON.stringify({ rowRun, rowFin }));
	const m = T10_SAVED_RE.exec(saved ?? "");
	check("activity: a durable assistant entry mid-run lands in the transcript once (by id) and the strip says 'last saved: agent · #<id> · HH:MM:SS'",
		!!m && Number(m[1]) === lastAgent && once === 1 && !/A durable answer mid-run/.test(midText ?? ""), JSON.stringify({ saved, lastAgent, once }));
	check("activity: the transcript never holds a provisional node: its .msg count changes only with durable entries",
		adds.length === 1 && adds[0] === lastAgent && msg1 === msg0 + 1, JSON.stringify({ adds, msg0, msg1 }));
	check("activity: when busy ends the strip shows only the last saved line",
		!!savedEnd && endText === savedEnd && T10_SAVED_RE.test(savedEnd), JSON.stringify({ endText, savedEnd }));
});

test("activity: compacting, retry and stopped", mockChecks("activity: compacting, retry and 'stopped: <reason>' read as such; the agent chip says the same"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, { t10text, t10chip, t10run } = t10(con);
	await con.go(FLEET);
	await h.t9ops();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, compacting: "threshold, blocking" }])`); await wait(700);
	const c = { strip: await t10text("#act-state"), chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, retry: "model request timed out" }])`); await wait(700);
	const r = { strip: await t10text("#act-state"), chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false, failure: "aborted: stopped by the owner" }])`); await wait(700);
	const s = { strip: await t10text("#act-state"), chip: await t10chip(), run: await t10run(), saved: await t10text("#act-saved") };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(700);
	const idle = { chip: await t10chip(), run: await t10run(), state: await t10text("#act-state") };
	check("activity: compacting, retry and 'stopped: <reason>' read as such; the agent chip says the same",
		c.strip === "compacting the conversation (threshold, blocking)" && c.chip === "agent · compacting" && c.run === "compacting"
		&& r.strip === "model request failed, retrying: model request timed out" && r.chip === "agent · retrying" && r.run === "retrying"
		// (the header chip may show its compact form, "agent · stopped", when the header has no room: ruling FR-A3; its title has the whole word)
		&& s.strip === "stopped: aborted: stopped by the owner" && ["agent · stopped: aborted: stopped by the owner", "agent · stopped"].includes(s.chip) && s.run === "stopped: aborted: stopped by the owner"
		&& idle.chip === "agent · idle" && idle.run === "idle" && idle.state === null,
		JSON.stringify({ c, r, s, idle }));
});

test("activity: a stream drop", mockChecks("activity: after a stream drop the agent chip says unknown and #run-state 'unknown (stream reconnecting)', not the last state"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, { t10text, t10chip, t10run } = t10(con);
	await con.go(FLEET);
	await h.t9ops();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Reading the backups", tools: [{ name: "backup_status", status: "running" }] }])`); await wait(700);
	const before = { chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.dropStream("ops", "transient", 2500)`); await wait(300);
	const during = { chip: await t10chip(), run: await t10run(), state: await t10text("#act-state"), partial: await t10text("#act-partial") };
	await wait(3500);
	const after = { chip: await t10chip(), run: await t10run() };
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(600);
	// (final review A6: the header chip says "unknown" beside the stream chip, which names the reconnect; #run-state says why)
	check("activity: after a stream drop the agent chip says unknown and #run-state 'unknown (stream reconnecting)', not the last state",
		before.chip === "agent · working" && during.chip === "agent · unknown" && during.run === "unknown (stream reconnecting)"
		&& during.state === "unknown until the stream reconnects" && !during.partial && after.chip === "agent · working",
		JSON.stringify({ before, during, after }));
});

test("activity: header room in every agent state (ruling FR-A3; final review A3, A6)", mockChecks(
	"activity: at 1440 px with the agent idle at most 2 chips fold (never the agent chip: Task 22) and reviews, window, lock and Watch stay on show",
	"activity: at 1440 px with the agent busy the agent chip stays on show and at most 2 chips fold",
	"activity: at 1440 px with the agent waiting for approval the agent chip stays on show (whole or compact, the whole word in its title and #run-state) and at most 2 chips fold",
	"activity: at 1440 px a long 'stopped: <reason>' stays on show (cut at 48 characters, or compact) with at most 2 chips folded; #run-state has it cut at 48 and the title whole",
	"activity: at 1440 px while the stream reconnects at most 2 chips fold too (final review A6: no exemption), the agent chip says unknown and #run-state why"), async ({ con, page, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con;
	// Ruling FR-A3 (supersedes T4-a's order): in the T4-a setup at 1440 px (the longest lock holder, a Watch count, the mock-up tag) at
	// most 2 chips go under +N, chosen from the model, the agent chip ONLY while idle, health and the mock-up's tag; reviews, window,
	// lock, the Watch problems and the agent chip while consequential (busy, waiting, stopped, unknown) stay on show; nothing on show
	// is clipped or overlaps. One check per state: idle, busy, waiting (a parked change tool), stopped, and stream reconnecting.
	const LONG = "broker-plan:p-t4lockholder000a1x host_maintenance reboot (guests down, XO last, Arc checked)";
	const room = () => ev(`(() => {
		const t = document.querySelector("#status-tags"), r = t.getBoundingClientRect();
		const all = [document.querySelector("#chip-agent"), ...t.querySelectorAll(".chip")].filter(Boolean);
		const on = all.filter((c) => c.getClientRects().length && !c.classList.contains("chip-off")), boxes = on.map((c) => c.getBoundingClientRect());
		const clipped = on.filter((c, i) => (c.id !== "chip-agent" && (boxes[i].left < r.left - 0.5 || boxes[i].right > r.right + 0.5)) || c.scrollWidth > c.clientWidth + 1).map((c) => c.id);
		const overlap = boxes.some((b, i) => boxes.some((o, j) => j > i && b.left < o.right - 0.5 && o.left < b.right - 0.5));
		const off = all.filter((c) => c.classList.contains("chip-off")).map((c) => c.id || "extra");
		const safeHidden = ["reviews-btn", "chip-window", "chip-lock", "watch-tag"].filter((id) => { const c = document.querySelector("#" + id); return !c || c.classList.contains("chip-off") || !c.getClientRects().length; });
		const hb = document.querySelector("header.top").getBoundingClientRect();
		return { off, safeHidden, clipped, overlap, headerFits: document.querySelector("header.top").scrollWidth <= hb.width + 1, agent: document.querySelector("#chip-agent").textContent, agentTitle: document.querySelector("#chip-agent").title, run: document.querySelector("#run-state").textContent, stream: document.querySelector("#chip-stream").textContent, more: document.querySelector("#chip-more").hidden ? null : document.querySelector("#chip-more").textContent };
	})()`);
	// (Task 22, Codex 004-05: the agent chip never folds, idle included)
	const fine = (x) => x.off.length <= 2 && x.safeHidden.length === 0 && x.clipped.length === 0 && !x.overlap && x.headerFits
		&& x.off.every((id) => ["chip-model", "chip-health", "extra"].includes(id)) && (x.off.length === 0 || x.off.includes("chip-model"));
	await page.setViewportSize({ width: 1440, height: 900 });
	await con.go("#theme=atlas&tab=environment&dock=agent");
	await h.t9ops();
	await ev(`(window.__mock.misc.lock = { held: true, info: { holder: ${JSON.stringify(LONG)} } }, document.dispatchEvent(new Event("visibilitychange")), true)`); await wait(1500);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(700);
	const idle = await room();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(700);
	const busy = await room();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }])`); await wait(700);
	const waiting = await room();
	const reason = "max_turns: the run reached its limit of turns before the answer was finished";
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false, failure: ${JSON.stringify(reason)} }])`); await wait(700);
	const stopped = await room();
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: true, partial: "Working" }])`); await wait(500);
	await ev(`window.__mock.dropStream("ops", "transient", 2500)`); await wait(400);
	const down = await room();
	await wait(3500);
	await ev(`window.__mock.streamRun("ops", [{ at: 0, busy: false }])`); await wait(500);
	check("activity: at 1440 px with the agent idle at most 2 chips fold (never the agent chip: Task 22) and reviews, window, lock and Watch stay on show", fine(idle) && idle.agent === "agent · idle", JSON.stringify(idle));
	check("activity: at 1440 px with the agent busy the agent chip stays on show and at most 2 chips fold", fine(busy) && busy.agent === "agent · working", JSON.stringify(busy));
	check("activity: at 1440 px with the agent waiting for approval the agent chip stays on show (whole or compact, the whole word in its title and #run-state) and at most 2 chips fold",
		fine(waiting) && ["agent · waiting for approval", "agent · approval"].includes(waiting.agent) && waiting.agentTitle.startsWith("waiting for approval") && waiting.run === "waiting for approval", JSON.stringify(waiting));
	check("activity: at 1440 px a long 'stopped: <reason>' stays on show (cut at 48 characters, or compact) with at most 2 chips folded; #run-state has it cut at 48 and the title whole",
		fine(stopped) && [`agent · ${("stopped: " + reason).slice(0, 47)}…`, "agent · stopped"].includes(stopped.agent) && stopped.agentTitle.startsWith(`stopped: ${reason}`) && stopped.run === `${("stopped: " + reason).slice(0, 47)}…`, JSON.stringify(stopped));
	check("activity: at 1440 px while the stream reconnects at most 2 chips fold too (final review A6: no exemption), the agent chip says unknown and #run-state why",
		fine(down) && down.agent === "agent · unknown" && down.run === "unknown (stream reconnecting)" && /^stream · (reconnecting|↻)$/.test(down.stream), JSON.stringify(down));
});

// (ui-test.mjs 3461-3481: the old runner placed this T10 section after Task 16)
test("activity: a saved partial does not come back (review F1)", mockChecks("activity: the SAME partial re-sent after its durable entry stays hidden; a NEW partial shows"), async ({ con, context, check }) => {
	const h = uiHelpers(con, { context }), { ev, wait } = con, { t10text } = t10(con);
	// pi-durable may keep the committed message in the live summary after the durable entry lands: the SAME text then keeps arriving
	// and must stay hidden (it is saved, not "not saved yet"); a NEW partial (the next model message) shows.
	await con.go(FLEET);
	await h.t9ops();
	const same = "The **first** answer, complete.";
	const steps = [{ at: 0, busy: true, partial: same }, { at: 300, entries: [{ role: "assistant", text: same }] }];
	for (const at of [400, 600, 800, 1000, 1200]) steps.push({ at, busy: true, partial: same, tools: [] });
	steps.push({ at: 1900, busy: true, partial: "A **second** message starts" });
	steps.push({ at: 2900, busy: false });
	await ev(`window.__mock.streamRun("ops", ${JSON.stringify(steps)})`); await wait(200);
	const before = await t10text("#act-partial");
	await wait(1500); // 1700 ms: the same partial was re-sent five times after the entry
	const sameAfter = await t10text("#act-partial"), label = await t10text("#act-label");
	await wait(600); // 2300 ms: a new partial
	const fresh = await t10text("#act-partial"), freshStrong = await ev(`document.querySelector("#act-partial strong")?.textContent ?? null`);
	await wait(1000);
	check("activity: the SAME partial re-sent after its durable entry stays hidden; a NEW partial shows",
		/first answer/.test(before ?? "") && !sameAfter && label === "agent working · not saved yet" && /second message starts/.test(fresh ?? "") && freshStrong === "second",
		JSON.stringify({ before, sameAfter, label, fresh, freshStrong }));
});
