// chart-broker-shape.mjs: DEV ONLY (Task 14, fix round 1). Builds metrics answers SHAPED AS THE REAL BROKER ANSWERS them
// (broker/metrics.ts runQuery), for the chart-block tests: the tier choice (raw within 48 h, else 5-minute rollups, hourly when
// the output bucket is an hour or more), and the two answer forms:
//   * uncapped: the stored rows, with ONE null per gap (withGaps: a null just after a row whose successor is further than 3x the
//     step away), nothing before the first stored row or after the last;
//   * capped (more rows than `points`): SQL buckets of width ceil((to - from + 1) / points) from `from`, one null per run of empty
//     buckets (bucketPoints), nothing before the first or after the last filled bucket.
// The logic is copied from metrics.ts (withGaps, bucketPoints, the tier rule) and kept as close as possible; it is a fixture, not a
// second implementation the console relies on. The mock-up's own mock-api.js (evenly spaced points with a null in every empty slot)
// is left alone: the integration ui-test depends on it.

const BUCKET_MS = 5 * 60e3, HOUR_MS = 3600e3, RAW_KEEP_MS = 48 * 3600e3, GAP_FACTOR = 3;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

function withGaps(rows, limit, stepAt) {
	const out = [];
	for (let i = 0; i < rows.length; i++) {
		if (i > 0 && limit > 0 && rows[i][0] - rows[i - 1][0] > limit) out.push([rows[i - 1][0] + stepAt, null]);
		out.push([rows[i][0], rows[i][1]]);
	}
	return out;
}
function bucketPoints(rows, from, width) {
	const out = [];
	let prev = null;
	for (const r of rows) {
		if (prev !== null && r.b > prev + 1) out.push([from + (prev + 1) * width, null]);
		out.push([from + r.b * width, r.v]);
		prev = r.b;
	}
	return out;
}

/** The native cadence of a series as the collector stores it: hw.* every 30 s, vm.* every 60 s. */
export const cadenceOf = (name) => (name.startsWith("vm.") ? 60e3 : 30e3);

/**
 * Stored samples of one series: one reading per cadence inside each of `on` ([startMs, endMs] pairs), nothing elsewhere.
 * value(t) gives the reading (default a gentle wave).
 */
export function samplesOf(name, on, value = (t) => 30 + Math.sin(t / 3.6e6) * 3) {
	const step = cadenceOf(name), out = [];
	for (const [a, b] of on) for (let t = Math.ceil(a / step) * step; t <= b; t += step) out.push([t, +value(t).toFixed(2)]);
	return out;
}

/** One series of the answer, as runQuery would give it for [from, to] at `points` (the console asks 300) with the clock at `now`. */
export function brokerSeries(name, samples, from, to, points, now) {
	from = Math.max(from, now - 400 * 86400e3);
	const max = Math.min(1000, Math.max(1, points));
	const raw = from >= Math.floor((now - RAW_KEEP_MS) / BUCKET_MS) * BUCKET_MS;
	const width = Math.max(1, Math.ceil((to - from + 1) / max));
	const old = !raw && name.startsWith("vm.") && from < now - 90 * 86400e3;
	const tier = raw ? "raw" : (old || width >= HOUR_MS) ? "1h" : "5m";
	const inWin = samples.filter(([t]) => t >= from && t <= to);
	let rows;
	if (tier === "raw") rows = inWin;
	else {
		// The rollup tables: one row per 5-minute or hourly bucket holding a sample (its mean), keyed by the bucket's start.
		const unit = tier === "1h" ? HOUR_MS : BUCKET_MS, by = new Map();
		for (const [t, v] of samples) { const k = Math.floor(t / unit); const a = by.get(k) ?? [0, 0]; a[0] += v; a[1]++; by.set(k, a); }
		const a0 = Math.ceil(from / unit), a1 = Math.floor(to / unit);
		rows = [...by.entries()].filter(([k]) => k >= a0 && k <= a1).sort((x, y) => x[0] - y[0]).map(([k, [s, n]]) => [k * unit, s / n]);
	}
	if (rows.length <= max) {
		if (tier === "raw") { const gaps = []; for (let i = 1; i < rows.length; i++) gaps.push(rows[i][0] - rows[i - 1][0]); const med = median(gaps); return { name, step: tier, points: withGaps(rows, med * GAP_FACTOR, med) }; }
		const unit = tier === "1h" ? HOUR_MS : BUCKET_MS;
		return { name, step: tier, points: withGaps(rows, GAP_FACTOR * unit, unit) };
	}
	const by = new Map();
	for (const [t, v] of rows) { const b = Math.floor((t - from) / width); const a = by.get(b) ?? [0, 0]; a[0] += v; a[1]++; by.set(b, a); }
	return { name, step: tier, points: bucketPoints([...by.entries()].sort((x, y) => x[0] - y[0]).map(([b, [s, n]]) => ({ b, v: s / n })), from, width) };
}
