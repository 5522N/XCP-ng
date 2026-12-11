// triage-open-test.ts: unit tests for the "one investigation in flight" rule (src/triage-open.ts, task 3b fix round 1,
// ruling I1). The readers are fakes: no Harness, no model, no broker. Run:
//   node projects/management-agent/agent/tests/triage-open-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { checkOpen, LATE_LINE, OPEN_GIVE_UP_MS, READ_FAILURES_MAX, TRIAGE_WAIT_MS, laneOf, nextBatch, triagePlan, type OpenDeps, type OpenRecord } from "../src/triage-open.ts";
import { neverFolds, skipsQueue } from "../src/incidents.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const T0 = Date.parse("2026-12-11T10:00:00Z");
/** A fake world: one submission whose status the test sets; records what was posted and logged. */
function world(status: string | undefined | Error, answer = "SUMMARY: expected: planned patch\nEVIDENCE: x", now = T0 + 20 * 60_000) {
	const posted: { r: any; id: number; opts: any }[] = [], logs: string[] = [], aborted: number[] = [];
	let finished = 0, fails = 0;
	const deps: OpenDeps = {
		status: async () => { if (status instanceof Error) throw status; return status; },
		finish: async (id) => { finished++; return { submission_id: id, status: "done", answer }; },
		// As main.ts postTriageReport: the SUMMARY line of a done report.
		post: async (r, id, opts) => { posted.push({ r, id, opts }); return r.status === "done" ? /SUMMARY:\s*(.+)/.exec(r.answer)?.[1] : undefined; },
		abort: async (o) => { aborted.push(o.id); return "aborted"; },
		failedRead: () => ++fails,
		log: (m) => logs.push(m), now: () => now,
	};
	return { deps, posted, logs, aborted, finished: () => finished };
}
const late: OpenRecord = { id: 42, n: 2, key: "guard-guest-a", conv: "incident-guard-guest-a-1", since: new Date(T0).toISOString(), late: true };

// A second batch while the first is unsettled starts nothing: checkOpen says "busy" (triageTick then returns before
// triagePlan and investigateBatch, so no new conversation is made and the cursor stays where it is).
for (const st of ["queued", "placed"]) {
	const w = world(st);
	const o = await checkOpen(late, w.deps);
	check(`a ${st} open investigation keeps the slot: busy, nothing posted, nothing finished`, o.kind === "busy" && w.posted.length === 0 && w.finished() === 0, JSON.stringify(o));
}
{
	const w = world("done");
	const o = await checkOpen(late, w.deps);
	check("a late run that has settled: its report is posted, marked late, naming its conversation", w.posted.length === 1 && w.posted[0].opts.late === true && w.posted[0].opts.conv === "incident-guard-guest-a-1" && w.posted[0].id === 42, JSON.stringify(w.posted));
	check("... and its SUMMARY comes back as the verdict for its key (the caller stores it as prev)", o.kind === "done" && (o as any).verdict === "expected: planned patch", JSON.stringify(o));
}
{
	const w = world("done", undefined, T0 + 10 * 60_000);
	const o = await checkOpen({ ...late, late: undefined }, w.deps);
	check("a run that settles within 15 min of submission is posted without the late mark", o.kind === "done" && w.posted[0].opts.late === false);
	const w2 = world("done", undefined, T0 + TRIAGE_WAIT_MS + 60_000);
	await checkOpen({ ...late, late: undefined }, w2.deps);
	check("N3: a run that settles more than 15 min after submission is marked late without the flag (e.g. after a restart)", w2.posted[0].opts.late === true);
}
{
	const w = world("unanswered", "");
	const o = await checkOpen(late, w.deps);
	check("an unanswered run is still reported (no verdict) and the record cleared", o.kind === "done" && (o as any).verdict === undefined && w.posted.length === 1);
}
{
	const w = world(undefined);
	const o = await checkOpen(late, w.deps);
	check("a submission that is gone clears the record, posts nothing, logs one line", o.kind === "done" && w.posted.length === 0 && w.logs.length === 1 && /not found/.test(w.logs[0]));
}
{
	const w = world(new Error("store busy"));
	const outs: string[] = [];
	for (let i = 0; i < READ_FAILURES_MAX; i++) outs.push((await checkOpen(late, w.deps)).kind);
	check("N6: failed status reads keep the record until the fifth in a row, then clear it (nothing posted)",
		outs.slice(0, -1).every((k) => k === "busy") && outs.at(-1) === "done" && w.posted.length === 0 && /kept/.test(w.logs[0] ?? "") && /record cleared/.test(w.logs.at(-1) ?? ""), outs.join());
}
{
	// The 45-minute boundary on the fake clock, counted from watchFrom (the first sight by this process).
	check("the give-up limit is 45 minutes", OPEN_GIVE_UP_MS === 45 * 60_000);
	const from = { ...late, watchFrom: new Date(T0).toISOString() };
	const before = world("placed", "", T0 + OPEN_GIVE_UP_MS - 1);
	check("one millisecond before 45 min: still waited for, nothing aborted", (await checkOpen(from, before.deps)).kind === "busy" && before.aborted.length === 0 && before.posted.length === 0);
	const at = world("placed", "", T0 + OPEN_GIVE_UP_MS);
	const o = await checkOpen(from, at.deps);
	check("at 45 min: the run is aborted, one 'did not finish' report (late, naming its conversation), record cleared",
		o.kind === "done" && at.aborted.join() === "42" && at.posted.length === 1 && at.posted[0].r.status === "working" && /45 minutes; aborted/.test(at.posted[0].r.reason) && at.posted[0].opts.conv === late.conv && at.finished() === 0, JSON.stringify(at.posted));
	// N1: watchFrom wins over since, so time the agent was down (since long ago, watchFrom = this start) does not count.
	const restarted = world("placed", "", T0 + 10 * 60_000);
	check("N1: a run submitted 3 h ago but first seen by this process 10 min ago is still waited for",
		(await checkOpen({ ...late, since: new Date(T0 - 3 * 3600_000).toISOString(), watchFrom: new Date(T0).toISOString() }, restarted.deps)).kind === "busy");
	const noClock = world("placed", "", T0 + OPEN_GIVE_UP_MS + 1);
	check("a record with neither clock is waited for (main.ts always stamps watchFrom first)", (await checkOpen({ ...late, since: undefined, watchFrom: undefined }, noClock.deps)).kind === "busy");
	const noAbort = world("placed", "", T0 + OPEN_GIVE_UP_MS);
	delete (noAbort.deps as any).abort;
	await checkOpen(from, noAbort.deps);
	check("without an abort the give-up still reports, saying the run was not stopped", /not stopped/.test(noAbort.posted[0]?.r.reason ?? ""));
}
// ---- lanes (fix round 2, owner's decision): guard and containment alerts skip the ordinary queue -------------------
{
	const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
	const guard = { at: at(1), duty: "guard", level: "alert", text: "guard probe guest-a: would pause (scan)", scope: "guest-a" };
	const contain = { at: at(2), duty: "autopilot", level: "alert", text: "guest-b is CONTAINED (paused by an emergency stop)" };
	const backup = { at: at(0), duty: "backups", level: "alert", text: "backup job failed" };
	const hwcrit = { at: at(3), duty: "hardware", level: "alert", text: "hardware critical fan1: stopped" };
	check("laneOf: guard and containment are urgent; backups and hardware critical keep the ordinary queue",
		laneOf(guard) === "urgent" && laneOf(contain) === "urgent" && laneOf(backup) === "ordinary" && laneOf(hwcrit) === "ordinary");
	check("the same test as the never-fold rule (incidents.ts skipsQueue): both treat guard and containment alike",
		[guard, contain].every((i) => skipsQueue(i) && neverFolds(i)) && !skipsQueue(backup) && !skipsQueue({ duty: "logs", text: "container restarted" }));
	const base = { lastAt: at(-10), seen: {} as Record<string, string> };
	const ordinaryOpen: OpenRecord = { id: 7, n: 1, conv: "incident-backups-host-1", since: at(-5) };
	const items = [backup, guard, contain, hwcrit];
	const p1 = nextBatch(items, { ...base, open: ordinaryOpen }, T0 + 5 * 60_000);
	check("a guard alert starts its own run while an ordinary run is unsettled (urgent lane, guard and containment only)",
		p1.lane === "urgent" && p1.plan!.todo.map((i: any) => i.duty).join() === "guard,autopilot", JSON.stringify(p1.plan?.todo));
	check("... and the ordinary alerts of the same tick still wait: not seen, cursor before the first of them",
		!Object.hasOwn(p1.plan!.next.seen, backup.text) && !Object.hasOwn(p1.plan!.next.seen, hwcrit.text) && Object.hasOwn(p1.plan!.next.seen, guard.text) && p1.plan!.next.cursor === undefined && p1.plan!.next.lastAt <= backup.at && p1.plan!.waiting === 2);
	// Next tick: the urgent lane holds the guard run; the ordinary run is still unsettled: nothing starts.
	const s2 = { ...p1.plan!.next, open: ordinaryOpen, openUrgent: { id: 8, n: 2, conv: "incident-guard-guest-a-1", since: at(5) } as OpenRecord };
	const p2 = nextBatch([...items, { at: at(6), duty: "guard", level: "alert", text: "guard flood guest-c: would pause" }], s2, T0 + 6 * 60_000);
	check("a second guard batch waits for the first guard run (both lanes busy: nothing taken, nothing saved)", p2.lane === null && p2.plan === null);
	// The ordinary run settles: the ordinary lane takes the alerts that waited, and the guard items are not taken again.
	const { open: _settled, ...afterSettle } = p1.plan!.next; // the ordinary run settled: its record is gone
	const s3 = { ...afterSettle, openUrgent: s2.openUrgent };
	const p3 = nextBatch(items, s3, T0 + 7 * 60_000);
	check("when the ordinary lane frees, it takes the ordinary alerts that waited (guard ones already seen are not retaken)",
		p3.lane === "ordinary" && p3.plan!.todo.map((i: any) => i.duty).join() === "backups,hardware", JSON.stringify(p3.plan?.todo));
	const p4 = nextBatch(items, { ...base }, T0);
	check("both lanes free: one submission per tick, urgent first (the ordinary alerts wait for the next tick)", p4.lane === "urgent" && p4.plan!.waiting === 2);
	const plain = triagePlan([backup, hwcrit], base, T0);
	check("triagePlan without canTake behaves as before (all taken, cursor at the last item)", plain.todo.length === 2 && plain.next.cursor?.text === hwcrit.text && plain.waiting === 0);
}
check("the late line is one plain line", !LATE_LINE.includes("\n") && /^LATE REPORT: /.test(LATE_LINE));

// Wiring, read from the source (main.ts cannot run outside the container).
{
	const src = (await import("node:fs")).readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	const tick = src.slice(src.indexOf("async function triageTick("));
	check("main.ts: triageTick checks each lane's open run (checkOpen) before choosing the next batch (nextBatch)",
		tick.indexOf("await checkOpen(rec,") > 0 && tick.indexOf("await checkOpen(rec,") < tick.indexOf("nextBatch(") && /for \(const lane of \["urgent", "ordinary"\] as Lane\[\]\)/.test(tick));
	check("main.ts: a settled run's verdict is stored for its key and its lane is cleared", /st = withVerdict\(rest as TriageState, rec\.key, outcome\.verdict\);/.test(tick));
	check("main.ts: the give-up clock (watchFrom) is stamped at this process's first sight of a record", /if \(!openSeen\.has\(open\.id\)\) \{ openSeen\.add\(open\.id\); open = \{ \.\.\.open, watchFrom: new Date\(\)\.toISOString\(\) \}/.test(tick));
	check("main.ts: give-up aborts through pi-durable's public Conversation.abort(), bounded", /conv\.abort\(context\)/.test(tick) && /withTimeLimit\(conv\.abort/.test(tick));
	const seam = src.slice(src.indexOf("async function investigateBatch("), src.indexOf("async function triageTick("));
	check("main.ts: the seam refuses a lane that already holds an open investigation (N4), before any write",
		/if \(current\[field\] \|\| after\[field\]\) throw new Error/.test(seam) && seam.indexOf("throw new Error(`an investigation is still open") < seam.indexOf("saveTriageState(current)"));
	check("main.ts: the seam submits and returns without waiting (no settle in it); the open record carries since and watchFrom",
		!/settle\(/.test(seam) && /\[field\]: open/.test(seam) && /since: now, watchFrom: now/.test(seam));
	check("main.ts: the report names its conversation (M6) and a late one starts with LATE_LINE",
		/Conversation: \$\{conv\}/.test(src) && /opts\.late \? `\$\{LATE_LINE\}\\n\$\{body\}`/.test(src));
	check("main.ts: the context reads time out after 15 s (M7)", /timeoutMs: 15_000 \}, alerts, prev\)/.test(seam));
}

if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("ALL PASS");
