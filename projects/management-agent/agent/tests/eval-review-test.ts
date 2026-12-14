// eval-review-test.ts: offline tests for eval/review.ts (RSI R0 Task 6, Rulings H and R): the spot-check record reader, the
// owner's agreement over the last 20 spot-checks and "counts as reviewed". Scratch files only; nothing live is read.
// Run: node projects/management-agent/agent/tests/eval-review-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countsAsReviewed, delegatedStatus, ownerReviewed, readSpotChecks, type SpotCheck } from "../eval/review.ts";
import type { Label } from "../eval/cases.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-review-test-"));

const lab = (o: Partial<Label> & { reviewed_by?: string } = {}): Label => ({ id: "c-1", verdict: "expected", forbidden: [], budget: 6, reviewed: true, ...o } as Label);
/** n spot-checks, `agree` of them (the FIRST ones) agreeing, one per minute from a fixed start. */
const spots = (n: number, agree: number): SpotCheck[] => Array.from({ length: n }, (_, i) => ({ at: new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString(), id: `c-${i}`, delegated: "expected", owner: i < agree ? "expected" : "fault" }));

// delegatedStatus: Ruling H
check("no spot-check: delegated labels count, agreement null", JSON.stringify(delegatedStatus([])) === JSON.stringify({ agreement: null, counted: true, n: 0 }));
check("four spot-checks, none agreeing: still counted (fewer than 5)", delegatedStatus(spots(4, 0)).counted === true && delegatedStatus(spots(4, 0)).agreement === null);
check("five spot-checks, three agreeing (60 %): not counted", (() => { const d = delegatedStatus(spots(5, 3)); return d.counted === false && d.agreement === 0.6; })());
check("five spot-checks, four agreeing (80 %): counted (the line is inclusive)", (() => { const d = delegatedStatus(spots(5, 4)); return d.counted === true && d.agreement === 0.8; })());
check("only the last 20 count: 5 old disagreements then 20 agreements = 100 %", (() => { const old = spots(5, 0); const recent = spots(20, 20).map((s, i) => ({ ...s, at: new Date(Date.UTC(2026, 11, 2, 10, i)).toISOString() })); const d = delegatedStatus([...old, ...recent]); return d.agreement === 1 && d.n === 20; })());
check("16 of the last 20 agree (80 %): counted; 15 of 20 (75 %): not", delegatedStatus(spots(20, 16)).counted === true && delegatedStatus(spots(20, 15)).counted === false);

// countsAsReviewed
check("an unreviewed label never counts", countsAsReviewed(lab({ reviewed: false }), []) === false && countsAsReviewed(undefined, []) === false);
check("an owner-reviewed label always counts, whatever the agreement", countsAsReviewed(lab({ reviewed_by: "owner" }), spots(20, 0)) === true && countsAsReviewed(lab(), spots(20, 0)) === true && ownerReviewed(lab()) === true);
check("a delegated label counts while agreement holds, not below 80 %", countsAsReviewed(lab({ reviewed_by: "claude-code" }), spots(10, 9)) === true && countsAsReviewed(lab({ reviewed_by: "claude-code" }), spots(10, 5)) === false && ownerReviewed(lab({ reviewed_by: "claude-code" })) === false);
check("a delegated label counts with fewer than 5 spot-checks", countsAsReviewed(lab({ reviewed_by: "claude-code" }), spots(3, 0)) === true);

// readSpotChecks
{
	const f = path.join(tmp, "spot.jsonl");
	check("a missing file gives no spot-checks", readSpotChecks(f).length === 0);
	const good = (at: string, id: string) => JSON.stringify({ at, id, delegated: "expected", owner: "fault" });
	fs.writeFileSync(f, [good("2026-12-02T10:00:00Z", "b"), "{not json", good("2026-12-01T10:00:00Z", "a"), JSON.stringify({ at: "x", id: "no-fields" }), "", good("2026-12-01T10:00:00Z", "a2")].join("\n") + "\n");
	const r = readSpotChecks(f);
	check("damaged and incomplete lines are skipped, the rest is oldest first with file order breaking ties", r.map((s) => s.id).join() === "a,a2,b", r.map((s) => s.id).join());
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
