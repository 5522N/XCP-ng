// eval-historian-test.ts: tests for the lesson historian (eval/historian.ts), RSI R1 Task 6 (spec section 7).
// Run: node projects/management-agent/agent/tests/eval-historian-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// Pure code under test: fixtures only, no files, no clock, no network. Generic names, no addresses.
import { historian, IGNORED_AFTER, QUIET_COVERAGE_MIN_MS } from "../eval/historian.ts";
import { memoryFacts } from "../src/memory-view.ts";
import { OBSOLETE_MS } from "../src/memory-insight.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = (x: unknown) => JSON.stringify(x);
const DAY = 24 * 3600_000;
const now = Date.parse("2026-12-16T03:00:00Z");
const ago = (d: number) => new Date(now - d * DAY).toISOString();

const entry = (id: string, daysOld: number, pattern = "controller * hot", plans: string[] = []) =>
	({ id, kind: "entry", author: "owner", at: ago(daysOld), match: { duty: "hardware", pattern }, title: "t", cause: "c", fix: "f", plans, refs: [] });
const views = (...rows: object[]) => memoryFacts({ current: rows }).entries;
/** a report with a memory check: `cited` ids cited, `uncited` ids in context but not cited; `checked` false = no memory read. */
const rep = (daysAgo: number, cited: string[], uncited: string[], checked = true, items: object[] = []) => ({
	id: `r-${daysAgo}-${cited.join("")}-${uncited.join("")}`, opened: now - daysAgo * DAY, items,
	insight: { memoryCited: cited.map((id) => ({ id, how: "matches" })), memoryCheck: { removed: 0, reasons: [], uncited, checked } },
});
const alertItem = (daysAgo: number, text: string) => ({ at: new Date(now - daysAgo * DAY).toISOString(), level: "alert", duty: "hardware", text, fingerprint: "" });

const COVER = rep(70, [], []); // the oldest kept report is 70 days old: the store covers the window
check("OBSOLETE_MS is 90 days (the quiet rule)", OBSOLETE_MS === 90 * DAY);

// ---- quiet ---------------------------------------------------------------------------------------------------------------
{
	check("quiet: an entry 91 days old with no match in the kept reports is proposed; at 89 days it is not",
		J(historian(views(entry("m1", 91)), [COVER], null, undefined, now)) === J([{ id: "m1", rule: "quiet" }]) && J(historian(views(entry("m2", 89)), [COVER], null, undefined, now)) === "[]");
	check("quiet: a match 89 days ago keeps it off, one 91 days ago does not",
		J(historian(views(entry("m1", 200)), [COVER, rep(1, [], [], true, [alertItem(89, "controller 71 C hot")])], null, undefined, now)) === "[]"
		&& J(historian(views(entry("m1", 200)), [COVER, rep(1, [], [], true, [alertItem(91, "controller 71 C hot")])], null, undefined, now)) === J([{ id: "m1", rule: "quiet" }]));
	const withPlan = views(entry("m3", 300, "controller * hot", ["p-fixplan0001"]));
	check("quiet: a plan finished 10 days ago keeps it off; 100 days ago does not; plan facts unknown (undefined) keep it off",
		J(historian(withPlan, [COVER], null, new Map([["p-fixplan0001", { status: "done", finished: now - 10 * DAY }]]), now)) === "[]"
		&& J(historian(withPlan, [COVER], null, new Map([["p-fixplan0001", { status: "done", finished: now - 100 * DAY }]]), now)) === J([{ id: "m3", rule: "quiet" }])
		&& J(historian(withPlan, [COVER], null, undefined, now)) === "[]");
	const led = { byId: { "0123456789abcdef": { id: "0123456789abcdef", duty: "hardware", scope: "host", pattern: "controller <n> C hot", last_seen: ago(5), first_seen: ago(50), count: 2, hours: {}, base_rate: 1, state: "open", triaged: 1 } } };
	check("quiet: a recent ledger sighting keeps it off", J(historian(views(entry("m1", 200)), [COVER], led, undefined, now)) === "[]");
}

// ---- coverage (fix round 1, item 1) --------------------------------------------------------------------------------------
{
	const old = views(entry("m1", 400));
	check("coverage: QUIET_COVERAGE_MIN_MS is 60 days", QUIET_COVERAGE_MIN_MS === 60 * DAY);
	check("coverage: an empty reports store proposes no quiet entry (a volume reset must not retire every old lesson)", J(historian(old, [], null, undefined, now)) === "[]");
	check("coverage: a history only 30 days old proposes no quiet entry", J(historian(old, [rep(30, [], [])], null, undefined, now)) === "[]");
	check("coverage: an oldest report 70 days old and an unmatched entry: quiet; 61 days: quiet; 59 days: not",
		J(historian(old, [rep(70, [], [])], null, undefined, now)) === J([{ id: "m1", rule: "quiet" }]) && J(historian(old, [rep(61, [], [])], null, undefined, now)) === J([{ id: "m1", rule: "quiet" }]) && J(historian(old, [rep(59, [], [])], null, undefined, now)) === "[]");
	const young = views(entry("m2", 20)), five = [6, 5, 4, 3, 2].map((d) => rep(d, [], ["m2"]));
	check("coverage: the ignored rule still works on a short history", J(historian(young, five, null, undefined, now)) === J([{ id: "m2", rule: "ignored" }]));
	// reinstate (item 2): only reports opened after the latest reinstate count
	const re = new Map([["m2", now - 3.5 * DAY]]); // reports 6,5,4 days ago are before; 3 and 2 days ago are after
	check("reinstate: a reinstated entry's streak counts only reports opened after its latest reinstate (2 of 5: not ignored)", J(historian(young, five, null, undefined, now, re)) === "[]");
	const more = [...five, rep(1.5, [], ["m2"]), rep(1.2, [], ["m2"]), rep(1, [], ["m2"])];
	check("reinstate: 5 uncited reports after the reinstate make it ignored again; a reinstate for another entry changes nothing",
		J(historian(young, more, null, undefined, now, re)) === J([{ id: "m2", rule: "ignored" }]) && J(historian(young, five, null, undefined, now, new Map([["m9", now]]))) === J([{ id: "m2", rule: "ignored" }]));
}

// ---- unreadable reports ---------------------------------------------------------------------------------------------------
check("unreadable reports (null, an object, a string) propose nothing: absence of sightings proves nothing",
	[null, undefined, {}, "x", 7].every((r) => J(historian(views(entry("m1", 400)), r, null, undefined, now)) === "[]"));

// ---- ignored -------------------------------------------------------------------------------------------------------------
{
	const m = views(entry("m1", 20)); // young: never quiet, so only the ignored rule can name it
	const five = [6, 5, 4, 3, 2].map((d) => rep(d, [], ["m1"]));
	check("ignored: 5 consecutive reports with it in context (uncited) and never cited propose it", IGNORED_AFTER === 5 && J(historian(m, five, null, undefined, now)) === J([{ id: "m1", rule: "ignored" }]));
	check("ignored: 4 reports are not enough", J(historian(m, five.slice(1), null, undefined, now)) === "[]");
	const withCite = [rep(8, [], ["m1"]), rep(7, [], ["m1"]), rep(6, [], ["m1"]), rep(5, [], ["m1"]), rep(4, ["m1"], []), ...five.slice(0, 4)];
	check("ignored: one citation resets the count (4 + cite + 4 is not enough)", J(historian(m, withCite, null, undefined, now)) === "[]");
	check("ignored: ... and 5 uncited AFTER the citation is", J(historian(m, [rep(9, ["m1"], []), ...five], null, undefined, now)) === J([{ id: "m1", rule: "ignored" }]));
	check("ignored: a citation in the newest report ends the streak", J(historian(m, [...five, rep(1, ["m1"], [])], null, undefined, now)) === "[]");
	check("ignored: a contradicting citation counts as a citation too", J(historian(m, [...five.slice(0, 4), { ...rep(2, [], []), insight: { memoryCited: [{ id: "m1", how: "contradicts" }], memoryCheck: { removed: 0, reasons: [], uncited: [], checked: true } } }], null, undefined, now)) === "[]");
	// order comes from `opened`, not from the array order
	check("ignored: reports are ordered by their time, not their place in the array", J(historian(m, [...five].reverse(), null, undefined, now)) === J([{ id: "m1", rule: "ignored" }])
		&& J(historian(m, [rep(1, ["m1"], []), ...five.map((r) => ({ ...r, opened: r.opened - 10 * DAY }))].reverse(), null, undefined, now)) === "[]");
	check("ignored: reports where it was not in context are skipped (neither count nor reset)",
		J(historian(m, [rep(9, [], ["m1"]), rep(8, [], ["m1"]), rep(7, [], ["m9"]), rep(6, [], ["m1"]), rep(5, [], []), rep(4, [], ["m1"]), rep(3, [], ["m1"])], null, undefined, now)) === J([{ id: "m1", rule: "ignored" }]));
	check("ignored: a report whose memory check did not run (checked false, or no insight) says nothing",
		J(historian(m, [...five.slice(0, 4), rep(2, [], ["m1"], false), { id: "r-x", opened: now - 1.5 * DAY, items: [] }], null, undefined, now)) === "[]");
	check("ignored: malformed insight shapes are skipped, never thrown",
		J(historian(m, [null, 5, { opened: 1, insight: 3 }, { opened: 2, insight: { memoryCheck: "x" } }, ...five], null, undefined, now)) === J([{ id: "m1", rule: "ignored" }]));
	check("ignored: only the entries asked about are named (m2 in context 5 times, not passed in, is not)", J(historian(m, [2, 3, 4, 5, 6].map((d) => rep(d, [], ["m1", "m2"])), null, undefined, now)) === J([{ id: "m1", rule: "ignored" }]));
}

// ---- order and the cap ---------------------------------------------------------------------------------------------------
{
	const es = views(entry("m10", 100), entry("m2", 400), entry("m3", 20), entry("m1", 200), entry("m4", 30));
	const five = [COVER, ...[6, 5, 4, 3, 2].map((d) => rep(d, [], ["m3", "m4"]))];
	const out = historian(es, five, null, undefined, now);
	check("order: quiet first, the longest quiet entry first, then ignored by id number", J(out) === J([{ id: "m2", rule: "quiet" }, { id: "m1", rule: "quiet" }, { id: "m10", rule: "quiet" }, { id: "m3", rule: "ignored" }, { id: "m4", rule: "ignored" }]), J(out));
	check("order: the same inputs in another order give the same answer (deterministic)", J(historian([...es].reverse(), [...five].reverse(), null, undefined, now)) === J(out));
	check("no cap here: every candidate is returned (the broker's 3 a night counts what is filed and skips entries with open drafts)", out.length === 5);
	const both = views(entry("m1", 200));
	check("an entry that is both quiet and ignored is named once, as quiet", J(historian(both, five.map((r) => ({ ...r, insight: { ...r.insight, memoryCited: [], memoryCheck: { ...r.insight.memoryCheck, uncited: ["m1"] } } })), null, undefined, now)) === J([{ id: "m1", rule: "quiet" }]));
	check("no entries: nothing", J(historian([], five, null, undefined, now)) === "[]");
}

console.log(fails ? `FAILED ${fails}` : "ALL PASS");
process.exit(fails ? 1 : 0);
