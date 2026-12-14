// stats.ts: the eval harness's statistics (RSI R0, spec section 3, Ruling D): a seeded bootstrap interval for a mean pass
// rate and a paired comparison of two runs over the same cases. Pure functions: no I/O, no clock, no Math.random (a fixed
// seed means the same results always give the same interval, so a gate decision can be reproduced).
//
// Limits: the bootstrap resamples CASES, so it measures which cases happened to be in the set, not the model's run-to-run
// noise (that is reported separately, from consecutive nights); with very few cases the interval is honest but wide.

export type Interval = { mean: number; lo: number; hi: number; /** set (true) only when there was nothing to measure */ empty?: true };
export type PairedDiff = Interval & { signTest: { plus: number; minus: number; p: number } };

/** The default seed: the build's date, fixed so intervals are reproducible. */
export const DEFAULT_SEED = 20261214;
/** The default number of resamples (spec section 3). */
export const DEFAULT_RESAMPLES = 2000;

/** mulberry32: a small seeded generator, uniform in [0, 1). Plenty for resampling; not for anything secret. */
function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** 95 % percentile interval of the mean of `xs` over `n` seeded resamples with replacement. An empty input gives
 *  {mean: 0, lo: 0, hi: 0, empty: true} (never NaN); equal values give lo = hi = mean exactly (no float drift). */
function interval(xs: number[], seed: number, n: number): Interval {
	if (xs.length === 0) return { mean: 0, lo: 0, hi: 0, empty: true };
	if (xs.every((x) => x === xs[0])) return { mean: xs[0], lo: xs[0], hi: xs[0] };
	const rand = rng(seed);
	const k = xs.length;
	const means: number[] = [];
	for (let i = 0; i < Math.max(1, n); i++) {
		let sum = 0;
		for (let j = 0; j < k; j++) sum += xs[Math.floor(rand() * k)];
		means.push(sum / k);
	}
	means.sort((a, b) => a - b);
	const at = (q: number) => means[Math.min(means.length - 1, Math.max(0, Math.floor(q * means.length)))];
	return { mean: mean(xs), lo: at(0.025), hi: at(0.975) };
}

/** Mean of per-case pass rates with a 95 % seeded bootstrap interval over cases. */
export function bootstrapMean(rates: number[], seed = DEFAULT_SEED, n = DEFAULT_RESAMPLES): Interval {
	return interval(rates.filter((r) => Number.isFinite(r)), seed, n);
}

/** Exact two-sided sign-test p over `plus` and `minus` (ties already left out), null hypothesis 0.5. 1 when both are 0. */
function signP(plus: number, minus: number): number {
	const m = plus + minus;
	if (m === 0) return 1;
	const k = Math.min(plus, minus);
	// P(X <= k) for X ~ Binomial(m, 0.5), built iteratively to stay exact for the sizes of an eval set.
	let term = Math.pow(0.5, m), cdf = 0;
	for (let i = 0; i <= k; i++) { cdf += term; term = term * (m - i) / (i + 1); }
	return Math.min(1, 2 * cdf);
}

/** Paired comparison over the case ids both maps hold: per case `a - b` (a is the CANDIDATE, b the baseline, so a positive
 *  mean means a is better), the mean difference with a seeded bootstrap interval, and a sign test over the cases whose
 *  rates differ (reported, never decisive). No shared id gives a flagged empty result. */
export function pairedDiff(a: Map<string, number>, b: Map<string, number>, seed = DEFAULT_SEED, n = DEFAULT_RESAMPLES): PairedDiff {
	const diffs: number[] = [];
	for (const [id, ra] of a) { const rb = b.get(id); if (rb !== undefined && Number.isFinite(ra) && Number.isFinite(rb)) diffs.push(ra - rb); }
	const plus = diffs.filter((d) => d > 0).length, minus = diffs.filter((d) => d < 0).length;
	return { ...interval(diffs, seed, n), signTest: { plus, minus, p: signP(plus, minus) } };
}
