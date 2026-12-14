// eval-stats-test.ts: offline tests for eval/stats.ts (seeded bootstrap interval, paired difference, sign test).
// Run: node projects/management-agent/agent/tests/eval-stats-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { bootstrapMean, pairedDiff } from "../eval/stats.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const fin = (...xs: number[]) => xs.every((x) => Number.isFinite(x));

// bootstrapMean
{
	const rates = [1, 0.8, 0.6, 1, 0, 0.4, 1, 1];
	const a = bootstrapMean(rates), b = bootstrapMean(rates);
	check("the same input gives the same output (fixed default seed)", JSON.stringify(a) === JSON.stringify(b), JSON.stringify([a, b]));
	check("mean is the plain mean and lo <= mean <= hi", Math.abs(a.mean - 0.725) < 1e-12 && a.lo <= a.mean && a.mean <= a.hi, JSON.stringify(a));
	const c = bootstrapMean(rates, 7, 500);
	check("another seed or resample count gives a finite interval", fin(c.mean, c.lo, c.hi) && c.lo <= c.hi, JSON.stringify(c));
	const eq = bootstrapMean([0.1, 0.1, 0.1]);
	check("all-equal rates give lo = hi = mean exactly", eq.lo === eq.mean && eq.hi === eq.mean && eq.mean === 0.1, JSON.stringify(eq));
	const none = bootstrapMean([]);
	check("n = 0 gives an empty result with no NaN, flagged", none.mean === 0 && none.lo === 0 && none.hi === 0 && none.empty === true, JSON.stringify(none));
	check("a non-empty result is not flagged empty", a.empty === undefined);
	const one = bootstrapMean([0.5]);
	check("one case gives lo = hi = mean", one.lo === 0.5 && one.hi === 0.5 && one.mean === 0.5);
	const wide = bootstrapMean([0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
	check("a mixed set has a real interval (lo < hi)", wide.lo < wide.hi, JSON.stringify(wide));
}

// pairedDiff
{
	const m = (o: Record<string, number>) => new Map(Object.entries(o));
	const same = pairedDiff(m({ a: 1, b: 0.4, c: 0 }), m({ a: 1, b: 0.4, c: 0 }), 20261214, 2000);
	check("identical maps give 0, 0, 0 and an empty sign test", same.mean === 0 && same.lo === 0 && same.hi === 0 && same.signTest.plus === 0 && same.signTest.minus === 0 && same.signTest.p === 1, JSON.stringify(same));
	const better = pairedDiff(m({ a: 1, b: 1, c: 1, d: 1, e: 0.8, f: 1 }), m({ a: 0.8, b: 0.6, c: 0.8, d: 0.6, e: 0.8, f: 0.8 }), 20261214, 2000);
	check("a is the candidate: a - b, ties left out of the sign test", better.mean > 0 && better.lo > 0 && better.signTest.plus === 5 && better.signTest.minus === 0, JSON.stringify(better));
	check("sign test p is the exact two-sided binomial (5 vs 0 is 0.0625)", Math.abs(better.signTest.p - 0.0625) < 1e-9, String(better.signTest.p));
	const worse = pairedDiff(m({ a: 0, b: 0, c: 0 }), m({ a: 1, b: 1, c: 1 }), 1, 500);
	check("a worse candidate gives a negative mean and hi < 0", worse.mean === -1 && worse.hi < 0 || (worse.mean === -1 && worse.hi === -1), JSON.stringify(worse));
	const part = pairedDiff(m({ a: 1, b: 0 }), m({ a: 0, z: 1 }), 20261214, 100);
	check("only ids in both maps are paired", part.mean === 1 && part.signTest.plus === 1 && part.signTest.minus === 0, JSON.stringify(part));
	const x = pairedDiff(m({ a: 1, b: 0 }), m({ a: 0.5, b: 0.5 }), 20261214, 2000), y = pairedDiff(m({ a: 1, b: 0 }), m({ a: 0.5, b: 0.5 }), 20261214, 2000);
	check("the same inputs give the same interval", JSON.stringify(x) === JSON.stringify(y));
	const empty = pairedDiff(m({}), m({ a: 1 }), 20261214, 100);
	check("no shared ids gives a flagged empty result without NaN", empty.mean === 0 && empty.lo === 0 && empty.hi === 0 && empty.empty === true && empty.signTest.p === 1, JSON.stringify(empty));
}

console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
