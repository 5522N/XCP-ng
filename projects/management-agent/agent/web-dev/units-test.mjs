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

console.log(`${failures ? "FAIL" : "PASS"} units-test: ${failures} failure(s)`);
process.exit(failures);
