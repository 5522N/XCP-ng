// review.ts: who may say a label is "reviewed" (RSI R0, spec Rulings H and R). Pure functions plus one reader; no clock, no
// network. Task 7 (the review queue and the owner's spot-check command) extends this file; this task needs only the part the
// summary and the gate use.
//
// A label's `reviewed` flag says that a person (or, delegated, Claude Code) has read the case and set its verdict. The owner
// spot-checks one case in five; the share of those on which the owner agrees with the delegate's verdict decides whether
// delegated labels still count (Ruling H: agreement >= 80 % over the last 20 spot-checks; fewer than 5 spot-checks so far:
// they count). Ruling R: "counts as reviewed" is COMPUTED when a summary or the gate is built, never stored, so labelHash
// (which ignores `reviewed_by`) does not move when the agreement crosses the line and no result line goes stale.
//
// Spot-check record: <eval dir>/spot-checks.jsonl, one JSON object per line, appended by the owner's spot-check command:
//   { at: ISO time, id: case id, delegated: the delegate's verdict, owner: the owner's verdict }
// Limits: a line that does not parse or lacks a field is skipped (never an error: a half-written line must not stop a
// nightly summary); the order is by `at`, ties keep file order.
import fs from "node:fs";
import type { Label } from "./cases.ts";

/** One owner spot-check of a delegated label. */
export type SpotCheck = { at: string; id: string; delegated: string; owner: string };

/** The window and thresholds of Ruling H, named so a test (and a later change) has one place to look. */
export const SPOT_WINDOW = 20;
export const SPOT_MIN = 5;
export const SPOT_AGREEMENT = 0.8;

/** Every readable spot-check in `file`, oldest first. A missing file gives none. */
export function readSpotChecks(file: string): SpotCheck[] {
	if (!fs.existsSync(file)) return [];
	const out: Array<SpotCheck & { n: number }> = [];
	let n = 0;
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const v = JSON.parse(line);
			if (v && typeof v.at === "string" && typeof v.id === "string" && typeof v.delegated === "string" && typeof v.owner === "string")
				out.push({ at: v.at, id: v.id, delegated: v.delegated, owner: v.owner, n: n++ });
		} catch { /* a cut or damaged line is skipped */ }
	}
	// Oldest first by time (an unparseable time sorts as 0), file order breaking ties.
	out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || a.n - b.n);
	return out.map(({ at, id, delegated, owner }) => ({ at, id, delegated, owner }));
}

/** The owner's agreement with the delegate over the last SPOT_WINDOW spot-checks, and whether delegated labels count now.
 *  `agreement` is null while there are fewer than SPOT_MIN spot-checks (delegated labels count then); `n` is how many
 *  spot-checks it was computed over. */
export function delegatedStatus(spot: readonly SpotCheck[]): { agreement: number | null; counted: boolean; n: number } {
	const last = spot.slice(-SPOT_WINDOW);
	if (last.length < SPOT_MIN) return { agreement: null, counted: true, n: last.length };
	const agreement = last.filter((s) => s.delegated === s.owner).length / last.length;
	return { agreement, counted: agreement >= SPOT_AGREEMENT, n: last.length };
}

/** True when `label` is reviewed by the owner (no `reviewed_by`, or "owner"). Any other reviewer is a delegate. */
export function ownerReviewed(label: Label): boolean {
	const by = (label as Label & { reviewed_by?: unknown }).reviewed_by;
	return by === undefined || by === "owner";
}

/** Does this label count as reviewed for a summary or the gate? An owner-reviewed label always does; a delegated one only
 *  while the owner's agreement holds (delegatedStatus). An unreviewed label never does. Computed per call, never stored. */
export function countsAsReviewed(label: Label | undefined, spot: readonly SpotCheck[]): boolean {
	if (!label || label.reviewed !== true) return false;
	return ownerReviewed(label) || delegatedStatus(spot).counted;
}
