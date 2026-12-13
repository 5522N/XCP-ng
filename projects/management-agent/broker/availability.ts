// availability.ts: the VM outage history and availability figures (roadmap 2.5, with the Arc reads 2.6 needs). The broker
// calls observe() with the VM list every 60 s; this store keeps a "last seen" record per VM uuid and turns changes in power
// state and XAPI start time into outages, each with a cause from the cause log (causes.ts). Design:
// docs/superpowers/specs/2026-12-12-vm-history-availability-design.md ("Detection", "Availability figures", "Backfill").
//
// Design limits worth knowing:
//  - SAME FILE as the metrics store (metrics.db), own tables (prefix av_), its own schema key `availability_schema` in the
//    shared `meta` table (created here too with metrics.ts's exact definition, so either store may open the file first).
//    Two DatabaseSync handles on one WAL file in one process: every write here runs inside one transaction that never
//    outlives the call, so the metrics handle never meets a held lock.
//  - FAIL-OPEN as metrics.ts: every public method catches its own errors, logs at most once an hour per method, sets ok()
//    to false and answers empty; a store that failed to open is retried at most once an hour.
//  - Detection (observe): Running -> not Running opens an outage at the LAST TICK SEEN RUNNING (startExact false, so
//    starts are good to about a minute); not Running -> Running closes it at the VM's XAPI start time; Running with a
//    changed start time is one closed outage [last tick seen running, new start time]. An unreadable list (null) records
//    nothing: the next readable list decides by the same rules, because "last tick seen running" only moves on readable
//    ticks. Starts are clamped so start <= end, ends to [start, tick]; an outage of 0 ms is not stored. A close whose start
//    time is null, unchanged (a resume after a pause) or not after the outage's start ends at the tick's time instead (the
//    VM was seen down after the outage opened). A null start time is never a change and never overwrites the stored one.
//  - Choices (task report, fix round 1): a close with no usable start time ends at the tick's time (endExact false); a
//    proven reboot whose new start time is not after the last running tick (host clock behind) is [last running, tick],
//    endExact false; a VM first seen halted opens no outage (figures say "halted since first seen"). A VM missing from a
//    readable list is "removed" only at the third consecutive readable list without it (its open outage then closes,
//    endKind "removed"); a VM that comes back follows the normal rules against its last-seen row. A readable list with no
//    tracked VM while VMs are known counts as unreadable.
//  - Containment: each VM's work runs in its own savepoint inside the tick's transaction, and a cause lookup never throws
//    (an "unknown" unexplained cause instead), so one bad row or VM cannot freeze detection for the others.
//  - Not watched: heartbeat() keeps stretches of heartbeats (consecutive beats <= 3 min apart extend a stretch). The time
//    between two stretches (a gap > 3 min) is "not watched", and so is the time since the last beat when that is already
//    > 3 min at the reference time. Before the live heartbeat began, the backfill writes the stretches the broker ran (judged
//    from its start markers in the metrics store, fix wave I2) as stretches too, so broker downtime then is not watched
//    either. Time before the very first stretch is NOT counted.
//  - Figures: the window is clipped to when the VM is first known (first seen running, its earliest outage, or its first
//    sample in the metrics store as the backfill recorded it in av_first); outage
//    minutes inside not-watched gaps count as not watched, not as down, so up + down + notWatched + beforeFirstSeen = window.
//  - Cause attribution reads causeLog(start, end) plus, when needed, the last row before it with a known host start time,
//    so a failed host read at the outage's start cannot hide a host restart (attribute() compares non-null values only).
//  - Sandboxes (tag "sandbox"), restore-test copies (tag "restore-test", roadmap 2.7 R4: a restored backup booted with no
//    network only to prove it boots, then destroyed; its appearance and removal are not a guest's outage) and entries
//    whose uuid is not a uuid are ignored. Times are epoch ms everywhere.
//  - Retention: rows older than 400 days are pruned from observe() at most once an hour (the cause snapshot in force at
//    the cut is kept).
import { DatabaseSync } from "node:sqlite";
import { attribute, HOST_VERBS, sameSnapshot, type Cause, type CauseChange, type CauseClass, type Snapshot } from "./causes.ts";
import { isRestoreCopy, isSandbox } from "./vmtags.ts";

export type VmObs = { uuid: string; power: string; startTime: number | null; tags: string[] }; // startTime epoch ms
export type Outage = {
	id: number; uuid: string; start: number; end: number | null; startExact: boolean; endExact: boolean;
	endKind: "started" | "removed" | null; notWatchedMs: number; cause: Cause; source: "live" | "backfill";
	mark: { cls: CauseClass; why: string; at: number } | null;
};
export type Figures = {
	uuid: string; days: 7 | 30; upPct: number | null; downMs: { planned: number; unplanned: number; unexplained: number };
	notWatchedMs: number; haltedSince: { at: number; cls: CauseClass } | null;
};
export type Availability = {
	observe(list: VmObs[] | null, at: number): { opened: number; closed: number };
	heartbeat(at: number): void; lastAlive(): number | null;
	logCauses(at: number, snap: Snapshot): void; causeLog(from: number, to: number): CauseChange[];
	outages(q: { from: number; to: number; uuid?: string }): Outage[];
	figures(uuid: string, days: 7 | 30, at: number): Figures;
	recordArc(uuid: string, at: number, status: string): void;
	arcReads(from: number, to: number): { uuid: string; at: number; status: string }[];
	mark(id: number, cls: CauseClass, why: string, at: number): boolean;
	/** The backfill, once per BACKFILL_VERSION. `alive`: the stretches the broker ran before the live heartbeat began (final
	 *  review I2), written as heartbeat stretches so figures() counts the time between them as not watched. `first`: each VM's
	 *  first sample in the metrics store, kept in av_first so figures() starts its window there. */
	backfill(rows: { uuid: string; gaps: { from: number; to: number; notWatchedMs?: number }[] }[], markers: { at: number; kind: string; label: string }[], alive?: { from: number; to: number }[], first?: { uuid: string; at: number }[]): number;
	/** True once the backfill of the CURRENT BACKFILL_VERSION has run on this store. */
	backfillDone(): boolean;
	/** Byte offset already read in the owner's re-class request file (availability-ctl.sh mark; ruling R2), kept in `meta`
	 *  under availability_marks_offset; 0 when none is stored or the store is unavailable. */
	marksOffset(): number; setMarksOffset(n: number): void;
	ok(): boolean; close(): void;
};

const D = 86400e3;
export const KEEP_MS = 400 * D;
/** Heartbeats further apart than this leave a "not watched" gap between them. */
export const ALIVE_GAP_MS = 3 * 60e3;
/** Backfill takes boot markers up to this long after a gap ends. */
export const MARKER_SLACK_MS = 5 * 60e3;
/** A host-wide plan's marker is written when the plan FINISHES: a host cycle runs its health, address and Arc checks after
 *  the guests are back, so its marker lands minutes after the VMs' gaps end (this host's reboot on 2026-12-12: 5-6 min after
 *  the last VM was back). Host-wide plan markers count up to this long after a gap ends (fix wave: changes ruling T2's
 *  "gap end + 5 min" for host-wide plans only; markers name no VM, so only host-wide verbs are used at all, final review M1). */
export const HOST_PLAN_SLACK_MS = 30 * 60e3;
/** The backfill's version, kept in `meta` as availability_backfill_version. A store holding a lower one (or none) runs the
 *  backfill again once; raise it when a fix to the backfill must rerun deliberately (fix wave I1: version 2 replaces the
 *  never-deployed one-shot flag availability_backfill_done, which is no longer read). */
export const BACKFILL_VERSION = 2;
/** Plan statuses that mean the plan's job ran (denied and expired plans never touched a VM). */
const RAN_STATUSES = new Set(["done", "failed", "interrupted"]);
/**
 * The cause of a backfilled gap [from, to] from the metrics store's markers (sorted by time). Plan markers read
 * "<verb> <status>" and name no VM (plans.ts), so only a HOST-WIDE verb (causes.ts HOST_VERBS) whose job ran can explain a
 * gap (final review M1): planned, when one finished between the gap's start and HOST_PLAN_SLACK_MS after its end. Else a host
 * boot marker between its start and MARKER_SLACK_MS after its end: unplanned, the host restarted. Else unexplained (a plan
 * on one VM may have finished then, but the marker cannot say which VM). Every backfilled row is "probably" anyway.
 */
export function backfillCause(markers: { at: number; kind: string; label: string }[], from: number, to: number): Cause {
	const p = markers.find((m) => {
		if (m.kind !== "plan" || m.at < from || m.at > to + HOST_PLAN_SLACK_MS) return false;
		const [verb, status] = String(m.label).trim().split(/\s+/);
		return HOST_VERBS.has(verb) && RAN_STATUSES.has(status);
	});
	if (p) return { cls: "planned", kind: "plan", ref: "", text: clean(`${p.label} (host-wide plan; backfill, probably)`) };
	const b = markers.find((m) => m.kind === "boot" && m.at >= from && m.at <= to + MARKER_SLACK_MS);
	if (b) return { cls: "unplanned", kind: "host-restart", ref: String(Math.trunc(b.at)), text: "the host restarted (backfill, probably)" };
	const others = markers.filter((m) => m.kind === "plan" && m.at >= from && m.at <= to + MARKER_SLACK_MS).length;
	return { cls: "unexplained", kind: "none", ref: "", text: others > 0 ? `no host-wide plan or host boot recorded in the gap (${others} other plan(s) finished then; markers name no VM)` : "no host-wide plan or host boot recorded in the gap" };
}
const PRUNE_EVERY_MS = 3600e3;
/** A VM is "removed" after this many consecutive readable lists without it (one partial XO answer proves nothing). */
export const REMOVED_AFTER = 3;
/** Ruling 1 (fix round 1): a live outage closed less than this long ago is attributed again on each tick. */
export const REATTRIBUTE_MS = 10 * 60e3;
const LOG_EVERY_MS = 3600e3;
const SCHEMA = 1;
const MAX_OUTAGES = 5000; // one answer; ~10 VMs over 400 days stay far below
const MAX_ARC = 20000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLASSES: readonly CauseClass[] = ["planned", "unplanned", "unexplained"];
/** Arc agent status words kept (spec "Arc gap ledger"); anything else is stored as "unknown". */
const ARC_WORDS = new Set(["Connected", "Disconnected", "Expired", "absent"]);

/** One line, at most `n` characters, control and line-separator characters replaced (plan labels, marks: free text). */
function clean(s: unknown, n = 120): string {
	return String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, n);
}
const lc = (u: unknown) => String(u ?? "").toLowerCase();
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const UNKNOWN_CAUSE: Cause = { cls: "unexplained", kind: "none", ref: "", text: "cause not recorded" };
/** causeOf()'s fallback when the cause log cannot be read. One frozen object, so a caller can tell it apart by identity
 *  (final review M5: re-attribution must never store it over a good cause). */
const CAUSE_UNREADABLE: Cause = Object.freeze({ cls: "unexplained", kind: "none", ref: "", text: "cause unknown (cause log unreadable)" }) as Cause;

type SeenRow = { uuid: string; power: string; start: number | null; last_running: number | null; first_seen: number; first_run: number | null; gone: number; absent: number };
type OutRow = { id: number; uuid: string; start_at: number; end_at: number | null; start_exact: number; end_exact: number; end_kind: string | null; not_watched: number; cause: string; source: string; mark_cls: string | null; mark_why: string | null; mark_at: number | null };

export function openAvailability(file: string, opts: { now?: () => number; log?: (m: string) => void } = {}): Availability {
	const now = opts.now ?? Date.now;
	const log = opts.log ?? (() => {});
	let db: DatabaseSync | null = null;
	let healthy = true;
	let lastOpenTry = -Infinity;
	let lastPrune = -Infinity;
	const lastLog = new Map<string, number>();
	// Small caches, dropped on any failure (a rolled-back write must not leave them ahead of the file).
	let lastSnap: Snapshot | null | undefined; // undefined = not loaded
	let alive: { s: number; e: number } | null | undefined; // the newest heartbeat stretch

	const fail = (method: string, e: unknown) => {
		healthy = false;
		lastSnap = undefined; alive = undefined;
		const t = now();
		const prev = lastLog.get(method);
		if (prev !== undefined && t - prev < LOG_EVERY_MS) return;
		lastLog.set(method, t);
		try { log(`availability: ${method} failed: ${String((e as Error)?.message ?? e).replace(/[\r\n\t]+/g, " ").slice(0, 200)}`); } catch { /* the logger must not break us */ }
	};

	/** Log at most once an hour per key, without touching ok(): for faults contained inside one VM or one cause lookup. */
	const note = (key: string, e: unknown) => {
		const t = now();
		const prev = lastLog.get(key);
		if (prev !== undefined && t - prev < LOG_EVERY_MS) return;
		lastLog.set(key, t);
		try { log(`availability: ${key} failed: ${String((e as Error)?.message ?? e).replace(/[\r\n\t]+/g, " ").slice(0, 200)}`); } catch { /* ignore */ }
	};
	/** One informational line (not a failure), at most once per key per LOG_EVERY_MS, like note(). */
	const say = (key: string, text: string) => {
		const t = now();
		const prev = lastLog.get(key);
		if (prev !== undefined && t - prev < LOG_EVERY_MS) return;
		lastLog.set(key, t);
		try { log(`availability: ${text.replace(/[\r\n\t]+/g, " ").slice(0, 300)}`); } catch { /* ignore */ }
	};

	const tryOpen = () => {
		lastOpenTry = now();
		try {
			const d = new DatabaseSync(file);
			try {
				d.exec("PRAGMA journal_mode = WAL");
				// As metrics.ts: wait at most 100 ms on a lock another process holds; the broker's event loop must not stall.
				d.exec("PRAGMA busy_timeout = 100");
				// The shared meta table, with metrics.ts's exact definition (whichever store opens the file first creates it).
				d.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID");
				const v = d.prepare("SELECT v FROM meta WHERE k = 'availability_schema'").get() as { v: number } | undefined;
				if (v && Number(v.v) > SCHEMA) throw new Error(`schema ${Number(v.v)} is newer than this broker (${SCHEMA})`);
				// Migration 1 (the only one): every table, in one transaction with the version key.
				d.exec("BEGIN");
				try {
					d.exec(`CREATE TABLE IF NOT EXISTS av_seen(uuid TEXT PRIMARY KEY, power TEXT NOT NULL, start INTEGER, last_running INTEGER,
							first_seen INTEGER NOT NULL, first_run INTEGER, gone INTEGER NOT NULL DEFAULT 0, absent INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
						CREATE TABLE IF NOT EXISTS av_outages(id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER,
							start_exact INTEGER NOT NULL, end_exact INTEGER NOT NULL DEFAULT 0, end_kind TEXT, not_watched INTEGER NOT NULL DEFAULT 0, cause TEXT NOT NULL, source TEXT NOT NULL,
							mark_cls TEXT, mark_why TEXT, mark_at INTEGER);
						CREATE INDEX IF NOT EXISTS av_outages_uuid ON av_outages(uuid, start_at);
						CREATE INDEX IF NOT EXISTS av_outages_start ON av_outages(start_at);
						CREATE INDEX IF NOT EXISTS av_outages_open ON av_outages(uuid) WHERE end_at IS NULL;
						CREATE TABLE IF NOT EXISTS av_causes(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, host_start INTEGER, snap TEXT NOT NULL);
						CREATE INDEX IF NOT EXISTS av_causes_at ON av_causes(at, id);
						CREATE TABLE IF NOT EXISTS av_arc(uuid TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL);
						CREATE INDEX IF NOT EXISTS av_arc_at ON av_arc(at);
						CREATE TABLE IF NOT EXISTS av_alive(s INTEGER PRIMARY KEY, e INTEGER NOT NULL);
						CREATE TABLE IF NOT EXISTS av_first(uuid TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;`);
					// Fix round 1 (ruling 1): closed_at, the tick that closed a live outage, for the 10-minute re-attribution. Added in
					// place (same schema version: the column is optional and nothing older reads it).
					const cols = d.prepare("PRAGMA table_info(av_outages)").all() as { name: string }[];
					if (!cols.some((c) => c.name === "closed_at")) d.exec("ALTER TABLE av_outages ADD COLUMN closed_at INTEGER");
					if (!v) d.prepare("INSERT INTO meta(k, v) VALUES ('availability_schema', ?)").run(SCHEMA);
					d.exec("COMMIT");
				} catch (e) { try { d.exec("ROLLBACK"); } catch { /* ignore */ } throw e; }
			} catch (e) { try { d.close(); } catch { /* already unusable */ } throw e; }
			db = d;
			lastSnap = undefined; alive = undefined;
		} catch (e) { db = null; fail("open", e); }
	};
	tryOpen();

	const handle = (): DatabaseSync | null => {
		if (!db && now() - lastOpenTry >= LOG_EVERY_MS) tryOpen();
		return db;
	};
	const good = () => { if (db) healthy = true; };
	/** Run `fn` in one transaction; roll back (and rethrow) on any error so no transaction outlives the call. */
	const tx = <T>(d: DatabaseSync, fn: () => T): T => {
		d.exec("BEGIN");
		try { const r = fn(); d.exec("COMMIT"); return r; } catch (e) { try { d.exec("ROLLBACK"); } catch { /* ignore */ } throw e; }
	};

	// ---- cause log ----
	const rowsToChanges = (rows: { at: number; snap: string }[]): CauseChange[] => rows.map((r) => ({ at: Number(r.at), snap: JSON.parse(r.snap) as Snapshot }));
	const causeLogOn = (d: DatabaseSync, from: number, to: number): CauseChange[] => {
		const head = d.prepare("SELECT at, snap FROM av_causes WHERE at <= ? ORDER BY at DESC, id DESC LIMIT 1").all(from) as { at: number; snap: string }[];
		const rest = d.prepare("SELECT at, snap FROM av_causes WHERE at > ? AND at <= ? ORDER BY at, id").all(from, to) as { at: number; snap: string }[];
		return rowsToChanges([...head, ...rest]);
	};
	/** The log attribute() gets: causeLog plus, when the snapshot in force has no host start time, the last earlier row
	 *  that has one. It sits before the in-force row, so snapshotAt() still picks the in-force one; it only gives the
	 *  host-restart rule its "previous known start time". */
	const attributionLog = (d: DatabaseSync, from: number, to: number): CauseChange[] => {
		const l = causeLogOn(d, from, to);
		if (l.length > 0 && l[0].at <= from && l[0].snap.hostStart === null) {
			const r = d.prepare("SELECT at, snap FROM av_causes WHERE at < ? AND host_start IS NOT NULL ORDER BY at DESC, id DESC LIMIT 1").all(l[0].at) as { at: number; snap: string }[];
			return [...rowsToChanges(r), ...l];
		}
		return l;
	};
	/** The cause of an outage. Never throws: a damaged cause-log row (bad JSON) or a fault in attribute() gives an
	 *  "unknown" unexplained cause (logged hourly), so one bad row cannot freeze detection for every VM. */
	const causeOf = (d: DatabaseSync, uuid: string, from: number, to: number, hostOnlyAfter?: number, endAt?: number): Cause => {
		try {
			let l = attributionLog(d, from, to);
			// Fix round 2 (ruling): when re-attributing after the close, rows logged after the closing tick may add ONLY a host
			// start-time change (XO's host start time is read every 5 minutes); everything else in them is replaced by the
			// snapshot in force at the close, so a plan, lock, patch run, guard or A1/A2 that began after the VM was back never wins.
			// Final review M6: and that later host start time counts only when it is at or before the outage's end (the host must
			// have started before the VM came back); a later value is a new, unrelated host restart and is replaced by the one in
			// force at the close.
			if (hostOnlyAfter !== undefined) {
				let atClose: CauseChange["snap"] | null = null;
				l = l.map((c) => {
					if (c.at <= hostOnlyAfter) { atClose = c.snap; return c; }
					const hs = c.snap.hostStart !== null && (endAt === undefined || c.snap.hostStart <= endAt) ? c.snap.hostStart : (atClose ? atClose.hostStart : null);
					return atClose ? { at: c.at, snap: { ...atClose, hostStart: hs } } : { at: c.at, snap: { plans: [], lock: null, patch: false, contained: [], a1: null, a2: null, hostStart: hs } };
				});
			}
			return attribute(uuid, from, to, l);
		}
		catch (e) { note("cause", e); return CAUSE_UNREADABLE; }
	};

	// ---- heartbeat stretches and not-watched time ----
	const loadAlive = (d: DatabaseSync) => {
		if (alive !== undefined) return alive;
		const r = d.prepare("SELECT s, e FROM av_alive ORDER BY s DESC LIMIT 1").get() as { s: number; e: number } | undefined;
		alive = r ? { s: Number(r.s), e: Number(r.e) } : null;
		return alive;
	};
	/** Not-watched ms inside [from, to], judged at time `ref`: the gaps between heartbeat stretches, plus the time since the
	 *  last beat when `ref` is already more than ALIVE_GAP_MS past it. */
	const notWatched = (d: DatabaseSync, from: number, to: number, ref: number): number => {
		if (to <= from) return 0;
		const before = d.prepare("SELECT s, e FROM av_alive WHERE s < ? ORDER BY s DESC LIMIT 1").all(from) as { s: number; e: number }[];
		const inside = d.prepare("SELECT s, e FROM av_alive WHERE s >= ? AND s <= ? ORDER BY s").all(from, to) as { s: number; e: number }[];
		const st = [...before, ...inside].map((r) => ({ s: Number(r.s), e: Number(r.e) }));
		if (st.length === 0) return 0;
		const over = (a: number, b: number) => Math.max(0, Math.min(b, to) - Math.max(a, from));
		let ms = 0;
		for (let i = 0; i + 1 < st.length; i++) ms += over(st[i].e, st[i + 1].s);
		const last = st[st.length - 1];
		// Only the newest stretch overall can have an open tail; a later stretch (past `to`) would have closed it.
		const newer = d.prepare("SELECT s FROM av_alive WHERE s > ? ORDER BY s LIMIT 1").get(last.s) as { s: number } | undefined;
		if (newer) ms += over(last.e, Number(newer.s));
		else if (ref - last.e > ALIVE_GAP_MS) ms += over(last.e, ref);
		return ms;
	};

	// ---- rows ----
	const toOutage = (r: OutRow, d: DatabaseSync | null): Outage => {
		let cause: Cause = UNKNOWN_CAUSE;
		try { cause = JSON.parse(r.cause) as Cause; } catch { /* keep the placeholder */ }
		const end = num(r.end_at);
		const start = Number(r.start_at);
		// An open outage's not-watched time grows while it is open: computed fresh, never frozen at open.
		const nw = end === null && d ? notWatched(d, start, now(), now()) : Number(r.not_watched);
		return {
			id: Number(r.id), uuid: r.uuid, start, end, startExact: !!Number(r.start_exact), endExact: !!Number(r.end_exact),
			endKind: (r.end_kind === "started" || r.end_kind === "removed") ? r.end_kind : null,
			notWatchedMs: nw, cause, source: r.source === "backfill" ? "backfill" : "live",
			mark: r.mark_cls && (CLASSES as readonly string[]).includes(r.mark_cls) ? { cls: r.mark_cls as CauseClass, why: String(r.mark_why ?? ""), at: Number(r.mark_at) } : null,
		};
	};
	const emptyFigures = (uuid: string, days: 7 | 30): Figures => ({ uuid: lc(uuid), days, upPct: null, downMs: { planned: 0, unplanned: 0, unexplained: 0 }, notWatchedMs: 0, haltedSince: null });

	const prune = (d: DatabaseSync) => {
		const t = now();
		if (t - lastPrune < PRUNE_EVERY_MS) return;
		lastPrune = t;
		const cut = t - KEEP_MS;
		d.prepare("DELETE FROM av_outages WHERE end_at IS NOT NULL AND end_at < ?").run(cut);
		d.prepare("DELETE FROM av_arc WHERE at < ?").run(cut);
		d.prepare("DELETE FROM av_alive WHERE e < ?").run(cut);
		d.prepare("DELETE FROM av_first WHERE at < ?").run(cut); // past retention the window starts at the cut anyway
		d.prepare("DELETE FROM av_seen WHERE gone = 1 AND first_seen < ? AND NOT EXISTS (SELECT 1 FROM av_outages o WHERE o.uuid = av_seen.uuid)").run(cut);
		// Keep the newest row before the cut: it is the snapshot in force at the cut (and logCauses compares against the newest).
		d.prepare("DELETE FROM av_causes WHERE at < ? AND id <> (SELECT id FROM av_causes WHERE at < ? ORDER BY at DESC, id DESC LIMIT 1)").run(cut, cut);
		alive = undefined;
	};

	return {
		observe(list, at) {
			try {
				const d = handle();
				if (!d) return { opened: 0, closed: 0 };
				if (!Array.isArray(list) || !Number.isFinite(at)) return { opened: 0, closed: 0 }; // unreadable list: record nothing
				at = Math.trunc(at);
				const res = tx(d, () => {
					let opened = 0, closed = 0;
					const seen = new Map<string, SeenRow>();
					for (const r of d.prepare("SELECT uuid, power, start, last_running, first_seen, first_run, gone, absent FROM av_seen").all() as unknown as SeenRow[]) seen.set(r.uuid, r);
					const open = new Map<string, { id: number; start: number }>();
					for (const r of d.prepare("SELECT id, uuid, start_at FROM av_outages WHERE end_at IS NULL ORDER BY start_at").all() as { id: number; uuid: string; start_at: number }[]) {
						if (!open.has(r.uuid)) open.set(r.uuid, { id: Number(r.id), start: Number(r.start_at) });
					}
					const upsert = d.prepare(`INSERT OR REPLACE INTO av_seen(uuid, power, start, last_running, first_seen, first_run, gone, absent) VALUES (?, ?, ?, ?, ?, ?, 0, 0)`);
					// closed_at = the tick that closed an outage (NULL while open). Ruling 1 (fix round 1): a closing outage is attributed
					// over [start, max(end, this tick)], because each tick's causes are logged at the tick's own time, which is always
					// after the VM's XAPI start time (a host restart read only once XO answers again, a plan first seen on the closing
					// tick). The stored end stays the start time.
					const insOut = d.prepare(`INSERT INTO av_outages(uuid, start_at, end_at, start_exact, end_exact, end_kind, not_watched, cause, source, closed_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'live', ?)`);
					const closeOut = d.prepare("UPDATE av_outages SET end_at = ?, end_exact = ?, end_kind = ?, not_watched = ?, cause = ?, closed_at = ? WHERE id = ?");
					const delOut = d.prepare("DELETE FROM av_outages WHERE id = ?");
					const reCause = d.prepare("UPDATE av_outages SET cause = ? WHERE id = ?");
					const absentOne = d.prepare("UPDATE av_seen SET absent = absent + 1 WHERE uuid = ?");
					const goneOne = d.prepare("UPDATE av_seen SET absent = absent + 1, gone = 1 WHERE uuid = ?");
					const forgetSeen = d.prepare("DELETE FROM av_seen WHERE uuid = ?"); // a restore-test copy seen before its tag (2.7)
					// Per-VM counts, added to the tick's totals only when that VM's work committed (see the savepoint below).
					let vOpened = 0, vClosed = 0;
					/** Close an open outage at `end` (clamped to [start, at]); `exact` says whether `end` is the VM's own start time.
					 *  A 0 ms outage is deleted. */
					const close = (uuid: string, o: { id: number; start: number }, end: number, kind: "started" | "removed", exact: boolean) => {
						const e = Math.min(Math.max(end, o.start), at);
						if (e <= o.start) { delOut.run(o.id); return; }
						closeOut.run(e, exact && e === end ? 1 : 0, kind, notWatched(d, o.start, e, at), JSON.stringify(causeOf(d, uuid, o.start, Math.max(e, at))), at, o.id);
						vClosed++;
					};
					/** Run one VM's work inside a savepoint: a fault rolls back that VM only (logged hourly), never the whole tick. */
					const perVm = (key: string, fn: () => void) => {
						vOpened = 0; vClosed = 0;
						d.exec("SAVEPOINT av_vm");
						try { fn(); d.exec("RELEASE av_vm"); opened += vOpened; closed += vClosed; }
						catch (e) { try { d.exec("ROLLBACK TO av_vm"); d.exec("RELEASE av_vm"); } catch { /* the outer rollback handles it */ } note(key, e); }
					};
					// Keep only entries this store tracks (a uuid, not a sandbox, not a restore-test copy). Reading each entry's fields
					// is itself contained. Skipped here, before av_seen is touched, so a copy never gets a row: no "first seen", no
					// absence count, no outage when the restore job destroys it.
					const entries: VmObs[] = [];
					for (const v of list) {
						try {
							if (!v || typeof v !== "object" || !UUID_RE.test(lc(v.uuid))) continue;
							if (isSandbox(v.tags)) continue; // sandboxes keep no history
							if (isRestoreCopy(v.tags)) {
								// Nor do restore-test copies (2.7 R4). XO's import makes the copy first, halted and with the source's
								// tags; the restore job tags it with xe only afterwards (R3), so a few ticks may already have given it an
								// av_seen row. Once the tag is seen that row is dropped (and the uuid forgotten for this tick), so the
								// copy's boot, halt and removal never count. Only the av_seen row goes: a copy is tagged before its first
								// start, so it has no outage, and any outage row that does exist (a VM tagged by mistake) is kept.
								const u = lc(v.uuid);
								if (seen.has(u)) {
									// Said (fix round 1): a real VM tagged restore-test by mistake would otherwise lose its history silently.
									try { forgetSeen.run(u); seen.delete(u); say(`forget:${u}`, `forgot the history row of ${u}: it is tagged restore-test (a restore copy keeps no history; if this VM is not one, remove the tag)`); }
									catch (e) { note("forget restore copy", e); }
								}
								continue;
							}
							entries.push(v);
						} catch (e) { note("observe entry", e); }
					}
					// Ruling (fix round 1): a readable list with no tracked VM while VMs are known is treated as unreadable (XO
					// answering empty during a host cycle must not count everyone absent).
					if (entries.length === 0 && [...seen.values()].some((p) => Number(p.gone) !== 1)) return { opened: 0, closed: 0 };
					const present = new Set<string>();
					for (const v of entries) {
						const uuid = lc(v.uuid);
						present.add(uuid); // before anything that may throw: a VM whose work failed is not "absent"
						perVm("observe vm", () => {
							const running = v.power === "Running";
							const st = typeof v.startTime === "number" && Number.isFinite(v.startTime) ? Math.trunc(v.startTime) : null;
							const p = seen.get(uuid);
							if (!p) {
								// First sighting: its history starts now, no outage.
								upsert.run(uuid, String(v.power), st, running ? at : null, at, running ? at : null);
								return;
							}
							// A VM known before (also one that was absent, or flagged removed, and is back) follows the normal rules
							// against its last-seen row, so a reboot hidden behind a partial list is still caught.
							const prevStart = num(p.start);
							const lastRun = num(p.last_running);
							const newStart = st ?? prevStart; // a null start time never overwrites the known one
							const wasRunning = p.power === "Running";
							if (wasRunning && running) {
								if (st !== null && prevStart !== null && st !== prevStart && lastRun !== null) {
									// Rebooted inside one tick (or while the list was unreadable or partial): [last tick seen running, new
									// start]. A new start time at or before the last running tick (the host's clock behind the Mac's) still
									// proves a reboot: then the outage ends at this tick, marked not exact. A start time in the future is cut
									// to this tick, not exact.
									const s = Math.min(lastRun, at);
									const exact = st > s && st <= at;
									const e = exact ? st : at;
									if (e > s) {
										insOut.run(uuid, s, e, exact ? 1 : 0, "started", notWatched(d, s, e, at), JSON.stringify(causeOf(d, uuid, s, Math.max(e, at))), at);
										vOpened++; vClosed++;
									}
								}
							} else if (wasRunning && !running) {
								const s = Math.min(lastRun ?? at, at);
								if (!open.has(uuid)) {
									insOut.run(uuid, s, null, 0, null, notWatched(d, s, at, at), JSON.stringify(causeOf(d, uuid, s, at)), null);
									vOpened++;
								}
							} else if (!wasRunning && running) {
								const o = open.get(uuid);
								// The VM was seen down at a tick after the outage opened, so the outage cannot end before that tick. A start
								// time that is null, unchanged (a resume: guard containment pauses and unpauses without a new start time) or
								// not after the outage's start proves no restart: the outage then ends at this tick (not exact, ~1 min).
								const byStart = !!o && st !== null && st !== prevStart && st > o.start;
								if (o) close(uuid, o, byStart ? st! : at, "started", byStart);
							}
							upsert.run(uuid, String(v.power), newStart, running ? at : lastRun, Number(p.first_seen), num(p.first_run) ?? (running ? at : null));
						});
					}
					// VMs missing from a readable list: counted; "removed" only at the third consecutive readable list without them
					// (ruling, fix round 1). Until then nothing else changes for them. At the third, the open outage closes as removed.
					for (const [uuid, p] of seen) {
						if (present.has(uuid) || Number(p.gone) === 1) continue;
						perVm("observe absent", () => {
							if (Number(p.absent) + 1 >= REMOVED_AFTER) {
								const o = open.get(uuid);
								if (o) close(uuid, o, at, "removed", false);
								goneOne.run(uuid);
							} else absentOne.run(uuid);
						});
					}
					// Ruling 1: live outages closed within the last REATTRIBUTE_MS (before this tick) and not re-classed by the owner are
					// attributed again over [start, this tick], so a cause logged on the closing tick or by the next 5-minute host start
					// check still counts. Each row in its own savepoint (a fault leaves that row's cause as it was).
					// Fix round 2: only a host start-time change may count after the closing tick (causeOf's hostOnlyAfter).
					for (const r of d.prepare("SELECT id, uuid, start_at, end_at, cause, closed_at FROM av_outages WHERE source = 'live' AND mark_cls IS NULL AND end_at IS NOT NULL AND closed_at IS NOT NULL AND closed_at >= ? AND closed_at < ?").all(at - REATTRIBUTE_MS, at) as { id: number; uuid: string; start_at: number; end_at: number; cause: string; closed_at: number }[]) {
						perVm("reattribute", () => {
							const c0 = causeOf(d, r.uuid, Number(r.start_at), at, Number(r.closed_at), Number(r.end_at));
							if (c0 === CAUSE_UNREADABLE) return; // M5: an unreadable log never overwrites the cause already stored
							const c = JSON.stringify(c0);
							if (c !== r.cause) reCause.run(c, Number(r.id));
						});
					}
					prune(d);
					return { opened, closed };
				});
				good();
				return res;
			} catch (e) { fail("observe", e); return { opened: 0, closed: 0 }; }
		},
		heartbeat(at) {
			try {
				const d = handle();
				if (!d || !Number.isFinite(at)) return;
				at = Math.trunc(at);
				const a = loadAlive(d);
				if (a && at >= a.s && at <= a.e) { good(); return; } // already covered (a repeat, or a clock step back)
				if (a && at > a.e && at - a.e <= ALIVE_GAP_MS) {
					d.prepare("UPDATE av_alive SET e = ? WHERE s = ?").run(at, a.s);
					alive = { s: a.s, e: at };
				} else if (!a || at > a.e) {
					d.prepare("INSERT OR IGNORE INTO av_alive(s, e) VALUES (?, ?)").run(at, at);
					alive = { s: at, e: at };
				}
				// A beat older than the newest stretch (clock stepped back further) is dropped: it would only blur the gaps.
				good();
			} catch (e) { fail("heartbeat", e); }
		},
		lastAlive() {
			try {
				const d = handle();
				if (!d) return null;
				const a = loadAlive(d);
				good();
				return a ? a.e : null;
			} catch (e) { fail("lastAlive", e); return null; }
		},
		logCauses(at, snap) {
			try {
				const d = handle();
				if (!d || !Number.isFinite(at) || !snap) return;
				if (lastSnap === undefined) {
					const r = d.prepare("SELECT snap FROM av_causes ORDER BY at DESC, id DESC LIMIT 1").get() as { snap: string } | undefined;
					lastSnap = r ? (JSON.parse(r.snap) as Snapshot) : null;
				}
				if (sameSnapshot(lastSnap, snap)) { good(); return; }
				d.prepare("INSERT INTO av_causes(at, host_start, snap) VALUES (?, ?, ?)").run(Math.trunc(at), typeof snap.hostStart === "number" ? snap.hostStart : null, JSON.stringify(snap));
				lastSnap = snap;
				good();
			} catch (e) { fail("logCauses", e); }
		},
		causeLog(from, to) {
			try {
				const d = handle();
				if (!d || !Number.isFinite(from) || !Number.isFinite(to)) return [];
				const l = causeLogOn(d, Math.trunc(from), Math.trunc(to));
				good();
				return l;
			} catch (e) { fail("causeLog", e); return []; }
		},
		outages(q) {
			try {
				const d = handle();
				if (!d) return [];
				let from = Number(q?.from), to = Number(q?.to);
				if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
				if (from > to) [from, to] = [to, from];
				// Overlapping the range; newest first.
				const rows = (q.uuid !== undefined
					? d.prepare("SELECT * FROM av_outages WHERE uuid = ? AND start_at <= ? AND (end_at IS NULL OR end_at >= ?) ORDER BY start_at DESC, id DESC LIMIT ?").all(lc(q.uuid), to, from, MAX_OUTAGES)
					: d.prepare("SELECT * FROM av_outages WHERE start_at <= ? AND (end_at IS NULL OR end_at >= ?) ORDER BY start_at DESC, id DESC LIMIT ?").all(to, from, MAX_OUTAGES)) as unknown as OutRow[];
				const out = rows.map((r) => toOutage(r, d));
				good();
				return out;
			} catch (e) { fail("outages", e); return []; }
		},
		figures(uuid, days, at) {
			const id = lc(uuid);
			const dd: 7 | 30 = days === 30 ? 30 : 7;
			try {
				const d = handle();
				if (!d || !Number.isFinite(at)) return emptyFigures(id, dd);
				const w0 = at - dd * D;
				const seen = d.prepare("SELECT uuid, power, start, last_running, first_seen, first_run, gone, absent FROM av_seen WHERE uuid = ?").get(id) as SeenRow | undefined;
				const early = d.prepare("SELECT MIN(start_at) m FROM av_outages WHERE uuid = ?").get(id) as { m: number | null } | undefined;
				const firstSample = d.prepare("SELECT at FROM av_first WHERE uuid = ?").get(id) as { at: number } | undefined;
				// The VM is "known" from its first run under our eyes, its earliest outage, or its first sample in the metrics store
				// (recorded by the backfill: a VM with backfilled outages is then not judged from its first outage on, and VMs with
				// and without one cover the same span).
				// The first sample only moves the window's start of a VM already known by a run or an outage: a VM with old samples that
				// is first seen halted after deploy and has no outage still reads "halted since first seen", not a figure.
				const firstRun = num(seen?.first_run), earliest = num(early?.m), sampled = num(firstSample?.at);
				const known = [firstRun, earliest].filter((x): x is number => x !== null);
				if (known.length > 0 && sampled !== null) known.push(sampled);
				const f = emptyFigures(id, dd);
				const notRunning = !seen || seen.power !== "Running" || Number(seen.gone) === 1;
				if (known.length === 0) {
					// Seen, never running, no outage: halted since first seen; nothing to divide.
					if (seen && notRunning && Number(seen.gone) !== 1) f.haltedSince = { at: Number(seen.first_seen), cls: "unexplained" };
					good();
					return f;
				}
				const lo = Math.max(w0, Math.min(...known));
				if (lo >= at) { good(); return f; }
				f.notWatchedMs = notWatched(d, lo, at, at);
				const rows = d.prepare("SELECT * FROM av_outages WHERE uuid = ? AND start_at <= ? AND (end_at IS NULL OR end_at >= ?) ORDER BY start_at").all(id, at, lo) as unknown as OutRow[];
				let down = 0, openRow: Outage | null = null;
				for (const r of rows) {
					const o = toOutage(r, null);
					if (o.end === null) openRow = o;
					const s = Math.max(o.start, lo), e = Math.min(o.end ?? at, at);
					if (e <= s) continue;
					const ms = Math.max(0, e - s - notWatched(d, s, e, at));
					f.downMs[o.mark?.cls ?? o.cause.cls] += ms;
					down += ms;
				}
				const observed = at - lo - f.notWatchedMs;
				const up = observed - down;
				if (observed > 0 && up > 0) f.upPct = (100 * up) / observed;
				else if (notRunning) {
					// Down (or unwatched) for the whole window: no 0 %, "halted since" instead.
					if (openRow) f.haltedSince = { at: openRow.start, cls: openRow.mark?.cls ?? openRow.cause.cls };
					else if (seen && Number(seen.gone) !== 1) f.haltedSince = { at: Number(seen.first_seen), cls: "unexplained" };
				} else if (observed > 0) f.upPct = 0;
				good();
				return f;
			} catch (e) { fail("figures", e); return emptyFigures(id, dd); }
		},
		recordArc(uuid, at, status) {
			try {
				const d = handle();
				const u = lc(uuid);
				if (!d || !UUID_RE.test(u) || !Number.isFinite(at)) return;
				// Only a word from the fixed set is kept: the status comes from inside a guest (untrusted).
				const word = ARC_WORDS.has(String(status)) ? String(status) : "unknown";
				d.prepare("INSERT INTO av_arc(uuid, at, status) VALUES (?, ?, ?)").run(u, Math.trunc(at), word);
				good();
			} catch (e) { fail("recordArc", e); }
		},
		arcReads(from, to) {
			try {
				const d = handle();
				if (!d || !Number.isFinite(from) || !Number.isFinite(to)) return [];
				const rows = d.prepare("SELECT uuid, at, status FROM av_arc WHERE at >= ? AND at <= ? ORDER BY at, rowid LIMIT ?").all(Math.min(from, to), Math.max(from, to), MAX_ARC) as { uuid: string; at: number; status: string }[];
				good();
				return rows.map((r) => ({ uuid: r.uuid, at: Number(r.at), status: r.status }));
			} catch (e) { fail("arcReads", e); return []; }
		},
		mark(id, cls, why, at) {
			try {
				const d = handle();
				if (!d || !Number.isInteger(id) || !CLASSES.includes(cls) || !Number.isFinite(at)) return false;
				// Final review M4: a request written before the outage began cannot be about it (after a store reset ids start at 1
				// again, so an old request would re-class an unrelated outage): refused, as an unknown id is.
				const r = d.prepare("UPDATE av_outages SET mark_cls = ?, mark_why = ?, mark_at = ? WHERE id = ? AND start_at <= ?").run(cls, clean(why, 200), Math.trunc(at), id, Math.trunc(at));
				good();
				return Number(r.changes) > 0;
			} catch (e) { fail("mark", e); return false; }
		},
		backfill(rows, markers, aliveIn, firstIn) {
			try {
				const d = handle();
				if (!d) return 0;
				const done = d.prepare("SELECT v FROM meta WHERE k = 'availability_backfill_version'").get() as { v: number } | undefined;
				if (done && Number(done.v) >= BACKFILL_VERSION) { good(); return 0; }
				const ms = (Array.isArray(markers) ? markers : []).filter((m) => m && Number.isFinite(m.at) && (m.kind === "plan" || m.kind === "boot")).sort((a, b) => a.at - b.at);
				const n = tx(d, () => {
					let count = 0;
					// A rerun (a later BACKFILL_VERSION): the earlier version's rows go first, except any the owner re-classed (kept, and
					// nothing new is written over them); its not-watched stretches too (all of them end at or before the bound it stored,
					// and every live heartbeat starts at or after it).
					d.prepare("DELETE FROM av_outages WHERE source = 'backfill' AND mark_cls IS NULL").run();
					const oldBound = d.prepare("SELECT v FROM meta WHERE k = 'availability_backfill_alive_to'").get() as { v: number } | undefined;
					if (oldBound) d.prepare("DELETE FROM av_alive WHERE s < ? AND e <= ?").run(Number(oldBound.v), Number(oldBound.v));
					// I2: the stretches the broker ran before the live heartbeat began, written first so each outage's not-watched time
					// below comes from the same record figures() reads. Only time before the first live heartbeat (live beats win from
					// there on); a stretch reaching it ends exactly at it, so no false gap is left between the two records. The newest
					// live stretch is never touched, so heartbeat()'s cache stays right (it is dropped below anyway).
					const firstBeat = num((d.prepare("SELECT MIN(s) m FROM av_alive").get() as { m: number | null } | undefined)?.m);
					const spans = (Array.isArray(aliveIn) ? aliveIn : []).map((x) => ({ s: Math.trunc(Number(x?.from)), e: Math.trunc(Number(x?.to)) }))
						.filter((x) => Number.isFinite(x.s) && Number.isFinite(x.e) && x.e >= x.s && (firstBeat === null || x.s < firstBeat))
						.map((x) => ({ s: x.s, e: firstBeat === null ? x.e : Math.min(x.e, firstBeat) }));
					const insAlive = d.prepare("INSERT OR IGNORE INTO av_alive(s, e) VALUES (?, ?)");
					for (const x of spans) insAlive.run(x.s, x.e);
					const bound = firstBeat ?? spans.reduce((m, x) => Math.max(m, x.e), -Infinity);
					if (Number.isFinite(bound)) d.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('availability_backfill_alive_to', ?)").run(bound);
					alive = undefined;
					// Each VM's first sample (figures() starts its window there); replaced whole on a rerun.
					d.prepare("DELETE FROM av_first").run();
					const insFirst = d.prepare("INSERT OR REPLACE INTO av_first(uuid, at) VALUES (?, ?)");
					for (const f of Array.isArray(firstIn) ? firstIn : []) {
						const u = lc(f?.uuid), t = Math.trunc(Number(f?.at));
						if (UUID_RE.test(u) && Number.isFinite(t)) insFirst.run(u, t);
					}
					const ins = d.prepare(`INSERT INTO av_outages(uuid, start_at, end_at, start_exact, end_kind, not_watched, cause, source) VALUES (?, ?, ?, 0, 'started', ?, ?, 'backfill')`);
					// Live records win, and so does a re-classed row kept from an earlier version.
					const overlaps = d.prepare("SELECT 1 FROM av_outages WHERE uuid = ? AND start_at < ? AND (end_at IS NULL OR end_at > ?) LIMIT 1");
					for (const row of Array.isArray(rows) ? rows : []) {
						const uuid = lc(row?.uuid);
						if (!UUID_RE.test(uuid) || !Array.isArray(row.gaps)) continue;
						const seen = d.prepare("SELECT first_seen FROM av_seen WHERE uuid = ?").get(uuid) as { first_seen: number } | undefined;
						for (const g of row.gaps) {
							let from = Math.trunc(Number(g?.from)), to = Math.trunc(Number(g?.to));
							if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
							if (overlaps.get(uuid, to, from)) continue;
							if (seen) to = Math.min(to, Number(seen.first_seen)); // live history after first sight wins too
							if (to <= from) continue;
							// Not watched: from the stretches just written (the same record figures() reads); the gap's own figure when no
							// stretches were given (the larger of the two, so broker downtime is never counted as down).
							const gnw = Number((g as { notWatchedMs?: unknown }).notWatchedMs);
							const nw = Math.min(to - from, Math.max(notWatched(d, from, to, to), Number.isFinite(gnw) && gnw > 0 ? Math.trunc(gnw) : 0));
							ins.run(uuid, from, to, nw, JSON.stringify(backfillCause(ms, from, to)));
							count++;
						}
					}
					d.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('availability_backfill_version', ?)").run(BACKFILL_VERSION);
					return count;
				});
				alive = undefined;
				good();
				return n;
			} catch (e) { fail("backfill", e); return 0; }
		},
		backfillDone() {
			try {
				const d = handle();
				if (!d) return false;
				const r = d.prepare("SELECT v FROM meta WHERE k = 'availability_backfill_version'").get() as { v: number } | undefined;
				good();
				return !!r && Number(r.v) >= BACKFILL_VERSION;
			} catch (e) { fail("backfillDone", e); return false; }
		},
		marksOffset() {
			try {
				const d = handle();
				if (!d) return 0;
				const r = d.prepare("SELECT v FROM meta WHERE k = 'availability_marks_offset'").get() as { v: number } | undefined;
				good();
				const n = r ? Number(r.v) : 0;
				return Number.isInteger(n) && n >= 0 ? n : 0;
			} catch (e) { fail("marksOffset", e); return 0; }
		},
		setMarksOffset(n) {
			try {
				const d = handle();
				if (!d || !Number.isInteger(n) || n < 0) return;
				d.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('availability_marks_offset', ?)").run(n);
				good();
			} catch (e) { fail("setMarksOffset", e); }
		},
		ok() { return healthy; },
		close() { try { db?.close(); } catch { /* ignore */ } db = null; lastOpenTry = Infinity; },
	};
}
