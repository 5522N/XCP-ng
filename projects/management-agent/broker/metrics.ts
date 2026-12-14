// metrics.ts: the broker's history store (Wave 1.1). Raw samples are kept 48 h, 5-minute rollups (min, max, avg, count)
// 400 days, plus a small table of event markers (plans, boots, firmware, ...). One SQLite file in WAL mode, opened with
// node:sqlite (built in; the broker has no dependencies).
//
// Design limits worth knowing:
//  - FAIL-OPEN: every public method catches its own errors, logs at most once an hour per method, and sets ok() to false.
//    The hardware monitor must never stop or slow because the history is damaged, full or locked.
//  - Series names are chosen by callers (VM uuid based, never a guest-supplied label as the key); labels are data.
//  - Gaps: an uncapped answer gets a null point where two consecutive stored points of a series are more than 3 x the
//    series' median interval apart (raw) or more than 3 buckets apart (rollups). A capped answer (more rows than maxPoints)
//    is aggregated INSIDE SQLite into time buckets (only <= maxPoints rows leave the database) and every run of empty
//    buckets between two filled ones becomes one null point, so a chart breaks its line there.
//  - Size: series names live once in `series`; samples and rollups are WITHOUT ROWID tables keyed (sid, at) and
//    (sid, bucket), where a rollup's `bucket` is the 5-minute bucket INDEX (at / 300000), not milliseconds.
//  - Rollups are incremental and idempotent: a watermark in `meta` marks the buckets already rolled; each run redoes from one
//    bucket before it up to the last COMPLETE bucket (INSERT OR REPLACE per series and bucket, so a rerun after a crash
//    gives the same rows). A sample arriving more than one bucket late is never rolled up (limit). Prune cuts raw rows on a
//    bucket boundary so a bucket is never recomputed from a partial set of samples.
//  - Wide answers: reading ~115k 5-minute rollup rows per series costs ~20 ms in SQLite, so a capped query whose output
//    bucket is an hour or more wide reads `rollups1h` instead (one weighted-average REAL per series and hour, rebuilt from
//    `rollups` by the same incremental run; about 1 byte per 5-minute row on disk).
//  - Retention by class: raw 48 h for all; 5-minute rollups 400 days, except vm.* series (90 days; older ranges answer
//    from the hourly tier, which every series keeps 400 days).
//  - Recovery: after an open error the store tries to open again, at most once an hour; ok() is true again once a
//    method succeeds. close() is called from the broker's exit and SIGTERM/SIGINT handlers (broker.ts startMetrics).
//  - Reads are clamped: from/to swapped when reversed, raw only from the raw tier's prune floor (48 h before now, rounded
//    down to the 5-minute bucket), at most 1000 points per series, at most 500 markers (non-plan kinds first, then the
//    newest plans; newest first within each group).
//
// Series names (fixed; written by metrics-wire.ts, read by GET /v1/metrics):
//   hw.inlet, hw.cpu1, hw.cpu2   iLO sensors "01-Inlet Ambient", "02-CPU 1", "03-CPU 2" (deg C), every 30 s
//   hw.ctrl                      the RAID controller (deg C) as ssacli reports it, only on the tick after a fresh dom0 read
//   hw.ctrl.slot                 the iLO sensor of the controller's PCI slot (deg C), every 30 s (two sources, two series:
//                                their offset differs; the trend rule reads this one)
//   hw.pcizone.max               the highest "PCI n Zone" sensor (deg C)
//   hw.fan.<n>                   fan n's speed (%), n = the digits of the fan's name ("Fan 2" -> hw.fan.2)
//   hw.psu.watts                 consumed watts (Redfish Power, PowerControl[0].PowerConsumedWatts), once per 5-min read;
//                                0 is "no reading" and is not stored
//   vm.<uuid>.cpu, .mem_used_mib, .disk_read_bps, .disk_write_bps, .net_rx_bps, .net_tx_bps
//                                XO's per-VM stats averaged over the last minute, every 60 s, running VMs only
//   sr.<uuid>.used               an SR's physically used bytes (XO physical_usage), once per clock hour from the collector's
//                                5-minute maintenance (digest storage forecast, roadmap 2.8); 400-day class, as hw.*
// Marker kinds: plan ("<verb> <final status>"), boot ("host booted"), firmware ("<component> <old> -> <new>"),
// bios ("ThermalConfig <old> -> <new>"), broker ("broker started"), hardware (A1 / A2 record opened),
// trend ("controller +<n> C in <m> min (peak <p> C)", roadmap 3.6: a fast-rise finding first appeared).
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type Sample = { series: string; at: number; value: number };
export type Marker = { at: number; kind: "plan" | "boot" | "firmware" | "bios" | "broker" | "hardware" | "trend"; label: string };
export type SeriesOut = { name: string; step: "raw" | "5m" | "1h"; points: [number, number | null][] };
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
const HOUR_MS = 3600e3;
export const VM_PREFIX = "vm.";
export const VM_FINE_KEEP_MS = 90 * 86400e3; // 5-minute rollups of vm.* series; every other series keeps them ROLLUP_KEEP_MS
export const MAX_POINTS = 1000;
/** At most this many markers per answer: every non-plan marker first, then the newest plan markers (final-review I2). */
export const MAX_MARKERS = 500;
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

/** Points from SQL time buckets (index b, value): one null for every run of empty buckets between two filled ones. */
function bucketPoints(rows: { b: number; v: number }[], from: number, width: number): [number, number | null][] {
	const out: [number, number | null][] = [];
	let prev: number | null = null;
	for (const r of rows) {
		const b = Number(r.b);
		if (prev !== null && b > prev + 1) out.push([from + (prev + 1) * width, null]);
		out.push([from + b * width, Number(r.v)]);
		prev = b;
	}
	return out;
}

/** Look a series name up to its id (never creating one); undefined when the store has no such series. */
type IdLookup = (d: DatabaseSync, name: string) => number | undefined;

/** The one query implementation, shared by openMetrics (the broker's read-write store) and openMetricsReadOnly (the
 *  Mac-side as-of reader, RSI R0): the tier choice, capping, gaps and markers are identical because it is the same code.
 *  It only reads; any failure throws and the caller decides what an error looks like. `nowMs` is the clock the retention
 *  floors are measured from (the broker's injected clock; the read-only reader's own clock). */
function runQuery(d: DatabaseSync, nowMs: number, q: MetricsQuery, idOf: IdLookup): MetricsResult {
	let from = Math.trunc(Number(q.from)), to = Math.trunc(Number(q.to));
	if (!Number.isFinite(from) || !Number.isFinite(to)) return { series: [], markers: [], error: "bad range" };
	if (from > to) [from, to] = [to, from];
	const t = nowMs;
	from = Math.max(from, t - ROLLUP_KEEP_MS);
	const max = Math.min(MAX_POINTS, Math.max(1, Math.trunc(q.maxPoints ?? MAX_POINTS)));
	// Final-review M13: raw when `from` is at or after the raw tier's prune floor (rounded down to the 5-minute bucket,
	// as prune() cuts), not after now - 48 h: a caller's "now - 48 h" arrives a few ms early by the broker's clock.
	// Limit: within the first ms after a bucket boundary the floor gives no slack, and a 48 h query falls to rollups.
	const raw = from >= Math.floor((t - RAW_KEEP_MS) / BUCKET_MS) * BUCKET_MS;
	const width = Math.max(1, Math.ceil((to - from + 1) / max)); // ms per output bucket when capped
	// Bucket ranges start at the first bucket that begins at or after `from`, so no row before `from` can fall into bucket 0.
	const lo = Math.ceil(from / BUCKET_MS), hi = Math.floor(to / BUCKET_MS);
	const loH = Math.ceil(from / HOUR_MS), hiH = Math.floor(to / HOUR_MS);
	const outSeries: SeriesOut[] = [];
	for (const name of [...new Set(q.series)].slice(0, 100)) {
		// vm.* series keep 5-minute rollups for 90 days only: older ranges (and any hour-wide output) use the hourly tier.
		const old = !raw && name.startsWith(VM_PREFIX) && from < t - VM_FINE_KEEP_MS;
		const tier: "raw" | "5m" | "1h" = raw ? "raw" : (old || width >= HOUR_MS) ? "1h" : "5m";
		const step = tier === "1h" ? "1h" : tier;
		const sid = idOf(d, name);
		if (sid === undefined) { outSeries.push({ name, step, points: [] }); continue; }
		const unit = tier === "1h" ? HOUR_MS : BUCKET_MS;
		const tbl = tier === "1h" ? "rollups1h" : "rollups", key = tier === "1h" ? "hour" : "bucket";
		const a0 = tier === "1h" ? loH : lo, a1 = tier === "1h" ? hiH : hi;
		// How many rows would answer this? Stop counting at max + 1: that alone says "capped".
		const cr = (tier === "raw"
			? d.prepare("SELECT COUNT(*) c FROM (SELECT 1 FROM samples WHERE sid = ? AND at >= ? AND at <= ? LIMIT ?)").get(sid, from, to, max + 1)
			: d.prepare(`SELECT COUNT(*) c FROM (SELECT 1 FROM ${tbl} WHERE sid = ? AND ${key} >= ? AND ${key} <= ? LIMIT ?)`).get(sid, a0, a1, max + 1)) as { c: number };
		const cnt = Number(cr.c);
		if (cnt <= max) {
			const rows = (tier === "raw"
				? d.prepare("SELECT at AS x, value AS v FROM samples WHERE sid = ? AND at >= ? AND at <= ? ORDER BY at").all(sid, from, to)
				: d.prepare(`SELECT ${key} * ${unit} AS x, avg AS v FROM ${tbl} WHERE sid = ? AND ${key} >= ? AND ${key} <= ? ORDER BY ${key}`).all(sid, a0, a1)
			) as { x: number; v: number }[];
			const pairs = rows.map((r) => [Number(r.x), Number(r.v)] as [number, number]);
			if (tier === "raw") {
				const gaps: number[] = [];
				for (let i = 1; i < pairs.length; i++) gaps.push(pairs[i][0] - pairs[i - 1][0]);
				const med = median(gaps);
				outSeries.push({ name, step, points: withGaps(pairs, med * GAP_FACTOR, med) });
			} else outSeries.push({ name, step, points: withGaps(pairs, GAP_FACTOR * unit, unit) });
		} else {
			// Capped: aggregate in SQL (integer division of the time offset by the bucket width), so at most `max` rows
			// come back. CAST keeps the division integer whatever way the driver binds a JS number.
			const rows = (tier === "raw"
				? d.prepare(`SELECT (at - CAST(? AS INTEGER)) / CAST(? AS INTEGER) AS b, AVG(value) AS v FROM samples WHERE sid = ? AND at >= ? AND at <= ? GROUP BY b ORDER BY b`).all(from, width, sid, from, to)
				: d.prepare(`SELECT (${key} * ${unit} - CAST(? AS INTEGER)) / CAST(? AS INTEGER) AS b, AVG(avg) AS v FROM ${tbl} WHERE sid = ? AND ${key} >= ? AND ${key} <= ? GROUP BY b ORDER BY b`).all(from, width, sid, a0, a1)
			) as { b: number; v: number }[];
			outSeries.push({ name, step, points: bucketPoints(rows, from, width) });
		}
	}
	// Final-review I2: every non-plan marker first (bios, firmware, boot, hardware, broker: the ones a chart exists for),
	// newest first, then the newest plan markers up to MAX_MARKERS in all. A plain ORDER BY at LIMIT kept the OLDEST.
	const rare = d.prepare("SELECT at, kind, label FROM markers WHERE at >= ? AND at <= ? AND kind <> 'plan' ORDER BY at DESC LIMIT ?").all(from, to, MAX_MARKERS) as unknown as Marker[];
	const plans = d.prepare("SELECT at, kind, label FROM markers WHERE at >= ? AND at <= ? AND kind = 'plan' ORDER BY at DESC LIMIT ?").all(from, to, Math.max(0, MAX_MARKERS - rare.length)) as unknown as Marker[];
	const markers = [...rare, ...plans].map((m) => ({ at: Number(m.at), kind: m.kind, label: m.label }));
	return { series: outSeries, markers };
}

/** The series names starting with `prefix` (LIKE wildcards escaped), shared by both stores. */
function listSeries(d: DatabaseSync, prefix: string): string[] {
	const like = prefix.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
	const rows = d.prepare("SELECT name FROM series WHERE name LIKE ? ESCAPE '\\' ORDER BY name").all(like) as { name: string }[];
	return rows.map((r) => r.name);
}

/** The query side of the store for a reader that must never write (RSI R0's as-of replay on the Mac, spec "as-of reading").
 *  Opens `file` with `{ readOnly: true }` (node:sqlite's option name in this Node), creates no schema, no WAL switch and
 *  no series, and throws when the file is missing or is not a metrics store. Same answers as openMetrics(...).query for the
 *  same file and clock, because both run runQuery. `now` defaults to the wall clock: it decides only which tier a window
 *  falls in and the 400-day floor. The returned handle has no add, mark, rollup or prune: a write through it is impossible. */
export function openMetricsReadOnly(file: string, opts: { now?: () => number } = {}): { query(q: MetricsQuery): MetricsResult; seriesNames(prefix?: string): string[]; close(): void } {
	const now = opts.now ?? Date.now;
	if (!existsSync(file)) throw new Error("metrics store missing");
	const d = new DatabaseSync(file, { readOnly: true });
	let open = true;
	const ids = new Map<string, number>();
	const idOf: IdLookup = (dd, name) => {
		let id = ids.get(name);
		if (id !== undefined) return id;
		const r = dd.prepare("SELECT id FROM series WHERE name = ?").get(name) as { id: number } | undefined;
		if (r) { id = Number(r.id); ids.set(name, id); }
		return id;
	};
	return {
		query(q) {
			if (!open) return { series: [], markers: [], error: UNAVAILABLE };
			try { return runQuery(d, now(), q, idOf); } catch { return { series: [], markers: [], error: UNAVAILABLE }; }
		},
		seriesNames(prefix = "") { return open ? listSeries(d, prefix) : []; },
		close() { if (open) { open = false; try { d.close(); } catch { /* ignore */ } } },
	};
}

export function openMetrics(file: string, opts: { now?: () => number; log?: (m: string) => void } = {}): Metrics {
	const now = opts.now ?? Date.now;
	const log = opts.log ?? (() => {});
	let db: DatabaseSync | null = null;
	let healthy = true;
	let lastOpenTry = -Infinity;
	const lastLog = new Map<string, number>();
	const ids = new Map<string, number>(); // series name -> id cache

	/** Record a failure: ok() goes false, and one log line per method per hour. */
	const fail = (method: string, e: unknown) => {
		healthy = false;
		const t = now();
		const prev = lastLog.get(method);
		if (prev !== undefined && t - prev < LOG_EVERY_MS) return;
		lastLog.set(method, t);
		try { log(`metrics: ${method} failed: ${String((e as Error)?.message ?? e).replace(/[\r\n\t]+/g, " ").slice(0, 200)}`); } catch { /* the logger must not break us */ }
	};

	const tryOpen = () => {
		lastOpenTry = now();
		try {
			const d = new DatabaseSync(file);
			try {
				d.exec("PRAGMA journal_mode = WAL");
				// Final-review I3: at most 100 ms of waiting on a lock held by another process (a sqlite3 shell, a backup tool):
				// the broker is the only writer, and a longer wait would block the event loop the hardware monitor runs on.
				d.exec("PRAGMA busy_timeout = 100");
				d.exec(`CREATE TABLE IF NOT EXISTS series(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
					CREATE TABLE IF NOT EXISTS samples(sid INTEGER NOT NULL, at INTEGER NOT NULL, value REAL NOT NULL, PRIMARY KEY(sid, at)) WITHOUT ROWID;
					CREATE INDEX IF NOT EXISTS samples_at ON samples(at);
					CREATE TABLE IF NOT EXISTS rollups(sid INTEGER NOT NULL, bucket INTEGER NOT NULL, min REAL, max REAL, avg REAL, n INTEGER, PRIMARY KEY(sid, bucket)) WITHOUT ROWID;
					CREATE TABLE IF NOT EXISTS rollups1h(sid INTEGER NOT NULL, hour INTEGER NOT NULL, avg REAL NOT NULL, PRIMARY KEY(sid, hour)) WITHOUT ROWID;
					CREATE TABLE IF NOT EXISTS markers(at INTEGER NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL);
					CREATE INDEX IF NOT EXISTS markers_at ON markers(at);
					CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID;`);
			} catch (e) { try { d.close(); } catch { /* already unusable */ } throw e; }
			db = d;
			ids.clear();
		} catch (e) { db = null; fail("open", e); }
	};
	tryOpen();

	/** The open handle, or null; a store that failed to open is retried at most once an hour. */
	const handle = (): DatabaseSync | null => {
		if (!db && now() - lastOpenTry >= LOG_EVERY_MS) tryOpen();
		return db;
	};
	/** A method succeeded on a live handle: the store is healthy again. */
	const good = () => { if (db) healthy = true; };

	const idOf = (d: DatabaseSync, name: string, create: boolean): number | undefined => {
		let id = ids.get(name);
		if (id !== undefined) return id;
		if (create) d.prepare("INSERT OR IGNORE INTO series(name) VALUES (?)").run(name);
		const r = d.prepare("SELECT id FROM series WHERE name = ?").get(name) as { id: number } | undefined;
		if (r) { id = Number(r.id); ids.set(name, id); }
		return id;
	};

	return {
		add(samples) {
			try {
				const d = handle();
				if (!d) return;
				const ins = d.prepare("INSERT OR REPLACE INTO samples(sid, at, value) VALUES (?, ?, ?)");
				d.exec("BEGIN");
				try {
					// A null, NaN or infinite reading is never stored: it would look like a real zero.
					for (const s of samples) {
						if (typeof s.series !== "string" || !Number.isFinite(s.at) || !Number.isFinite(s.value)) continue;
						const id = idOf(d, s.series, true);
						if (id !== undefined) ins.run(id, Math.trunc(s.at), s.value);
					}
					d.exec("COMMIT");
				} catch (e) { try { d.exec("ROLLBACK"); } catch { /* ignore */ } ids.clear(); /* rolled-back ids may be reissued to another name */ throw e; }
				good();
			} catch (e) { fail("add", e); }
		},
		mark(m) {
			try {
				const d = handle();
				if (!d) return;
				d.prepare("INSERT INTO markers(at, kind, label) VALUES (?, ?, ?)").run(Math.trunc(m.at), String(m.kind), String(m.label).slice(0, 200));
				good();
			} catch (e) { fail("mark", e); }
		},
		rollup() {
			try {
				const d = handle();
				if (!d) return;
				// Only complete buckets (below the open one), from one bucket before the watermark: the watermark is the
				// first bucket not yet rolled. The `at` index keeps this from scanning old raw rows.
				const open = Math.floor(now() / BUCKET_MS);
				const row = d.prepare("SELECT v FROM meta WHERE k = 'rolled'").get() as { v: number } | undefined;
				const start = Math.max(0, (row ? Number(row.v) : 0) - 1);
				if (open > start) {
					d.prepare(`INSERT OR REPLACE INTO rollups(sid, bucket, min, max, avg, n)
						SELECT sid, at / ${BUCKET_MS}, MIN(value), MAX(value), AVG(value), COUNT(*)
						FROM samples WHERE at >= ? AND at < ? GROUP BY sid, at / ${BUCKET_MS}`).run(start * BUCKET_MS, open * BUCKET_MS);
					// The hourly tier: recomputed from the rollups of every hour the run touched (a weighted average, so it equals the raw mean).
					const per = HOUR_MS / BUCKET_MS;
					d.prepare(`INSERT OR REPLACE INTO rollups1h(sid, hour, avg)
						SELECT sid, bucket / ${per}, SUM(avg * n) / SUM(n) FROM rollups WHERE sid IN (SELECT id FROM series) AND bucket >= ? AND bucket < ? GROUP BY sid, bucket / ${per}`)
						.run(Math.floor(start / per) * per, open);
				}
				d.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('rolled', ?)").run(Math.max(open, row ? Number(row.v) : 0));
				good();
			} catch (e) { fail("rollup", e); }
		},
		prune() {
			try {
				const d = handle();
				if (!d) return;
				// Raw cut on a bucket boundary so no rollup is ever recomputed from half a bucket.
				const rawCut = Math.floor((now() - RAW_KEEP_MS) / BUCKET_MS) * BUCKET_MS;
				d.prepare("DELETE FROM samples WHERE at < ?").run(rawCut);
				// Final-review M1: `sid IN (SELECT id FROM series)` lets SQLite walk the (sid, bucket) primary key per series
				// instead of scanning the whole table (about 100 ms each at year-one size without it). Every row's sid is in series.
				d.prepare("DELETE FROM rollups WHERE sid IN (SELECT id FROM series) AND bucket < ?").run(Math.floor((now() - ROLLUP_KEEP_MS) / BUCKET_MS));
				// Per-VM series (vm.*) keep the 5-minute tier for 90 days only; their hourly tier lives the full 400 days.
				d.prepare(`DELETE FROM rollups WHERE bucket < ? AND sid IN (SELECT id FROM series WHERE name LIKE '${VM_PREFIX}%')`).run(Math.floor((now() - VM_FINE_KEEP_MS) / BUCKET_MS));
				d.prepare("DELETE FROM rollups1h WHERE sid IN (SELECT id FROM series) AND hour < ?").run(Math.floor((now() - ROLLUP_KEEP_MS) / HOUR_MS));
				d.prepare("DELETE FROM markers WHERE at < ?").run(now() - ROLLUP_KEEP_MS);
				// Series with no rows left (a destroyed VM) are forgotten; the cache is dropped with them.
				d.exec("DELETE FROM series WHERE NOT EXISTS (SELECT 1 FROM samples WHERE sid = series.id) AND NOT EXISTS (SELECT 1 FROM rollups WHERE sid = series.id) AND NOT EXISTS (SELECT 1 FROM rollups1h WHERE sid = series.id)");
				ids.clear();
				good();
			} catch (e) { fail("prune", e); }
		},
		query(q) {
			try {
				const d = handle();
				if (!d) return { series: [], markers: [], error: UNAVAILABLE };
				const r = runQuery(d, now(), q, (dd, name) => idOf(dd, name, false));
				good();
				return r;
			} catch (e) { fail("query", e); return { series: [], markers: [], error: UNAVAILABLE }; }
		},
		seriesNames(prefix = "") {
			try {
				const d = handle();
				if (!d) return [];
				const names = listSeries(d, prefix);
				good();
				return names;
			} catch (e) { fail("seriesNames", e); return []; }
		},
		ok() { return healthy; },
		close() { try { db?.close(); } catch { /* ignore */ } db = null; lastOpenTry = Infinity; },
	};
}
