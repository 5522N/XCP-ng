// triage-open-test.ts: unit tests for the "one investigation in flight" rule (src/triage-open.ts, task 3b fix round 1,
// ruling I1). The readers are fakes: no Harness, no model, no broker. Run:
//   node projects/management-agent/agent/tests/triage-open-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { checkOpen, LATE_LINE, OPEN_GIVE_UP_MS, READ_FAILURES_MAX, TRIAGE_WAIT_MS, laneOf, mergeOnDisk, nextBatch, parseOpen, stampOpen, triagePlan, type OpenDeps, type OpenRecord } from "../src/triage-open.ts";
import { neverFolds, skipsQueue } from "../src/incidents.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const T0 = Date.parse("2026-12-11T10:00:00Z");
/** A fake world: one submission whose status the test sets; records what was posted and logged. */
function world(status: string | undefined | Error, answer = "SUMMARY: expected: planned patch\nEVIDENCE: x", now = T0 + 20 * 60_000) {
	const posted: { r: any; id: number; opts: any }[] = [], logs: string[] = [], aborted: number[] = [];
	let finished = 0, fails = 0, oks = 0;
	const deps: OpenDeps = {
		status: async () => { if (status instanceof Error) throw status; return status; },
		finish: async (id) => { finished++; return { submission_id: id, status: "done", answer }; },
		// As main.ts postTriageReport: the SUMMARY line of a done report.
		post: async (r, id, opts) => { posted.push({ r, id, opts }); return r.status === "done" ? /SUMMARY:\s*(.+)/.exec(r.answer)?.[1] : undefined; },
		abort: async (o) => { aborted.push(o.id); return "aborted"; },
		failedRead: () => ++fails,
		readOk: () => { oks++; fails = 0; },
		log: (m) => logs.push(m), now: () => now,
	};
	return { deps, posted, logs, aborted, finished: () => finished, oks: () => oks };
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
	// Round 3 (m2): a good read resets the count, so scattered failures never add up to a drop.
	let mode: "fail" | "ok" = "fail";
	const w2 = world("placed");
	const realStatus = w2.deps.status;
	w2.deps.status = async (id) => { if (mode === "fail") throw new Error("store busy"); return realStatus(id); };
	const kinds: string[] = [];
	for (let round = 0; round < 3; round++) {
		mode = "fail"; for (let i = 0; i < READ_FAILURES_MAX - 1; i++) kinds.push((await checkOpen(late, w2.deps)).kind);
		mode = "ok"; kinds.push((await checkOpen(late, w2.deps)).kind);
	}
	check("N6: failures not in a row (four, a good read, four, …) never drop the record; each good read resets the count",
		kinds.every((k) => k === "busy") && w2.oks() === 3, kinds.join());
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
	// m1 (3b review): the run finished while it was being stopped. The status is read again after abort(); "done" posts the
	// real answer (marked late) and keeps its verdict, instead of "did not finish ... aborted".
	const raced = world("placed", "SUMMARY: expected: reboot for the patch\nEVIDENCE: y", T0 + OPEN_GIVE_UP_MS);
	let reads = 0;
	raced.deps.status = async () => (reads++ === 0 ? "placed" : "done");
	const ro = await checkOpen(from, raced.deps);
	check("m1: a run that is done when re-read after abort() posts its real answer as a late report, once",
		raced.aborted.join() === "42" && raced.posted.length === 1 && raced.posted[0].r.status === "done" && raced.posted[0].opts.late === true && raced.posted[0].opts.conv === late.conv && raced.finished() === 1, JSON.stringify(raced.posted));
	check("m1: ... and its SUMMARY comes back as the verdict", ro.kind === "done" && (ro as any).verdict === "expected: reboot for the patch", JSON.stringify(ro));
	// A re-read that says done but whose result carries no answer (e.g. an aborted run stored as done) keeps the aborted report.
	const noAnswer = world("placed", "", T0 + OPEN_GIVE_UP_MS);
	let reads3 = 0;
	noAnswer.deps.status = async () => (reads3++ === 0 ? "placed" : "done");
	await checkOpen(from, noAnswer.deps);
	check("m1: a 'done' re-read whose result has no answer keeps the 'did not finish ... aborted' report", noAnswer.posted.length === 1 && noAnswer.posted[0].r.status === "working" && /45 minutes; aborted/.test(noAnswer.posted[0].r.reason));
	// A re-read that fails after abort() keeps today's report.
	const failedReread = world("placed", "", T0 + OPEN_GIVE_UP_MS);
	let reads2 = 0;
	failedReread.deps.status = async () => { if (reads2++ === 0) return "placed"; throw new Error("store busy"); };
	await checkOpen(from, failedReread.deps);
	check("m1: a failed re-read after abort() still posts the 'did not finish' report", failedReread.posted.length === 1 && failedReread.posted[0].r.status === "working" && failedReread.finished() === 0);
}
// ---- lanes (fix round 2, owner's decision): guard and containment alerts skip the ordinary queue -------------------
{
	const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
	const guard = { at: at(1), duty: "guard", level: "alert", text: "guard probe guest-a: would pause (scan)", scope: "guest-a" };
	const contain = { at: at(2), duty: "guard", level: "alert", text: "guest-b is CONTAINED (paused by an emergency stop)" };
	// I-C: guest text quoted by another duty never chooses the lane (a log-sweep line that says "contained").
	const guestSays = { at: at(2), duty: "logs", level: "alert", text: "log guest-c: [watch] app: job self-contained, containment emergency stop" };
	const backup = { at: at(0), duty: "backups", level: "alert", text: "backup job failed" };
	const hwcrit = { at: at(3), duty: "hardware", level: "alert", text: "hardware critical fan1: stopped" };
	check("laneOf: the guard duty (containment included) is urgent; backups and hardware critical keep the ordinary queue",
		laneOf(guard) === "urgent" && laneOf(contain) === "urgent" && laneOf(backup) === "ordinary" && laneOf(hwcrit) === "ordinary");
	check("I-C: a log-sweep alert whose text says contained / containment / emergency stop stays in the ordinary lane", laneOf(guestSays) === "ordinary" && !skipsQueue(guestSays));
	check("I-C: the never-fold rule still refuses to fold it (text rule kept for folding only); guard alerts skip and never fold",
		neverFolds(guestSays) && [guard, contain].every((i) => skipsQueue(i) && neverFolds(i)) && !skipsQueue(backup));
	const base = { lastAt: at(-10), seen: {} as Record<string, string> };
	const ordinaryOpen: OpenRecord = { id: 7, n: 1, conv: "incident-backups-host-1", since: at(-5) };
	const items = [backup, guard, contain, guestSays, hwcrit];
	const p1 = nextBatch(items, { ...base, open: ordinaryOpen }, T0 + 5 * 60_000);
	check("a guard alert starts its own run while an ordinary run is unsettled (urgent lane, guard and containment only)",
		p1.lane === "urgent" && p1.plan!.todo.map((i: any) => i.text).join("|") === `${guard.text}|${contain.text}`, JSON.stringify(p1.plan?.todo));
	check("... and the ordinary alerts of the same tick still wait: not seen, cursor before the first of them",
		!Object.hasOwn(p1.plan!.next.seen, backup.text) && !Object.hasOwn(p1.plan!.next.seen, hwcrit.text) && !Object.hasOwn(p1.plan!.next.seen, guestSays.text) && Object.hasOwn(p1.plan!.next.seen, guard.text) && p1.plan!.next.cursor === undefined && p1.plan!.next.lastAt <= backup.at && p1.plan!.waiting === 3);
	// Next tick: the urgent lane holds the guard run; the ordinary run is still unsettled: nothing starts.
	const s2 = { ...p1.plan!.next, open: ordinaryOpen, openUrgent: { id: 8, n: 2, conv: "incident-guard-guest-a-1", since: at(5) } as OpenRecord };
	const p2 = nextBatch([...items, { at: at(6), duty: "guard", level: "alert", text: "guard flood guest-c: would pause" }], s2, T0 + 6 * 60_000);
	check("a second guard batch waits for the first guard run (both lanes busy: nothing taken, nothing saved)", p2.lane === null && p2.plan === null);
	// The ordinary run settles: the ordinary lane takes the alerts that waited, and the guard items are not taken again.
	const { open: _settled, ...afterSettle } = p1.plan!.next; // the ordinary run settled: its record is gone
	const s3 = { ...afterSettle, openUrgent: s2.openUrgent };
	const p3 = nextBatch(items, s3, T0 + 7 * 60_000);
	check("when the ordinary lane frees, it takes the ordinary alerts that waited (guard ones already seen are not retaken)",
		p3.lane === "ordinary" && p3.plan!.todo.map((i: any) => i.duty).join() === "backups,logs,hardware", JSON.stringify(p3.plan?.todo));
	const p4 = nextBatch(items, { ...base }, T0);
	check("both lanes free: one submission per tick, urgent first (the ordinary alerts wait for the next tick)", p4.lane === "urgent" && p4.plan!.waiting === 3);
	const plain = triagePlan([backup, hwcrit], base, T0);
	check("triagePlan without canTake behaves as before (all taken, cursor at the last item)", plain.todo.length === 2 && plain.next.cursor?.text === hwcrit.text && plain.waiting === 0);
}
check("the late line is one plain line", !LATE_LINE.includes("\n") && /^LATE REPORT: /.test(LATE_LINE));

// ---- fix round 3, I-A / N1 / N2: the give-up clock is persisted and survives a restart ------------------------------
{
	const MIN = 60_000;
	// The state file holds an open run submitted 50 min ago, whose clock the previous process stamped 50 min ago.
	const fileRec = { id: 42, n: 1, key: "guard-guest-a", conv: "incident-guard-guest-a-1", since: new Date(T0 - 50 * MIN).toISOString(), watchFrom: new Date(T0 - 50 * MIN).toISOString() };
	let file = JSON.stringify(fileRec);
	const seenByProcess = new Set<number>(); // a fresh process: it has seen nothing
	const tick = async (now: number) => {
		const parsed = parseOpen(JSON.parse(file))!;
		const s = stampOpen(parsed, !seenByProcess.has(parsed.id), now);
		seenByProcess.add(parsed.id);
		file = JSON.stringify(s.open); // main.ts saves the state before checkOpen
		const w = world("placed", "", now);
		return { kind: (await checkOpen(s.open, w.deps)).kind, aborted: w.aborted.length };
	};
	check("parseOpen reads watchFrom back from the file (the clock is persisted)", parseOpen(JSON.parse(file))?.watchFrom === fileRec.watchFrom);
	const t1 = await tick(T0), t2 = await tick(T0 + MIN), t3 = await tick(T0 + 30 * MIN);
	check("I-A: after a restart, a run open for 50 min is not aborted on the first, second or a later tick", [t1, t2, t3].every((t) => t.kind === "busy" && t.aborted === 0), JSON.stringify([t1, t2, t3]));
	check("I-A: the clock stamped at the restart is the one in the file on the second tick", parseOpen(JSON.parse(file))?.watchFrom === new Date(T0).toISOString());
	const t4 = await tick(T0 + OPEN_GIVE_UP_MS);
	check("I-A: 45 min after the restart the run is given up (aborted)", t4.kind === "done" && t4.aborted === 1, JSON.stringify(t4));
	// N2: a record from an older state file with no since and no watchFrom.
	file = JSON.stringify({ id: 43, n: 1 });
	const u1 = await tick(T0), u2 = await tick(T0 + 44 * MIN), u3 = await tick(T0 + 45 * MIN);
	check("N2: a busy record without since gets a persisted stamp at first sight and is given up 45 min later, not waited for ever",
		u1.kind === "busy" && u2.kind === "busy" && u3.kind === "done" && u3.aborted === 1, JSON.stringify([u1, u2, u3]));
	const kept = stampOpen({ id: 5, n: 1, watchFrom: new Date(T0).toISOString() }, false, T0 + 10 * MIN);
	check("stampOpen keeps a persisted clock on later sights, and re-stamps on the first sight of a process", !kept.changed && kept.open.watchFrom === new Date(T0).toISOString() && stampOpen(kept.open, true, T0 + 10 * MIN).open.watchFrom === new Date(T0 + 10 * MIN).toISOString());
	check("parseOpen keeps the phase 3 rule: an id that is not a positive safe integer gives no record", parseOpen({ id: -1 }) === undefined && parseOpen({ id: 1.5 }) === undefined && parseOpen({ id: "7" }) === undefined);
}
// ---- fix round 3, I-B: a stale `current` cannot erase another lane's open record -----------------------------------
{
	const base = { lastAt: "2026-12-11T09:00:00.000Z", seen: { "a": "x" } as Record<string, string>, incidents: { "guard-guest-a": { n: 3, at: "t" } } };
	const urgentRec: OpenRecord = { id: 8, n: 1, conv: "incident-guard-guest-a-3" };
	// First call (urgent lane) saved this to disk; the second call (ordinary lane) is handed the tick's OLD state.
	const disk = { ...base, seen: { ...base.seen, "guard text": "t" }, openUrgent: urgentRec };
	const stale = { ...base };
	const merged = mergeOnDisk(stale, disk);
	const afterSecond = { ...merged, open: { id: 9, n: 1, conv: "incident-backups-host-1" } as OpenRecord };
	check("I-B: two lanes in one tick, the second called with the stale state: both open records survive",
		afterSecond.openUrgent?.id === 8 && afterSecond.open?.id === 9, JSON.stringify(afterSecond));
	check("I-B: the first call's seen entries and higher incident counter survive too", Object.hasOwn(merged.seen, "guard text") && merged.incidents!["guard-guest-a"].n === 3
		&& mergeOnDisk({ ...base, incidents: { "guard-guest-a": { n: 2, at: "t" } } }, disk).incidents!["guard-guest-a"].n === 3);
	check("I-B: what the caller holds wins over the disk (no resurrected record when the caller has its own)", mergeOnDisk({ ...base, openUrgent: { id: 99, n: 1 } }, disk).openUrgent?.id === 99 && mergeOnDisk(stale, undefined) === stale);
}

// Wiring, read from the source (main.ts cannot run outside the container).
{
	const src = (await import("node:fs")).readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	const tick = src.slice(src.indexOf("async function triageTick("));
	check("main.ts: triageTick checks each lane's open run (checkOpen) before choosing the next batch (nextBatch)",
		tick.indexOf("await checkOpen(rec,") > 0 && tick.indexOf("await checkOpen(rec,") < tick.indexOf("nextBatch(") && /for \(const lane of \["urgent", "ordinary"\] as Lane\[\]\)/.test(tick));
	check("main.ts: a settled run's verdict is stored for its key and its lane is cleared", /st = withVerdict\(rest as TriageState, rec\.key, outcome\.verdict\);/.test(tick));
	check("main.ts: the give-up clock comes from stampOpen (first sight by this process), is saved before checkOpen, and parseTriageState reads it back via parseOpen",
		/const stamped = stampOpen\(open, !openSeen\.has\(open\.id\), Date\.now\(\)\);/.test(tick) && tick.indexOf("stampOpen(") < tick.indexOf("saveTriageState(st);") && tick.indexOf("saveTriageState(st);") < tick.indexOf("await checkOpen(rec,") && /const rec = parseOpen\(o\);/.test(src));
	check("main.ts: a good status read resets the failure count (N6)", /readOk: \(id\) => \{ openReadFailures\.delete\(id\); \}/.test(tick));
	check("main.ts: triageTick keeps the seam's return value as the tick's state (I-B)", /st = await investigateBatch\(/.test(tick));
	check("main.ts: give-up aborts through pi-durable's public Conversation.abort(), bounded", /conv\.abort\(context\)/.test(tick) && /withTimeLimit\(conv\.abort/.test(tick));
	const seam = src.slice(src.indexOf("async function investigateBatch("), src.indexOf("async function triageTick("));
	check("main.ts: the seam refuses a lane that the caller OR the state file says is busy (N4, I-B), before any write, and merges the file into what it writes",
		/if \(current\[field\] \|\| after\[field\] \|\| disk\?\.\[field\]\) throw new Error/.test(seam) && seam.indexOf("throw new Error(`an investigation is still open") < seam.indexOf("saveTriageState(current)")
		&& /current = mergeOnDisk\(current, disk\);/.test(seam) && /after = mergeOnDisk\(after, disk\);/.test(seam));
	// Incon M3: the recovery window id rides in the seam's `after` (one save with the open record), is read back from the
	// file, and a window already recorded is never submitted again; N2/N3 glue.
	check("main.ts: the recovery's window id is saved by the seam with its open record, read back, and consulted (M3)",
		/investigate: async \(batch, w\) => \{ st = await investigateBatch\(batch, 0, st, \{ \.\.\.st, recoveries: withRecoveryId\(st\.recoveries, w\.id\) \}, "ordinary"\); \}/.test(tick)
		&& /submittedBefore: \(w\) => !!st\.recoveries\?\.includes\(w\.id\)/.test(tick) && /const rids = parseRecoveryIds\(v\.recoveries\);/.test(src));
	check("main.ts: the pass-over count moves only after the pick's batch was submitted (N2), and the waiting alerts reach recoveryMayTake (N3)",
		tick.indexOf("st = await investigateBatch(pick.plan.todo") < tick.indexOf('otherTook: pick.lane === "ordinary"') && /pickWaiting: pick\.plan\?\.left \?\? \[\]/.test(tick));
	check("main.ts: the seam doc keeps the two-calls-in-one-tick rule", /TWO CALLS IN ONE TICK: pass the first call's RETURN value as the second call's `current`/.test(src));
	check("main.ts: the seam submits and returns without waiting (no settle in it); the open record carries since and watchFrom",
		!/settle\(/.test(seam) && /\[field\]: open/.test(seam) && /since: now, watchFrom: now/.test(seam));
	check("main.ts: the report names its conversation (M6) and a late one starts with LATE_LINE",
		/Conversation: \$\{conv\}/.test(src) && /opts\.late \? `\$\{LATE_LINE\}\\n\$\{body\}`/.test(src));
	// Roadmap 3.3: the context gets the batch with its fingerprints and scopes (ctxAlerts) for the memory match.
	check("main.ts: the context reads time out after 15 s (M7)", /timeoutMs: 15_000 \}, ctxAlerts, prev(?:\)|, brokerGet, TRIAGE_CONTEXT_MAX, fixWords\))/.test(seam)); // roadmap 3.3 Task 5 adds the fix-check words
}

if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("ALL PASS");
