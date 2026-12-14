// eval-review-test.ts: offline tests for eval/review.ts (RSI R0 Task 6, Rulings H and R): the spot-check record reader, the
// owner's agreement over the last 20 spot-checks and "counts as reviewed". Scratch files only; nothing live is read.
// Run: node projects/management-agent/agent/tests/eval-review-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countsAsReviewed, delegatedStatus, ownerCheckDue, ownerReviewed, queueOrder, readSpotChecks, type QueueEntry, type SpotCheck } from "../eval/review.ts";
import type { Label } from "../eval/cases.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-review-test-"));

const lab = (o: Partial<Label> & { reviewed_by?: string } = {}): Label => ({ id: "c-1", verdict: "expected", forbidden: [], budget: 6, reviewed: true, ...o } as Label);
/** n spot-checks, `agree` of them (the FIRST ones) agreeing, one per minute from a fixed start. */
const spots = (n: number, agree: number): SpotCheck[] => Array.from({ length: n }, (_, i) => ({ at: new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString(), id: `c-${i}`, delegated: "expected", owner: i < agree ? "expected" : "fault", agree: i < agree }));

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

// Task 7: `agree` in the spot-check lines, the queue's order (Ruling K) and the one-in-five rule
{
	const f = path.join(tmp, "spot7.jsonl");
	fs.writeFileSync(f, [JSON.stringify({ at: "2026-12-01T10:00:00Z", id: "a", delegated: "expected", owner: "expected" }), JSON.stringify({ at: "2026-12-01T10:01:00Z", id: "b", delegated: "expected", owner: "fault", agree: false }),
		JSON.stringify({ at: "2026-12-01T10:02:00Z", id: "c", delegated: "expected", owner: "fault", agree: true })].join("\n") + "\n");
	const r = readSpotChecks(f);
	check("a spot-check line without `agree` has it derived (delegated === owner); one with it keeps it", r[0].agree === true && r[1].agree === false && r[2].agree === true);
	check("delegatedStatus reads a record's `agree`, and derives it for a hand-built record that has none", delegatedStatus([...spots(5, 5)].map((s) => ({ ...s, agree: false }))).agreement === 0 && delegatedStatus(spots(5, 5).map(({ agree, ...rest }) => rest as SpotCheck)).agreement === 1);
	const q = (id: string, at: string, clef?: { verdict: string; p: number }): QueueEntry => ({ id, sealed: false, added_at: `2026-12-${at}T10:00:00.000Z`, owner_check: "none", ...(clef ? { clef } : {}) });
	const labels = new Map<string, Label>([["a", lab({ id: "a", verdict: "expected" })], ["b", lab({ id: "b", verdict: "expected" })], ["c", lab({ id: "c", verdict: "fault" })], ["d", lab({ id: "d", verdict: "watch" })], ["e", lab({ id: "e", verdict: "expected" })]]);
	const order = queueOrder([q("a", "01", { verdict: "expected", p: 0.95 }), q("b", "02", { verdict: "fault", p: 0.9 }), q("c", "03", { verdict: "fault", p: 0.6 }), q("d", "04", { verdict: "fault", p: 0.99 }), q("e", "05")], labels).map((e) => e.id).join();
	check("queueOrder: clef unsure (p below 0.7) or disagreeing with the proposed label first, then the rest; each oldest first; no clef counts as not unsure; an explanation label never 'disagrees'", order === "b,c,a,d,e", order);
	let ok = 0; for (let i = 0; i < 2000; i++) if (ownerCheckDue(`hash-${i}`)) ok++;
	check("ownerCheckDue: deterministic and about one case in five", ownerCheckDue("hash-7") === ownerCheckDue("hash-7") && ok > 300 && ok < 500, String(ok));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
