// units-test.mjs: DEV ONLY. Node unit checks of the console's import-clean (pure) web modules, no browser (Atlas phase 2; spec
// "Import-clean modules for Node tests"). It starts with chat-logic.js (Task 9: following(), the pill and return-point labels, the
// anchor arithmetic, the switcher's "new activity" rule, the entries/live subscriber registry) and grows in Tasks 11-13.
//
//   node projects/management-agent/agent/web-dev/units-test.mjs      (exit code = number of failures)
//
// Only modules that touch no DOM, timer or storage at import may be imported here (they import nothing but other such modules).

const L = await import("../web/chat-logic.js");
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };

// ---- following(): within 48 px of the bottom ---------------------------------------------------------------------------------
check("following: 48 px from the bottom is following (952, 400, 1400)", L.following(952, 400, 1400) === true);
check("following: 100 px from the bottom is not (900, 400, 1400)", L.following(900, 400, 1400) === false);
check("following: exactly at the bottom", L.following(1000, 400, 1400) === true);
check("following: content shorter than the box always follows", L.following(0, 400, 120) === true);
check("following: 49 px up is not following", L.following(951, 400, 1400) === false);
check("following: a fractional scrollTop (zoom) at the bottom still follows", L.following(999.5, 400, 1400) === true);
check("following: non-numbers are treated as following (no box yet)", L.following(undefined, undefined, undefined) === true);

// ---- labels --------------------------------------------------------------------------------------------------------------------
check("pill label: '5 new ↓'", L.pillLabel(5) === "5 new ↓", L.pillLabel(5));
check("pill label: '1 new ↓'", L.pillLabel(1) === "1 new ↓");
check("return-point label: '↑ back to #42'", L.returnLabel(42) === "↑ back to #42", L.returnLabel(42));
check("load-earlier label names the first entry shown", L.earlierLabel(251) === "load earlier entries (before #251)", L.earlierLabel(251));

// ---- anchoring: the scrollTop that puts an entry back at its old offset ----------------------------------------------------------
// anchorScrollTop(scrollTop now, the entry's offset from the box's top now, its offset before) → the new scrollTop
check("anchor: a 100-entry prepend that pushed the entry down by 3000 px adds 3000", L.anchorScrollTop(0, 3020, 20) === 3000);
check("anchor: unchanged offset keeps scrollTop", L.anchorScrollTop(500, 12, 12) === 500);
check("anchor: never negative", L.anchorScrollTop(0, -50, 10) === 0);

// ---- the switcher's "new activity" dot (plan decision: last_active later than when this page last showed it) ------------------
const t0 = Date.parse("2026-12-16T10:00:00Z");
check("activity: active after it was last shown → dot", L.newActivity("2026-12-16T10:05:00Z", t0) === true);
check("activity: active before it was last shown → no dot", L.newActivity("2026-12-16T09:55:00Z", t0) === false);
check("activity: no last_active → no dot", L.newActivity(null, t0) === false && L.newActivity("garbage", t0) === false);

// ---- the subscriber registry (Tasks 10 and 11 subscribe; chat.js emits) ---------------------------------------------------------
{
	const got = [];
	const off = L.onEntries((conv, entries) => got.push(`${conv}:${entries.map((e) => e.id).join("+")}`));
	L.onLive((conv, live) => got.push(`${conv}:live:${live.busy}`));
	L.onEntries(() => { throw new Error("a broken subscriber"); }); // must not stop the others
	L.emitEntries("ops", [{ id: 1 }, { id: 2 }]);
	L.emitLive("ops", { busy: true });
	L.emitEntries("ops", []); // nothing new: no call
	check("registry: entries and live reach their subscribers in order; an empty batch is not sent; a throwing subscriber is contained",
		got.join() === "ops:1+2,ops:live:true", got.join());
	off();
	L.emitEntries("ops", [{ id: 3 }]);
	check("registry: the returned function unsubscribes", !got.includes("ops:3"), got.join());
}

// ---- Task 10: toolRows(), the activity strip's tool lifecycle (pure: a new Map, prev untouched) --------------------------------
// The live summary carries only { name, status } per tool still in flight (ui.ts drops "done" ones), so a tool that leaves the
// list is "finished" (never "ok": the summary does not say how it ended), at the time it was first seen gone.
{
	const t = 1_000_000;
	const r1 = L.toolRows(new Map(), { busy: true, tools: [{ name: "vm_inventory", status: "running" }, { name: "vm_clean_reboot", status: "sleeping" }] }, t);
	const a = r1.get("vm_inventory"), b = r1.get("vm_clean_reboot");
	check("toolRows: a new tool is running since now; a sleeping one is 'waiting'",
		a?.name === "vm_inventory" && a.status === "running" && a.since === t && a.ended === undefined && b?.status === "waiting" && b.since === t, JSON.stringify([...r1]));
	const r2 = L.toolRows(r1, { busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }, t + 2400);
	const a2 = r2.get("vm_inventory"), b2 = r2.get("vm_clean_reboot");
	check("toolRows: a tool that leaves the live list is finished with its end time; a sleeping tool stays waiting (since kept)",
		a2?.status === "finished" && a2.since === t && a2.ended === t + 2400 && b2?.status === "waiting" && b2.since === t && b2.ended === undefined, JSON.stringify([...r2]));
	check("toolRows: pure (the previous map is not changed)", r1.get("vm_inventory").status === "running" && r1.get("vm_inventory").ended === undefined);
	const r3 = L.toolRows(r2, { busy: true, tools: [{ name: "vm_clean_reboot", status: "sleeping" }] }, t + 9000);
	check("toolRows: a finished row keeps its first end time", r3.get("vm_inventory").ended === t + 2400);
	const r4 = L.toolRows(r2, { busy: false }, t + 5000);
	check("toolRows: busy false finishes every tool still listed", [...r4.values()].every((x) => x.status === "finished") && r4.get("vm_clean_reboot").ended === t + 5000);
	const r5 = L.toolRows(r2, { busy: true, tools: [{ name: "vm_inventory", status: "running" }, { name: "vm_clean_reboot", status: "sleeping" }] }, t + 6000);
	const again = [...r5.values()].filter((x) => x.name === "vm_inventory");
	check("toolRows: a tool that comes back after it finished is a new row (the finished one kept)",
		again.length === 2 && again.some((x) => x.status === "finished" && x.ended === t + 2400) && again.some((x) => x.status === "running" && x.since === t + 6000), JSON.stringify([...r5]));
	const r6 = L.toolRows(new Map(), { busy: true, tools: [{ name: "vm_exec", status: "running" }, { name: "vm_exec", status: "running" }, { status: "running" }, null] }, t);
	check("toolRows: two calls of the same tool are two rows; nameless entries are skipped", r6.size === 2 && [...r6.values()].every((x) => x.name === "vm_exec"), JSON.stringify([...r6]));
	check("toolRows: a missing live or tools list gives an empty map from an empty one", L.toolRows(new Map(), null, t).size === 0 && L.toolRows(undefined, { busy: true }, t).size === 0);
}
// observed(): durations are what this console saw between two live events, labelled so.
check("observed: 2.4 s", L.observed(2400) === "observed 2.4 s", L.observed(2400));
check("observed: 75 s reads 1 min 15 s", L.observed(75_000) === "observed 1 min 15 s", L.observed(75_000));
check("observed: never negative", L.observed(-5) === "observed 0.0 s", L.observed(-5));

// ---- Task 10: agentWord(), the one wording of the agent's run state (the strip, #run-state and the header chip) ------------------
check("agentWord: idle, working", L.agentWord({ busy: false }) === "idle" && L.agentWord({ busy: true, tools: [] }) === "working");
check("agentWord: compacting and retrying read as such while busy", L.agentWord({ busy: true, compacting: "threshold" }) === "compacting" && L.agentWord({ busy: true, retry: "503" }) === "retrying");
check("agentWord: a failed run reads 'stopped: <reason>'", L.agentWord({ busy: false, failure: "aborted: by the owner" }) === "stopped: aborted: by the owner", L.agentWord({ busy: false, failure: "aborted: by the owner" }));
check("agentWord: no live summary is unknown; with the stream down it says so",
	L.agentWord(null) === "unknown" && L.agentWord(null, "reconnecting") === "unknown (stream reconnecting)" && L.agentWord(null, "offline") === "unknown (stream offline)" && L.agentWord(null, "live") === "unknown");
check("agentWord: control characters in a reason become spaces", L.agentWord({ busy: false, failure: "a\nb" }) === "stopped: a b");

console.log(`${failures ? "FAIL" : "PASS"} units-test: ${failures} failure(s)`);
process.exit(failures);
