// triage-open-test.ts: unit tests for the "one investigation in flight" rule (src/triage-open.ts, task 3b fix round 1,
// ruling I1). The readers are fakes: no Harness, no model, no broker. Run:
//   node projects/management-agent/agent/tests/triage-open-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { checkOpen, LATE_LINE, OPEN_GIVE_UP_MS, type OpenDeps, type OpenRecord } from "../src/triage-open.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const T0 = Date.parse("2026-12-11T10:00:00Z");
/** A fake world: one submission whose status the test sets; records what was posted and logged. */
function world(status: string | undefined | Error, answer = "SUMMARY: expected: planned patch\nEVIDENCE: x", now = T0 + 20 * 60_000) {
	const posted: { r: any; id: number; opts: any }[] = [], logs: string[] = [];
	let finished = 0;
	const deps: OpenDeps = {
		status: async () => { if (status instanceof Error) throw status; return status; },
		finish: async (id) => { finished++; return { submission_id: id, status: "done", answer }; },
		// As main.ts postTriageReport: the SUMMARY line of a done report.
		post: async (r, id, opts) => { posted.push({ r, id, opts }); return r.status === "done" ? /SUMMARY:\s*(.+)/.exec(r.answer)?.[1] : undefined; },
		log: (m) => logs.push(m), now: () => now,
	};
	return { deps, posted, logs, finished: () => finished };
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
	const w = world("done");
	const o = await checkOpen({ ...late, late: undefined }, w.deps);
	check("a run left open by a restart (not timed out) is posted without the late mark", o.kind === "done" && w.posted[0].opts.late === false);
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
	const o = await checkOpen(late, w.deps);
	check("a status read that fails clears the record (a bad record never blocks triage)", o.kind === "done" && w.posted.length === 0 && /could not be read/.test(w.logs[0] ?? ""));
}
{
	const w = world("placed", "", T0 + OPEN_GIVE_UP_MS + 1);
	const o = await checkOpen(late, w.deps);
	check("an open run older than the give-up limit is no longer waited for: one 'did not finish' report, record cleared",
		o.kind === "done" && w.posted.length === 1 && w.posted[0].r.status === "working" && w.finished() === 0, JSON.stringify(w.posted));
	const w2 = world("placed", "", T0 + OPEN_GIVE_UP_MS + 1);
	const o2 = await checkOpen({ ...late, since: undefined }, w2.deps);
	check("a record without a start time (older state file) is waited for, never given up on a guess", o2.kind === "busy");
}
check("the late line is one plain line", !LATE_LINE.includes("\n") && /^LATE REPORT: /.test(LATE_LINE));

// Wiring, read from the source (main.ts cannot run outside the container).
{
	const src = (await import("node:fs")).readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	const tick = src.slice(src.indexOf("async function triageTick("));
	check("main.ts: triageTick consults checkOpen before planning, and returns while it is busy",
		tick.indexOf("await checkOpen(open,") > 0 && tick.indexOf("await checkOpen(open,") < tick.indexOf("triagePlan(") && /if \(outcome\.kind === "busy"\) return;/.test(tick));
	check("main.ts: a settled open run's verdict is stored for its key", /saveTriageState\(withVerdict\(rest, open\.key, outcome\.verdict\)\)/.test(tick));
	const seam = src.slice(src.indexOf("async function investigateBatch("), src.indexOf("async function triageTick("));
	check("main.ts: a run still working after the wait stays open, marked late, and nothing is posted for it",
		/if \(r\.status === "working"\) \{[\s\S]*?open: \{ \.\.\.open, late: true \}[\s\S]*?return still;/.test(seam) && seam.indexOf('r.status === "working"') < seam.indexOf("postTriageReport("));
	check("main.ts: the report names its conversation (M6) and a late one starts with LATE_LINE",
		/Conversation: \$\{conv\}/.test(src) && /opts\.late \? `\$\{LATE_LINE\}\\n\$\{body\}`/.test(src));
}

if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("ALL PASS");
