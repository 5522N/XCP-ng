// RSI R1 Task 6 (spec section 7): the historian. It PROPOSES retiring lessons that have gone quiet or are ignored; it never
// suspends and never retracts (the broker files a retract draft by "historian" for each proposal, at most 3 a night, and the
// owner's Touch ID decides).
//
//   quiet    no match in the kept history (the reports, the ledger) for 90 days and every plan the entry names older: exactly
//            memory-insight.ts obsolete() with OBSOLETE_MS = 90 days.
//   ignored  given to triage in context and not cited in 5 consecutive incident reports that had it in context. "In context" is
//            the report's insight.memoryCited ∪ insight.memoryCheck.uncited (ids the context gave but the answer did not cite).
//            Reports are taken oldest first (`opened`); a report whose memory check did not run (`checked` not true) says nothing
//            about use and is skipped; a report where the entry was not in context is skipped; one citation (matches or
//            contradicts) resets the count.
//
// Fix round 1: the quiet rule needs the kept reports to cover the window (see the code); a reinstated entry's ignored streak counts
// only reports opened after its latest reinstate (`reinstatedAt`: current entry id -> that line's time, ms).
// Pure: everything is passed in (no clock, no file reads). Only CURRENT entries are considered (a suspended or retracted one is
// not current, so the caller passes it out). Unreadable reports (not an array) give no proposal at all: absence of sightings
// proves nothing. `plans` absent means the plan records are unknown, so an entry that names plans is never called quiet (the
// rule of obsolete()). The result is every candidate, in a fixed order (quiet first, the longest-quiet entry first, then
// ignored by id); the 3-a-night cap is the broker's, which also skips entries with an open draft or inside a cooldown, so a
// cap here would let three skipped entries starve the rest.
import { obsolete, type PlanFacts } from "../src/memory-insight.ts";
import type { MemoryEntryView } from "../src/memory-view.ts";

export type HistorianRule = "quiet" | "ignored";
export type HistorianItem = { id: string; rule: HistorianRule };
/** The coverage the kept reports must show before an ABSENCE of sightings counts as quiet: the oldest kept report opened at least
 *  this long ago. Reports are kept only 90 days (REPORTS_KEPT_MS), so their oldest member is almost never 90 days old; 60 days
 *  shows the store has run long enough to have seen a recurring alert, without switching the rule off for good. */
export const QUIET_COVERAGE_MIN_MS = 60 * 24 * 3600_000;
/** Consecutive in-context reports without a citation that make a lesson "ignored". */
export const IGNORED_AFTER = 5;

const isObj = (x: unknown): x is Record<string, any> => typeof x === "object" && x !== null && !Array.isArray(x);
const idNum = (id: string): number => Number(id.slice(1));

/** The ids a report's triage run had in context and the ids it cited; null when the report says nothing (no readable memory check). */
function useOf(r: unknown): { cited: Set<string>; context: Set<string> } | null {
	const ins = isObj(r) && isObj(r.insight) ? r.insight : null;
	const mc = ins && isObj(ins.memoryCheck) ? ins.memoryCheck : null;
	if (!ins || !mc || mc.checked !== true) return null;
	const cited = new Set<string>();
	for (const c of Array.isArray(ins.memoryCited) ? ins.memoryCited : []) if (isObj(c) && typeof c.id === "string") cited.add(c.id);
	const context = new Set<string>(cited);
	for (const u of Array.isArray(mc.uncited) ? mc.uncited : []) if (typeof u === "string") context.add(u);
	return { cited, context };
}

/**
 * The proposals for tonight. `entries` the current entries (memory-view MemoryEntryView); `reports` the agent's kept incident
 * reports (the array of reports.json) or null/unreadable; `ledger` the recurring-alert ledger or null (then only reports and
 * plans decide the quiet rule); `plans` the plan facts or undefined; `now` ms.
 */
export function historian(entries: readonly MemoryEntryView[], reports: unknown, ledger: unknown, plans: PlanFacts | undefined, now: number, reinstatedAt?: ReadonlyMap<string, number>): HistorianItem[] {
	if (!Array.isArray(reports)) return [];
	const out: HistorianItem[] = [];
	const taken = new Set<string>();

	// quiet: obsolete() with its 90-day window; oldest entry (the longest quiet) first. Fix round 1 (item 1): absence of a match
	// proves nothing unless the kept reports COVER the window: at least one report, and the oldest one opened at least
	// QUIET_COVERAGE_MIN_MS ago (an empty store after a volume reset, or the 500-report cap shortening the history, covers nothing).
	const opened = reports.map((r) => (isObj(r) && Number.isFinite(r.opened) ? Number(r.opened) : NaN)).filter(Number.isFinite);
	const covered = opened.length > 0 && Math.min(...opened) <= now - QUIET_COVERAGE_MIN_MS;
	const quiet = new Set(covered ? obsolete(entries, ledger, now, { reports, plans }) : []);
	for (const e of [...entries].filter((x) => quiet.has(x.id)).sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? "") || idNum(a.id) - idNum(b.id))) {
		out.push({ id: e.id, rule: "quiet" }); taken.add(e.id);
	}

	// ignored: walk the reports oldest first, per entry.
	const ordered = reports.filter((r) => isObj(r)).map((r, i) => ({ r, i, t: Number.isFinite(r.opened) ? Number(r.opened) : 0 }))
		.sort((a, b) => a.t - b.t || a.i - b.i).map((x) => ({ t: x.t, u: useOf(x.r) })).filter((x): x is { t: number; u: NonNullable<ReturnType<typeof useOf>> } => x.u !== null);
	for (const e of [...entries].sort((a, b) => idNum(a.id) - idNum(b.id))) {
		if (taken.has(e.id)) continue;
		let streak = 0;
		// Fix round 1 (item 2): a reinstated entry starts again; only reports opened after its latest reinstate count.
		const from = reinstatedAt?.get(e.id) ?? -Infinity;
		for (const { t, u } of ordered) {
			if (t <= from || !u.context.has(e.id)) continue; // not in context: this report says nothing about the entry
			streak = u.cited.has(e.id) ? 0 : streak + 1;
		}
		if (streak >= IGNORED_AFTER) { out.push({ id: e.id, rule: "ignored" }); taken.add(e.id); }
	}
	return out;
}
