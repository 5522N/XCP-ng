// asof.ts: as-of readers for the eval's replay (RSI R0, spec section 2). They answer read-tool calls that neither the tape
// nor the world snapshot can, from what history really holds at the case's time, on the Mac, READ-ONLY:
//   - log_recent    from LOG.md: the N newest entries dated STRICTLY BEFORE the case time, in the broker's own `log` shape
//                   (broker/logmd.ts recentEntries, the parser the broker uses: shared, not copied);
//   - metrics_query from metrics.db opened read-only, through the broker's own route code (metrics-wire.ts metricsView over
//                   metrics.ts openMetricsReadOnly: the same name checks, prefix expansion, tier choice, caps and markers);
//                   the tool's look-back window is moved to END at the case time; labelled "asof-rollup" when the case time is
//                   more than 48 h before the store's newest raw sample (the raw tier is gone, answers come from rollups);
//   - memory_search from a verified copy of the memory entries (memory-asof.ts currentAsOf: only lines written at or before
//                   the case time) with the broker's own filter (memory.ts searchEntries) and its served shape.
// Each reader answers null when it cannot answer (no file, unreadable): the replay then gives NO_RECORDING, never a guess.
//
// LOG.md times are LOCAL wall-clock times in Europe/London ("## YYYY-MM-DD" headings, "**HH:MM" entry starts), whatever the
// zone this process runs in; case times are UTC. Two choices err on the side of NOT showing an entry the agent could not
// have seen at the time:
//   - in the hour the clocks go back an HH:MM happens twice; it is read as the LATER instant (GMT);
//   - an entry with no HH:MM is placed at the END of its day (the next local midnight).
// The broker's own window reader (history-window.ts) reads both the other way (first instant, start of day); that suits a
// digest, not a leak-proof replay.
//
// Imports: only modules that start nothing (broker/logmd.ts, metrics.ts, metrics-wire.ts, memory.ts are import-safe; never
// broker.ts). The metrics store is opened lazily on the first metrics call and closed by close().
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { recentEntries } from "../../broker/logmd.ts";
import { openMetricsReadOnly, RAW_KEEP_MS } from "../../broker/metrics.ts";
import { metricsView, MetricsQueryError } from "../../broker/metrics-wire.ts";
import { searchEntries, type MemoryEntry } from "../../broker/memory.ts";
import { currentAsOf } from "./memory-asof.ts";

/** The zone LOG.md is written in (the Mac's own; the scripts stamp with `date`). */
export const LOG_TZ = "Europe/London";
/** The file label the broker's `log` verb answers with (broker.ts logEntries when BROKER_LOG_FILE is not set). */
export const LOG_FILE_LABEL = "projects/xcpng-migration/LOG.md";

/** One line for stderr, control characters replaced. */
const say = (m: string) => process.stderr.write(m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ") + "\n");

// ---- local time in a named zone ----------------------------------------------------------------------------------------

const fmtCache = new Map<string, Intl.DateTimeFormat>();
/** The zone's offset from UTC at instant `t`, in ms (positive east of Greenwich). */
function offsetAt(t: number, tz: string): number {
	let f = fmtCache.get(tz);
	if (!f) { f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }); fmtCache.set(tz, f); }
	const p: Record<string, number> = {};
	for (const x of f.formatToParts(t)) if (x.type !== "literal") p[x.type] = Number(x.value);
	return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

/**
 * The UTC instant of a local wall-clock time in `tz`. When the time happens twice (the clocks went back) the LATER instant;
 * when it never happens (the clocks went forward) the instant just after the gap. Exported for tests.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz = LOG_TZ): number {
	const guess = Date.UTC(y, mo - 1, d, h, mi);
	const offsets = new Set([offsetAt(guess - 14 * 3600_000, tz), offsetAt(guess, tz), offsetAt(guess + 14 * 3600_000, tz)]);
	const fits = [...offsets].map((o) => guess - o).filter((t) => offsetAt(t, tz) === guess - t);
	if (fits.length) return Math.max(...fits);
	// In a gap: no offset fits; the larger candidate lands after the gap.
	return Math.max(...[...offsets].map((o) => guess - o));
}

/** An entry's UTC time (see the header for the two safe-side choices); NaN with no dated heading. Exported for tests. */
export function logEntryTime(e: { day: string | null; text: string }, tz = LOG_TZ): number {
	const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(e.day ?? "");
	if (!d) return NaN;
	const t = /^\*\*(\d{1,2}):(\d{2})/.exec(e.text);
	if (t) return zonedTime(Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]), tz);
	// No HH:MM: the end of its day, the next local midnight (Date.UTC rolls the day over the month end).
	const next = new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]) + 1));
	return zonedTime(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
}

// ---- the readers -------------------------------------------------------------------------------------------------------

export type AsOfSource = "asof" | "asof-rollup";
export type AsOfReaders = {
	/** The case time the readers answer at (ISO). */
	at: string;
	/** The broker's `log?entries=n` body as of the case time, or null (no readable LOG.md). */
	log(n: number): unknown | null;
	/** The broker's `metrics?<q>` body as of the case time with its label, or null (no readable store). A bad series name
	 *  throws the broker's 400 text, as brokerGet would. */
	metrics(q: URLSearchParams): Promise<{ body: unknown; source: AsOfSource } | null>;
	/** The broker's `memory?<q>` body as of the case time, or null (no memory copy given). */
	memorySearch(q: URLSearchParams): unknown | null;
	/** Close the metrics store if it was opened. */
	close(): void;
};

/** The newest raw sample's time in a metrics store (null when it has none). A separate read-only handle, closed at once. */
function newestRawSample(file: string): number | null {
	const d = new DatabaseSync(file, { readOnly: true });
	try {
		const r = d.prepare("SELECT MAX(at) AS t FROM samples").get() as { t: number | null } | undefined;
		const t = r?.t === null || r?.t === undefined ? NaN : Number(r.t);
		return Number.isFinite(t) ? t : null;
	} finally { d.close(); }
}

/**
 * The as-of readers for one case.
 * @param opts.logFile     LOG.md (null or a missing file: log answers null)
 * @param opts.metricsFile metrics.db, opened read-only (null or missing: metrics answers null)
 * @param opts.memory      the verified entries copy (memory-asof.ts loadMemoryCopy), or null (memorySearch answers null)
 * @param opts.at          the case time (ISO, UTC); never "now": a case with no time gets no readers (replay.ts caseAt)
 * @param opts.vmNames     uuid -> VM name for the metrics labels (the world snapshot's VM list); default none (uuids)
 * Throws only for an `at` that does not parse.
 */
export function asOfReaders(opts: { logFile: string | null; metricsFile: string | null; memory: readonly MemoryEntry[] | null; at: string; vmNames?: Map<string, string> }): AsOfReaders {
	const atMs = Date.parse(opts.at);
	if (!Number.isFinite(atMs)) throw new Error("as-of readers need a case time");
	let logText: string | null | undefined;
	let store: ReturnType<typeof openMetricsReadOnly> | null | undefined;
	let newest: number | null = null;
	const openStore = () => {
		if (store !== undefined) return store;
		store = null;
		if (!opts.metricsFile || !fs.existsSync(opts.metricsFile)) return store;
		try {
			newest = newestRawSample(opts.metricsFile);
			// The store's clock is its newest raw sample (≈ the broker's "now" when the copy or live file was last written), so the
			// raw tier is chosen exactly where raw samples still exist; a store with no samples uses this Mac's clock.
			const clock = newest ?? Date.now();
			store = openMetricsReadOnly(opts.metricsFile, { now: () => clock });
		} catch (e: any) {
			say(`eval: metrics store unreadable for as-of answers (${String(e?.message ?? e).slice(0, 120)})`);
			store = null;
		}
		return store;
	};
	return {
		at: new Date(atMs).toISOString(),
		log(n: number) {
			if (logText === undefined) {
				logText = null;
				if (opts.logFile) try { logText = fs.readFileSync(opts.logFile, "utf8"); } catch { logText = null; }
			}
			if (logText === null) return null;
			const k = Math.max(1, Math.min(50, Math.trunc(n)));
			const before = recentEntries(logText, Number.MAX_SAFE_INTEGER).filter((e) => logEntryTime(e) < atMs);
			return { file: LOG_FILE_LABEL, entries: before.slice(-k) };
		},
		async metrics(q: URLSearchParams) {
			const s = openStore();
			if (!s) return null;
			// The tool asks for [now - h, now]; keep the span, end it at the case time. A query without a window keeps the
			// broker's own default span, ending at the case time (metricsView's `now`).
			const p = new URLSearchParams(q);
			const f = Date.parse(p.get("from") ?? ""), t = Date.parse(p.get("to") ?? "");
			if (Number.isFinite(f) && Number.isFinite(t)) {
				p.set("to", new Date(atMs).toISOString());
				p.set("from", new Date(atMs - Math.max(0, t - f)).toISOString());
			} else { p.delete("from"); p.delete("to"); }
			const adapter = { ok: () => true, query: s.query, seriesNames: s.seriesNames } as any;
			let body: unknown;
			try {
				body = await metricsView(p, { metrics: adapter, off: false, vmNames: async () => opts.vmNames ?? new Map(), now: () => atMs });
			} catch (e) {
				// The route answers HTTP 400 with this text; brokerGet throws it with the "broker: " prefix.
				if (e instanceof MetricsQueryError) throw Object.assign(new Error(`broker: ${e.message}`), { status: 400 });
				throw e;
			}
			const source: AsOfSource = newest !== null && atMs < newest - RAW_KEEP_MS ? "asof-rollup" : "asof";
			// Through JSON, as brokerGet receives it (undefined fields dropped).
			return { body: JSON.parse(JSON.stringify(body)), source };
		},
		memorySearch(q: URLSearchParams) {
			if (!opts.memory) return null;
			const current = currentAsOf(opts.memory, new Date(atMs).toISOString());
			const list = searchEntries(current, { text: q.get("search") ?? undefined, duty: q.get("duty") ?? undefined, fingerprint: q.get("fingerprint") ?? undefined });
			// As GET /v1/memory serves an entry (broker.ts entryView: without prev, hash and the passkey assertion). The open
			// drafts' count is not known as of the case time: null, which the reader takes as "unknown".
			return { current: list.map(({ prev: _p, hash: _h, assertion: _a, ...rest }) => rest), drafts_open: null };
		},
		close() { if (store) { store.close(); } store = null; },
	};
}
