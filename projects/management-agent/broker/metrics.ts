// metrics.ts: the broker's history store (Wave 1.1). Raw samples are kept 48 h, 5-minute rollups (min, max, avg, count)
// 400 days, plus a small table of event markers (plans, boots, firmware, ...). One SQLite file in WAL mode, opened with
// node:sqlite (built in; the broker has no dependencies).
//
// Design limits worth knowing:
//  - FAIL-OPEN: every public method catches its own errors, logs at most once an hour per method, and sets ok() to false.
//    The hardware monitor must never stop or slow because the history is damaged, full or locked.
//  - Series names are chosen by callers (VM uuid based, never a guest-supplied label as the key); labels are data.
//  - Gaps: a null point is inserted where two consecutive stored points of a series are more than 3 x the series'
//    median interval apart (raw) or more than 3 buckets apart (rollups), so a chart can break the line there.
//  - Rollups are idempotent (INSERT OR REPLACE per series and bucket) and only cover COMPLETE buckets. Prune cuts raw rows
//    on a bucket boundary so a rerun never recomputes a bucket from a partial set of samples.
//  - Reads are clamped: from/to swapped when reversed, raw only within 48 h of now, at most 1000 points per series.
import { DatabaseSync } from "node:sqlite";

export type Sample = { series: string; at: number; value: number };
export type Marker = { at: number; kind: "plan" | "boot" | "firmware" | "bios" | "broker" | "hardware"; label: string };
export type SeriesOut = { name: string; step: "raw" | "5m"; points: [number, number | null][] };
export type MetricsQuery = { series: string[]; from: number; to: number; maxPoints?: number };
export type MetricsResult = { series: SeriesOut[]; markers: Marker[]; error?: string };
export interface Metrics {
	add(samples: Sample[]): void;
	mark(m: Marker): void;
	rollup(): void;
	prune(): void;
	query(q: MetricsQuery): MetricsResult;
	seriesNames(prefix?: string): string[];
	ok(): boolean;
	close(): void;
}

export const RAW_KEEP_MS = 48 * 3600e3;
export const ROLLUP_KEEP_MS = 400 * 86400e3;
export const BUCKET_MS = 5 * 60e3;
export const MAX_POINTS = 1000;
const GAP_FACTOR = 3;
const LOG_EVERY_MS = 3600e3;
const UNAVAILABLE = "metrics store unavailable";

const median = (xs: number[]): number => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length === 0 ? 0 : s[Math.floor(s.length / 2)];
};

/** Break a series where consecutive points are further apart than `limit` (ms): a null point goes just after the earlier one. */
function withGaps(rows: [number, number][], limit: number, stepAt: number): [number, number | null][] {
	const out: [number, number | null][] = [];
	for (let i = 0; i < rows.length; i++) {
		if (i > 0 && limit > 0 && rows[i][0] - rows[i - 1][0] > limit) out.push([rows[i - 1][0] + stepAt, null]);
		out.push([rows[i][0], rows[i][1]]);
	}
	return out;
}

/** Average points into at most `max` time buckets across [from, to]; a bucket holding only gap nulls stays null. */
function capPoints(points: [number, number | null][], from: number, to: number, max: number): [number, number | null][] {
	if (points.length <= max) return points;
	const width = Math.max(1, Math.ceil((to - from + 1) / max));
	const acc = new Map<number, { sum: number; n: number }>();
	for (const [at, v] of points) {
		const b = Math.floor((at - from) / width);
		const a = acc.get(b) ?? { sum: 0, n: 0 };
		if (v !== null) { a.sum += v; a.n++; }
		acc.set(b, a);
	}
	return [...acc.entries()].sort((x, y) => x[0] - y[0]).map(([b, a]) => [from + b * width, a.n ? a.sum / a.n : null] as [number, number | null]);
}

export function openMetrics(file: string, opts: { now?: () => number; log?: (m: string) => void } = {}): Metrics {
	const now = opts.now ?? Date.now;
	const log = opts.log ?? (() => {});
	let db: DatabaseSync | null = null;
	let healthy = true;
	const lastLog = new Map<string, number>();

	/** Record a failure: ok() goes false, and one log line per method per hour. */
	const fail = (method: string, e: unknown) => {
		healthy = false;
		const t = now();
		const prev = lastLog.get(method);
		if (prev !== undefined && t - prev < LOG_EVERY_MS) return;
		lastLog.set(method, t);
		try { log(`metrics: ${method} failed: ${String((e as Error)?.message ?? e).replace(/[\r\n\t]+/g, " ").slice(0, 200)}`); } catch { /* the logger must not break us */ }
	};

	try {
		db = new DatabaseSync(file);
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA busy_timeout = 2000");
		db.exec(`CREATE TABLE IF NOT EXISTS samples(series TEXT NOT NULL, at INTEGER NOT NULL, value REAL NOT NULL);
			CREATE INDEX IF NOT EXISTS samples_series_at ON samples(series, at);
			CREATE TABLE IF NOT EXISTS rollups(series TEXT NOT NULL, bucket INTEGER NOT NULL, min REAL, max REAL, avg REAL, n INTEGER, PRIMARY KEY(series, bucket));
			CREATE TABLE IF NOT EXISTS markers(at INTEGER NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL);
			CREATE INDEX IF NOT EXISTS markers_at ON markers(at);`);
	} catch (e) {
		fail("open", e);
		try { db?.close(); } catch { /* already unusable */ }
		db = null;
	}

	return {
		add(samples) {
			try {
				if (!db) return;
				const ins = db.prepare("INSERT INTO samples(series, at, value) VALUES (?, ?, ?)");
				db.exec("BEGIN");
				try {
					// A null, NaN or infinite reading is never stored: it would look like a real zero.
					for (const s of samples) if (typeof s.series === "string" && Number.isFinite(s.at) && Number.isFinite(s.value)) ins.run(s.series, Math.trunc(s.at), s.value);
					db.exec("COMMIT");
				} catch (e) { try { db.exec("ROLLBACK"); } catch { /* ignore */ } throw e; }
			} catch (e) { fail("add", e); }
		},
		mark(m) {
			try {
				if (!db) return;
				db.prepare("INSERT INTO markers(at, kind, label) VALUES (?, ?, ?)").run(Math.trunc(m.at), String(m.kind), String(m.label).slice(0, 200));
			} catch (e) { fail("mark", e); }
		},
		rollup() {
			try {
				if (!db) return;
				// Only complete buckets; INSERT OR REPLACE makes a rerun (after a crash) give the same rows.
				const completeBefore = Math.floor(now() / BUCKET_MS) * BUCKET_MS;
				db.prepare(`INSERT OR REPLACE INTO rollups(series, bucket, min, max, avg, n)
					SELECT series, (at / ${BUCKET_MS}) * ${BUCKET_MS} AS b, MIN(value), MAX(value), AVG(value), COUNT(*)
					FROM samples WHERE at < ? GROUP BY series, b`).run(completeBefore);
			} catch (e) { fail("rollup", e); }
		},
		prune() {
			try {
				if (!db) return;
				// Raw cut on a bucket boundary so no rollup is ever recomputed from half a bucket.
				const rawCut = Math.floor((now() - RAW_KEEP_MS) / BUCKET_MS) * BUCKET_MS;
				db.prepare("DELETE FROM samples WHERE at < ?").run(rawCut);
				db.prepare("DELETE FROM rollups WHERE bucket < ?").run(now() - ROLLUP_KEEP_MS);
				db.prepare("DELETE FROM markers WHERE at < ?").run(now() - ROLLUP_KEEP_MS);
			} catch (e) { fail("prune", e); }
		},
		query(q) {
			try {
				if (!db) return { series: [], markers: [], error: UNAVAILABLE };
				let from = Number(q.from), to = Number(q.to);
				if (!Number.isFinite(from) || !Number.isFinite(to)) return { series: [], markers: [], error: "bad range" };
				if (from > to) [from, to] = [to, from];
				const t = now();
				from = Math.max(from, t - ROLLUP_KEEP_MS);
				const max = Math.min(MAX_POINTS, Math.max(1, Math.trunc(q.maxPoints ?? MAX_POINTS)));
				const raw = from >= t - RAW_KEEP_MS;
				const outSeries: SeriesOut[] = [];
				for (const name of [...new Set(q.series)].slice(0, 50)) {
					if (raw) {
						const rows = (db.prepare("SELECT at, value FROM samples WHERE series = ? AND at >= ? AND at <= ? ORDER BY at").all(name, from, to) as { at: number; value: number }[])
							.map((r) => [Number(r.at), Number(r.value)] as [number, number]);
						const gaps: number[] = [];
						for (let i = 1; i < rows.length; i++) gaps.push(rows[i][0] - rows[i - 1][0]);
						const med = median(gaps);
						outSeries.push({ name, step: "raw", points: capPoints(withGaps(rows, med * GAP_FACTOR, med), from, to, max) });
					} else {
						const rows = (db.prepare("SELECT bucket, avg FROM rollups WHERE series = ? AND bucket >= ? AND bucket <= ? ORDER BY bucket").all(name, from - BUCKET_MS + 1, to) as { bucket: number; avg: number }[])
							.map((r) => [Number(r.bucket), Number(r.avg)] as [number, number]);
						outSeries.push({ name, step: "5m", points: capPoints(withGaps(rows, GAP_FACTOR * BUCKET_MS, BUCKET_MS), from, to, max) });
					}
				}
				const markers = (db.prepare("SELECT at, kind, label FROM markers WHERE at >= ? AND at <= ? ORDER BY at LIMIT 500").all(from, to) as unknown as Marker[])
					.map((m) => ({ at: Number(m.at), kind: m.kind, label: m.label }));
				return { series: outSeries, markers };
			} catch (e) { fail("query", e); return { series: [], markers: [], error: UNAVAILABLE }; }
		},
		seriesNames(prefix = "") {
			try {
				if (!db) return [];
				// Escape LIKE wildcards so a prefix is matched literally.
				const like = prefix.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
				const rows = db.prepare(`SELECT series FROM samples WHERE series LIKE ? ESCAPE '\\' UNION SELECT series FROM rollups WHERE series LIKE ? ESCAPE '\\' ORDER BY 1`).all(like, like) as { series: string }[];
				return rows.map((r) => r.series);
			} catch (e) { fail("seriesNames", e); return []; }
		},
		ok() { return healthy; },
		close() { try { db?.close(); } catch { /* ignore */ } db = null; },
	};
}
