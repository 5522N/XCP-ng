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
export function historian(entries: readonly MemoryEntryView[], reports: unknown, ledger: unknown, plans: PlanFacts | undefined, now: number): HistorianItem[] {
	if (!Array.isArray(reports)) return [];
	const out: HistorianItem[] = [];
	const taken = new Set<string>();

	// quiet: obsolete() with its 90-day window; oldest entry (the longest quiet) first.
	const quiet = new Set(obsolete(entries, ledger, now, { reports, plans }));
	for (const e of [...entries].filter((x) => quiet.has(x.id)).sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? "") || idNum(a.id) - idNum(b.id))) {
		out.push({ id: e.id, rule: "quiet" }); taken.add(e.id);
	}

	// ignored: walk the reports oldest first, per entry.
	const ordered = reports.filter((r) => isObj(r)).map((r, i) => ({ r, i, t: Number.isFinite(r.opened) ? Number(r.opened) : 0 }))
		.sort((a, b) => a.t - b.t || a.i - b.i).map((x) => useOf(x.r)).filter((u): u is NonNullable<typeof u> => u !== null);
	for (const e of [...entries].sort((a, b) => idNum(a.id) - idNum(b.id))) {
		if (taken.has(e.id)) continue;
		let streak = 0;
		for (const u of ordered) {
			if (!u.context.has(e.id)) continue; // not in context: this report says nothing about the entry
			streak = u.cited.has(e.id) ? 0 : streak + 1;
		}
		if (streak >= IGNORED_AFTER) { out.push({ id: e.id, rule: "ignored" }); taken.add(e.id); }
	}
	return out;
}
