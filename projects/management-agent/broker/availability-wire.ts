// availability-wire.ts: what connects the outage store (availability.ts) to the broker, and what reads it back over the
// GET /v1/availability routes (roadmap 2.5 and 2.6). Pure helpers and small factories, as metrics-wire.ts, so the self-test
// drives the SAME code the broker runs (broker.ts only passes the live sources in):
//   - collectorVm: one entry of the broker's VM list as the collector passes it on (start time in epoch ms, or null);
//   - buildSnapshot: one tick's "reasons a VM may legitimately be down" (causes.ts Snapshot) from the plans, the ops lock,
//     patch.lock, the guard's contained VMs, the hardware monitor's open A1/A2 and the host's start time;
//   - createAvailabilityStep: the per-minute step the VM collector calls (heartbeat, cause log, detection, owner re-class
//     requests, Arc reads from the inventory, the one-off backfill);
//   - ingestMarks: the owner's re-class request file (availability-ctl.sh mark), read from a byte offset kept in the store;
//   - backfillGaps / brokerDownIntervals / aliveSpans / backfillInputs: the backfill from the metrics store (once per
//     BACKFILL_VERSION): VM sample gaps (raw 60 s samples in the last 48 h, two whole 5-minute buckets before that), broker
//     downtime from its own start markers only, and the stretches it ran, written as not-watched evidence;
//   - availabilityView / outagesView / arcGapsView: the bodies of the three GET routes.
// Limits worth knowing:
//  - Fail-open towards the collector: every step method catches its own errors and logs at most once an hour per kind.
//  - Records are keyed by uuid. Names are only used in memory (lock targets and plan arguments name VMs; routes label rows
//    by the uuid's CURRENT name, the uuid itself when the VM is gone or XO cannot be read).
//  - When XO cannot be read, the cause snapshot keeps the last good VM list (name -> uuid, the contained VMs): a lock or plan
//    naming a VM that list does not know maps to nothing. A maintenance lock whose VMs map to nothing is host-wide
//    (attribute() reads an empty list on a maintenance lock as host-wide), which is what a maintenance lock means anyway.
//  - A plan that starts and ends between two ticks never appears in a snapshot, so a very quick reboot plan can read as
//    "unexplained" (the owner can re-class it). attribute() also ignores changes after an outage's end.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { Availability, Outage, VmObs } from "./availability.ts";
import { planVms, type CauseClass, type Snapshot } from "./causes.ts";
import { isRestoreCopy, isSandbox } from "./vmtags.ts";
import type { Marker, Metrics } from "./metrics.ts";

export const AV_UNAVAILABLE = "availability unavailable";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const D = 86400e3, MIN = 60e3, BUCKET = 5 * MIN;
const CLASSES: readonly CauseClass[] = ["planned", "unplanned", "unexplained"];
/** Autopilot recoveries (unplanned): only these verbs are passed as via "autopilot". An autopilot rb_patch retry is part of the
 *  monthly patch run (planned), so it keeps another `via` and attribute() reads it as a plan. */
const RECOVERY_VERBS = new Set(["rb_start", "rb_reboot"]);
/** Plans that may be acting now: "resuming" is a host cycle re-taken after a broker or Mac restart (plans.ts). */
const LIVE_STATUSES = new Set(["executing", "resuming"]);
/** Ruling 2 (fix round 1): a plan whose job finished this recently still counts, so a plan that ran wholly between two ticks
 *  is logged on the next tick (attribution then covers it: an outage is attributed up to its closing tick). */
export const RECENT_PLAN_MS = 120_000;

/** One line, at most n characters, control and line-separator characters replaced. */
const clean = (s: unknown, n = 120) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, n);
const lc = (u: unknown) => String(u ?? "").toLowerCase();
const errText = (e: unknown) => clean((e as Error)?.message ?? e, 200);

/** A VM in the collector's list: VmObs plus its current name (kept in memory only, for name -> uuid). */
export type VmSeen = VmObs & { name?: string };

/** One entry of the broker's VM list (vms(): name, uuid, power_state, tags, up_since) as the collector passes it on. XO's
 *  startTime is in SECONDS; vmRuntimeFields already made it up_since (ISO), null when the VM is not Running or the value is 0
 *  or missing. So startTime (epoch ms) is null unless the VM is Running with a valid, positive up_since. */
export function collectorVm(v: any): { uuid: string; running: boolean; tags: string[]; power: string; startTime: number | null; name: string } {
	const st = typeof v?.up_since === "string" ? Date.parse(v.up_since) : NaN;
	return { uuid: String(v?.uuid), running: v?.power_state === "Running", tags: Array.isArray(v?.tags) ? v.tags.map(String) : [],
		power: String(v?.power_state), startTime: v?.power_state === "Running" && Number.isFinite(st) && st > 0 ? st : null, name: String(v?.name) };
}

export type LockLite = { holder: string; kind: string; what: string; targets: string[] } | null;
export type HwEpisodes = { a1: { at: string; vms: string[] } | null; a2: { at: string; vms: string[] } | null };

/** One tick's cause snapshot at time `at`. `list` is the last good VM list (names map to uuids through it; tag "contained" =
 *  the guard paused it). `plans` are the raw plan records; executing or resuming ones count, and any whose job finished in
 *  the last RECENT_PLAN_MS (ruling 2). Never throws on odd records. */
export function buildSnapshot(i: { plans: unknown[]; lock: LockLite; patch: boolean; list: VmSeen[]; hw: HwEpisodes; hostStart: number | null; at?: number }): Snapshot {
	const byName = new Map<string, string>();
	for (const v of i.list) if (v && typeof v.name === "string" && UUID_RE.test(lc(v.uuid))) byName.set(v.name, lc(v.uuid));
	const nameToUuid = (n: string) => byName.get(n);
	const plans: Snapshot["plans"] = [];
	for (const p of Array.isArray(i.plans) ? i.plans : []) {
		try {
			const r = p as any;
			if (!r || typeof r !== "object" || typeof r.id !== "string" || typeof r.verb !== "string") continue;
			const fin = typeof r.job?.finished === "string" ? Date.parse(r.job.finished) : NaN;
			const recent = typeof i.at === "number" && Number.isFinite(fin) && fin <= i.at && i.at - fin <= RECENT_PLAN_MS;
			if (!LIVE_STATUSES.has(r.status) && !recent) continue;
			// The approval route lives in decision.via (plans.ts); only rb_start / rb_reboot count as autopilot recoveries.
			const dv = typeof r.decision?.via === "string" ? r.decision.via : "";
			const via = dv === "autopilot" ? (RECOVERY_VERBS.has(r.verb) ? "autopilot" : "autopilot-other") : (dv || "unknown");
			plans.push({ id: clean(r.id, 60), verb: clean(r.verb, 40), via, vms: planVms({ id: r.id, verb: r.verb, via, status: r.status, resolved: r.resolved }, nameToUuid) });
		} catch { /* one damaged record never hides the others */ }
	}
	let lock: Snapshot["lock"] = null;
	if (i.lock) {
		const mapped = i.lock.targets.map((n) => byName.get(n)).filter((u): u is string => !!u);
		lock = { holder: clean(i.lock.holder, 80), kind: i.lock.kind === "maintenance" ? "maintenance" : "job", what: clean(i.lock.what, 120),
			vms: i.lock.targets.length === 0 ? "none" : mapped };
	}
	const contained = i.list.filter((v) => v && Array.isArray(v.tags) && v.tags.includes("contained") && UUID_RE.test(lc(v.uuid))).map((v) => lc(v.uuid));
	const rec = (r: { at: string; vms: string[] } | null) => (r ? { at: clean(r.at, 40), vms: (Array.isArray(r.vms) ? r.vms : []).map(lc).filter((u) => UUID_RE.test(u)) } : null);
	return { plans, lock, patch: !!i.patch, contained, a1: rec(i.hw.a1), a2: rec(i.hw.a2), hostStart: typeof i.hostStart === "number" && Number.isFinite(i.hostStart) ? i.hostStart : null };
}

// ---------------------------------------------------------------------------------------------------
// The owner's re-class requests (availability-ctl.sh mark): one JSON line each, {id, cls, why, at, by: "owner"}.
// ---------------------------------------------------------------------------------------------------
/** Most bytes read per run (the rest waits for the next minute); a single line may be at most this long. */
export const MARKS_CHUNK = 64 * 1024;
/** `lines`: one per request (logged as they come); `fault`: the file itself could not be used (logged at most hourly). */
export type MarkResult = { applied: number; skipped: number; lines: string[]; fault?: string };
/**
 * Read new complete lines of the request file from the byte offset kept in the store, apply each valid one once, log and skip
 * the rest, and move the offset past every line read. Only a complete line (ending in a newline) is read: a request still being
 * written waits. A file shorter than the offset (deleted and started again) is read from the start, and `seen` is cleared
 * then (it only knows lines of the old file). The file must be a regular file of this user that nobody else may write (the
 * script makes it 0600); anything else is refused (`fault`). `seen` holds the requests applied since the broker started (or
 * since the file was started again), so an identical line repeated in the file is skipped as a repeat. When the store fails
 * (its offset unreadable, or a mark not written because ok() went false) the run stops WITHOUT moving past that request, so
 * a valid request is never consumed by a store fault; it is tried again next minute.
 */
export function ingestMarks(file: string, av: Availability, seen: Set<string>, uid: number | null = typeof process.getuid === "function" ? process.getuid() : null): MarkResult {
	const out: MarkResult = { applied: 0, skipped: 0, lines: [] };
	let fd: number;
	try { fd = openSync(file, "r"); } catch (e: any) { if (e?.code !== "ENOENT") out.fault = `availability: re-class requests unreadable (${clean(e?.code ?? "error", 20)})`; return out; }
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || (uid !== null && st.uid !== uid) || (st.mode & 0o022) !== 0) {
			out.fault = "availability: re-class request file refused (not a regular file of this user, or writable by others)";
			return out;
		}
		let off = av.marksOffset();
		// 0 is also what a failing store answers: never read from the start on a store fault (old lines would re-apply).
		if (!av.ok()) { out.fault = "availability: re-class requests wait (the store is unavailable)"; return out; }
		if (!Number.isInteger(off) || off < 0 || off > st.size) {
			if (off > st.size) { out.lines.push("availability: re-class request file is shorter than before: reading it from the start"); seen.clear(); }
			off = 0;
		}
		if (st.size === off) return out;
		const want = Math.min(MARKS_CHUNK, st.size - off);
		const buf = Buffer.alloc(want);
		const got = readSync(fd, buf, 0, want, off);
		const nl = buf.subarray(0, got).lastIndexOf(0x0a);
		if (nl < 0) {
			// No complete line yet. A full chunk with no newline is one oversized line: skip it whole (logged), so it cannot block.
			if (got >= MARKS_CHUNK) { av.setMarksOffset(off + got); out.skipped++; out.lines.push("availability: re-class request skipped (a line over 64 KiB)"); }
			return out;
		}
		// Line by line, by byte position, so a store fault can stop exactly before the request it could not write.
		let pos = 0;
		while (pos <= nl) {
			const end = buf.indexOf(0x0a, pos);
			const line = buf.subarray(pos, end).toString("utf8");
			if (line.trim() !== "") {
				const r = applyMark(line, av, seen);
				if (!r.ok && !av.ok()) { av.setMarksOffset(off + pos); out.fault = "availability: re-class requests wait (the store is unavailable)"; return out; }
				if (r.ok) out.applied++; else out.skipped++;
				out.lines.push(r.line);
			}
			pos = end + 1;
		}
		av.setMarksOffset(off + nl + 1);
		return out;
	} finally { try { closeSync(fd); } catch { /* ignore */ } }
}
/** Check and apply one request line. The reason given (`why`) is the owner's text: kept (cut, cleaned) on the outage, never
 *  echoed in the broker log. */
function applyMark(line: string, av: Availability, seen: Set<string>): { ok: boolean; line: string } {
	let j: any;
	try { j = JSON.parse(line); } catch { return { ok: false, line: "availability: re-class request skipped (not JSON)" }; }
	if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, line: "availability: re-class request skipped (not an object)" };
	const id = j.id, cls = j.cls, why = j.why, by = j.by;
	const at = typeof j.at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(j.at) ? Date.parse(j.at) : NaN;
	if (!Number.isInteger(id) || id <= 0) return { ok: false, line: "availability: re-class request skipped (id is not a positive whole number)" };
	if (!CLASSES.includes(cls)) return { ok: false, line: `availability: re-class request for outage ${id} skipped (unknown class)` };
	if (typeof why !== "string" || why.trim() === "" || why.length > 500) return { ok: false, line: `availability: re-class request for outage ${id} skipped (no reason, or one over 500 characters)` };
	if (by !== "owner") return { ok: false, line: `availability: re-class request for outage ${id} skipped (not from the owner's script)` };
	if (!Number.isFinite(at)) return { ok: false, line: `availability: re-class request for outage ${id} skipped (no valid time)` };
	const key = JSON.stringify([id, cls, why, at]);
	if (seen.has(key)) return { ok: false, line: `availability: re-class request for outage ${id} skipped (a repeat of one already applied)` };
	if (!av.mark(id, cls, why, at)) return { ok: false, line: `availability: re-class request for outage ${id} skipped (no such outage, one that began after the request was written, or the store is unavailable)` };
	seen.add(key);
	return { ok: true, line: `availability: outage ${id} re-classed as ${cls} by the owner (the original cause is kept)` };
}

// ---------------------------------------------------------------------------------------------------
// The one-off backfill from the metrics store (spec "Backfill", "Settled" item 6; final-review fix wave I1/I2).
// ---------------------------------------------------------------------------------------------------
export type Span = { from: number; to: number };
/** A backfill gap: [from, to] with the part of it the broker was not running for (`notWatchedMs`, final review I1 point 3). */
export type BackfillGap = { from: number; to: number; notWatchedMs: number };
/** Two raw (60 s) samples further apart than this leave a gap: at least three samples in a row missed. Shorter holes are
 *  one slow or failed stats read, not an outage (final review I1: the two-bucket rule hid every reboot of this host). */
export const RAW_GAP_MS = 3 * MIN + 30e3;
/** In the 5-minute rollup tier a gap needs at least this many whole empty buckets (spec "Settled" item 6). */
export const ROLLUP_GAP_BUCKETS = 2;
/** Merge overlapping spans (sorted by start) so overlaps are counted once. */
function mergeSpans(spans: Span[]): Span[] {
	const s = spans.filter((x) => x && x.to > x.from).sort((a, b) => a.from - b.from);
	const out: Span[] = [];
	for (const x of s) {
		const last = out[out.length - 1];
		if (last && x.from <= last.to) last.to = Math.max(last.to, x.to);
		else out.push({ from: x.from, to: x.to });
	}
	return out;
}
/** Milliseconds of [from, to] covered by `merged` (already merged spans). */
function coveredMs(from: number, to: number, merged: Span[]): number {
	let ms = 0;
	for (const x of merged) ms += Math.max(0, Math.min(to, x.to) - Math.max(from, x.from));
	return ms;
}
/**
 * The gaps in one VM's samples (`points`: sample times with the tier each came from, any order). Between two RAW samples a gap
 * is any step longer than RAW_GAP_MS, from the last sample before it to the first after it (as live detection starts an outage
 * at the last tick seen running). Between two points where either is a 5-minute rollup the spec's rule holds: at least two
 * whole empty buckets, on bucket bounds. A gap needs samples on both sides. A gap that overlaps a span in `down` (the broker
 * was not running) is KEPT, with the overlap as its not-watched time, as long as what is left of it would still be a gap
 * by the same rule; otherwise the hole is the broker's own downtime, not the VM's, and it is dropped.
 */
export function backfillGaps(points: { at: number; raw: boolean }[], down: Span[]): BackfillGap[] {
	const byAt = new Map<number, boolean>();
	for (const p of points) if (p && Number.isFinite(p.at)) byAt.set(p.at, (byAt.get(p.at) ?? false) || !!p.raw);
	const p = [...byAt].map(([at, raw]) => ({ at, raw })).sort((a, b) => a.at - b.at);
	const merged = mergeSpans(down);
	const out: BackfillGap[] = [];
	for (let k = 1; k < p.length; k++) {
		const a = p[k - 1], b = p[k];
		let g: Span, min: number;
		if (a.raw && b.raw) {
			if (b.at - a.at <= RAW_GAP_MS) continue;
			g = { from: a.at, to: b.at }; min = RAW_GAP_MS;
		} else {
			const ba = Math.floor(a.at / BUCKET), bb = Math.floor(b.at / BUCKET);
			if (bb - ba - 1 < ROLLUP_GAP_BUCKETS) continue;
			g = { from: (ba + 1) * BUCKET, to: bb * BUCKET }; min = ROLLUP_GAP_BUCKETS * BUCKET;
		}
		const nw = coveredMs(g.from, g.to, merged);
		if (g.to - g.from - nw < min) continue; // the hole is (almost) all the broker's own downtime
		out.push({ ...g, notWatchedMs: nw });
	}
	return out;
}
/**
 * When was the broker NOT running, judged from its own evidence only (final review I1): each "broker started" marker back to
 * the last sample of ANY series read before it (the broker writes hw.* every 30 s and vm.* every 60 s while it runs), and the
 * time before the first one when no sample precedes it (from -Infinity). A hole in hw.* alone is NOT broker downtime: the
 * iLO answers nothing while the host is in POST, so a host power cycle leaves exactly such a hole while the broker runs on.
 * LIMIT: a broker that stopped without a later start (the current one is running) or a Mac that slept with the broker
 * suspended leaves no marker: such a hole reads as watched, so every VM shows a gap there (marked "probably", as the spec
 * accepts for a long stats failure).
 */
export function brokerDownIntervals(points: number[], starts: number[]): Span[] {
	const p = points.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
	const out: Span[] = [];
	for (const s of [...starts].filter((t) => Number.isFinite(t)).sort((a, b) => a - b)) {
		// The last sample strictly before the start (binary search: p is sorted).
		let lo = 0, hi = p.length;
		while (lo < hi) { const mid = (lo + hi) >> 1; if (p[mid] < s) lo = mid + 1; else hi = mid; }
		out.push({ from: lo > 0 ? p[lo - 1] : -Infinity, to: s });
	}
	return mergeSpans(out);
}
/** The stretches the broker was running over [begin, end]: the complement of `down` (merged), for the store's not-watched
 *  record (final review I2: before the live heartbeat began there is none, so broker downtime would count as up). */
export function aliveSpans(down: Span[], begin: number, end: number): Span[] {
	const out: Span[] = [];
	let cur = begin;
	for (const x of mergeSpans(down)) {
		if (x.to <= cur) continue;
		if (x.from >= end) break;
		if (x.from > cur) out.push({ from: cur, to: Math.min(x.from, end) });
		cur = Math.max(cur, x.to);
	}
	if (cur < end) out.push({ from: cur, to: end });
	return out.filter((x) => x.to > x.from);
}
/** Days read back from the metrics store. vm.* 5-minute rollups are kept 90 days; older ranges would come from the hourly
 *  tier, whose points cannot show a 10-minute gap, so the backfill stops short of it. */
export const BACKFILL_DAYS = 89;
/** Raw samples are read in windows of this length: hw.inlet (one per 30 s) gives 960 points, under the store's 1000-point cap,
 *  so the answer carries every sample time (a capped answer would average into ~86 s buckets and blur a 3-minute hole). */
export const RAW_WINDOW_MS = 8 * 3600e3;
/** `first`: each VM's first sample in reach (figures start a VM's window there, so VMs with and without a backfilled outage
 *  cover the same span; without it a VM's window would start at its earliest outage and read far too low). */
export type BackfillInput = { rows: { uuid: string; gaps: BackfillGap[] }[]; markers: Marker[]; down: Span[]; alive: Span[]; first: { uuid: string; at: number }[] };
/** The backfill's input, read from the metrics store: 5-minute rollups one day at a time (288 points) before the raw tier's
 *  floor (48 h ago, plus one bucket of margin), raw samples in 8-hour windows after it. A window that answers from the hourly
 *  tier, or looks capped (1000 points), refuses the whole read. null when the store is unavailable or any read fails: the
 *  caller tries again next minute and writes nothing, so the "done" version is set only after a complete read. `alive` runs
 *  from the earlier of the first sample and the first broker start in reach, to `now`. */
export function backfillInputs(m: Pick<Metrics, "query" | "seriesNames" | "ok">, now: number): BackfillInput | null {
	if (!m.ok()) return null;
	const uuids = m.seriesNames("vm.").map((s) => /^vm\.([0-9a-f-]{36})\.cpu$/.exec(s)?.[1]).filter((u): u is string => !!u && UUID_RE.test(u));
	const names = [...uuids.map((u) => `vm.${u}.cpu`), "hw.inlet"];
	const pts = new Map<string, { at: number; raw: boolean }[]>(names.map((n) => [n, []]));
	const markers: Marker[] = [];
	const end = Math.trunc(now), start = end - BACKFILL_DAYS * D;
	const rawFloor = Math.floor((end - 48 * 3600e3) / BUCKET) * BUCKET + BUCKET;
	for (let a = start; a < end;) {
		const raw = a >= rawFloor;
		const b = raw ? Math.min(end, a + RAW_WINDOW_MS) : Math.min(rawFloor, a + D);
		const r = m.query({ series: names, from: a, to: b - 1, maxPoints: 1000 });
		a = b;
		if (r.error) return null;
		for (const s of r.series) {
			// The hourly tier cannot show a 10-minute gap, and a capped raw answer blurs one: refuse rather than invent outages.
			// (A capped answer cannot always be told apart; 1000 points or more is one, and 8-hour windows keep hw.inlet at 960.)
			// (Which tier answers is the store's choice near its 48 h floor; raw and 5-minute points both serve.)
			if (s.step === "1h" || s.points.length >= 1000) return null;
			const list = pts.get(s.name);
			if (!list) continue;
			for (const [x, v] of s.points) if (v !== null && Number.isFinite(x)) list.push({ at: x, raw: s.step === "raw" });
		}
		markers.push(...r.markers);
	}
	markers.sort((x, y) => x.at - y.at);
	// Every sample time of every series read is evidence that the broker ran then.
	const every: number[] = [];
	for (const l of pts.values()) for (const x of l) every.push(x.at);
	const starts = markers.filter((k) => k.kind === "broker").map((k) => k.at);
	const down = brokerDownIntervals(every, starts);
	// A loop, not Math.min(...every): 89 days of samples can exceed the engine's argument limit.
	let first = end;
	for (const t of every) if (t < first) first = t;
	for (const t of starts) if (t >= start && t < first) first = t;
	const alive = aliveSpans(down, first, end);
	const rows = uuids.map((u) => ({ uuid: u, gaps: backfillGaps(pts.get(`vm.${u}.cpu`) ?? [], down) })).filter((r) => r.gaps.length > 0);
	const firstOf: { uuid: string; at: number }[] = [];
	for (const u of uuids) {
		let f = Infinity;
		for (const x of pts.get(`vm.${u}.cpu`) ?? []) if (x.at < f) f = x.at;
		if (Number.isFinite(f)) firstOf.push({ uuid: u, at: f });
	}
	return { rows, markers, down, alive, first: firstOf };
}

// ---------------------------------------------------------------------------------------------------
// The per-minute step.
// ---------------------------------------------------------------------------------------------------
/** The Arc words worth recording: a real answer about the agent. */
const ARC_KEEP = new Set(["Connected", "Disconnected", "Expired", "absent"]);
export type InvRead = { uuid: string; status: string; collected_at: string | null; arc: string | undefined };
export type StepDeps = {
	av: Availability;
	/** the plan records (broker planRecords) */
	plans: () => unknown[];
	/** the ops lock when held with a readable record, with its target VM NAMES (broker lockTargets); null otherwise */
	lock: () => LockLite;
	patchHeld: () => boolean;
	/** the hardware monitor's OPEN A1/A2 records with their uuid lists */
	hw: () => HwEpisodes;
	/** the host's start time (epoch ms) from the last good XO host read, or null */
	hostStart: () => number | null;
	/** the owner's re-class request file */
	marksFile: string;
	/** the inventory's stored reads (each VM's latest entry and its last good one) */
	inventory: () => InvRead[];
	/** the metrics store, for the one-off backfill (null: no backfill) */
	metrics: Pick<Metrics, "query" | "seriesNames" | "ok"> | null;
	log: (line: string) => void;
};
/**
 * The availability step. beat(at, held) runs every collector run (also while patch.lock is held, while XO cannot be read and
 * while an earlier run is still in flight): heartbeat, re-class requests, Arc reads, the backfill until it has run once.
 * availability(list, at) runs once per run that is not skipped as in flight, patch.lock held or not (owner's decision
 * 2026-12-12: a patch run's reboots are timed by their own ticks): the cause snapshot with this tick's list, then detection.
 * So the cause log is written at most once per run, and before detection on the same `at`. (`held` is still passed to
 * beat for the collector's interface; the step no longer needs it.)
 */
export function createAvailabilityStep(d: StepDeps) {
	let lastList: VmSeen[] = [];
	const applied = new Set<string>();
	const arcDone = new Map<string, number>(); // uuid -> collected_at already recorded
	let backfilled = false;
	const lastLog = new Map<string, number>();
	const note = (key: string, line: string) => {
		const t = Date.now(), prev = lastLog.get(key);
		if (prev !== undefined && t - prev < 3600e3) return;
		lastLog.set(key, t);
		try { d.log(clean(line, 240)); } catch { /* logging must not throw */ }
	};
	const snapshot = (at: number): Snapshot => {
		let plans: unknown[] = [], lock: LockLite = null, patch = false, hw: HwEpisodes = { a1: null, a2: null }, hostStart: number | null = null;
		try { plans = d.plans(); } catch (e) { note("plans", `availability: plans unreadable for the cause log: ${errText(e)}`); }
		try { lock = d.lock(); } catch (e) { note("lock", `availability: ops lock unreadable for the cause log: ${errText(e)}`); }
		try { patch = d.patchHeld(); } catch { patch = true; } // as the collector: when in doubt, a patch run
		try { hw = d.hw(); } catch (e) { note("hw", `availability: hardware records unreadable for the cause log: ${errText(e)}`); }
		try { hostStart = d.hostStart(); } catch { hostStart = null; }
		return buildSnapshot({ plans, lock, patch, list: lastList, hw, hostStart, at });
	};
	function arc() {
		let reads: InvRead[] = [];
		try { reads = d.inventory(); } catch (e) { note("inventory", `availability: inventory unreadable for Arc reads: ${errText(e)}`); return; }
		for (const r of reads) {
			try {
				// Only a real read: a skipped, halted or unreachable VM's entry says "unknown" and proves nothing about Arc.
				// "unknown" (the Arc read itself failed) proves nothing either (fix round 1): not recorded, so one failed read of a
				// Connected guest cannot open a 6-12 h "not Connected" gap in the ledger.
				if (!r || r.status !== "ok" || typeof r.arc !== "string" || !ARC_KEEP.has(r.arc)) continue;
				const uuid = lc(r.uuid), at = Date.parse(String(r.collected_at));
				if (!UUID_RE.test(uuid) || !Number.isFinite(at) || arcDone.get(uuid) === at) continue;
				// One read per VM per collection, also across broker restarts (the store already holds it).
				if (!d.av.arcReads(at, at).some((x) => x.uuid === uuid)) d.av.recordArc(uuid, at, r.arc);
				arcDone.set(uuid, at);
			} catch (e) { note("arc", `availability: Arc read not recorded: ${errText(e)}`); }
		}
	}
	function backfill(at: number) {
		if (backfilled || !d.metrics) return;
		if (d.av.backfillDone()) { backfilled = true; return; }
		const inp = backfillInputs(d.metrics, at);
		if (!inp) { note("backfill", "availability: backfill waits (the metrics store could not be read completely); it tries again next minute"); return; }
		const n = d.av.backfill(inp.rows, inp.markers, inp.alive, inp.first);
		if (d.av.backfillDone()) {
			backfilled = true;
			d.log(`availability: backfill done: ${n} outage(s) written from the metrics store (marked backfill, probably); ${inp.down.length} broker-down span(s) recorded as not watched`);
		}
	}
	return {
		beat(at: number, held: boolean) {
			try { d.av.heartbeat(at); } catch (e) { note("heartbeat", `availability: heartbeat failed: ${errText(e)}`); }
			try {
				const r = ingestMarks(d.marksFile, d.av, applied);
				for (const l of r.lines) d.log(clean(l, 240)); // one line per request, each once
				if (r.fault) note("marks-fault", r.fault);    // a refused or unreadable file: at most hourly
			} catch (e) { note("marks", `availability: re-class requests not read: ${errText(e)}`); }
			arc();
			try { backfill(at); } catch (e) { note("backfill-x", `availability: backfill failed: ${errText(e)}`); }
			void held; // the cause snapshot is logged by availability(), which runs while held too (owner's decision 2026-12-12)
		},
		availability(list: VmSeen[] | null, at: number) {
			if (Array.isArray(list) && list.length > 0) lastList = list;
			try { d.av.logCauses(at, snapshot(at)); } catch (e) { note("causes", `availability: cause log failed: ${errText(e)}`); }
			try { d.av.observe(Array.isArray(list) && list.length > 0 ? list : null, at); } catch (e) { note("observe", `availability: detection failed: ${errText(e)}`); }
		},
		/** the last readable VM list (routes fall back to it while XO cannot be read) */
		lastList: () => lastList,
	};
}

// ---------------------------------------------------------------------------------------------------
// Routes.
// ---------------------------------------------------------------------------------------------------
/** A bad query (HTTP status and message; the broker turns it into a VerbError). */
export class AvailabilityQueryError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
export const MAX_ROUTE_OUTAGES = 500;
export const BADGE_MS = 24 * 3600e3;
/** The names may take at most this long to read; then the route falls back to the last good list, then to uuids. */
export const AV_NAMES_TIMEOUT_MS = 3_000;
export type RouteDeps = {
	av: Availability | null; off: boolean;
	/** the current VM list (uuid, name, tags); throws or times out when XO cannot be read */
	list: () => Promise<{ uuid: string; name: string; tags?: string[] }[]>;
	/** the last good list the step saw (used when `list` fails) */
	fallback?: () => VmSeen[];
	now?: () => number;
	/** local HH:MM of a time (the badge); injectable for the self-test */
	hhmm?: (ms: number) => string;
	timeoutMs?: number;
};
const pad = (n: number) => String(n).padStart(2, "0");
export const localHhmm = (ms: number) => { const t = new Date(ms); return `${pad(t.getHours())}:${pad(t.getMinutes())}`; };
const clsOf = (o: Outage): CauseClass => o.mark?.cls ?? o.cause.cls;
const mins = (ms: number) => Math.max(1, Math.round(ms / MIN));
/** The fleet badge: "down <N> min, <class>" while open; "back since <HH:MM>, down <N> min, <class>" for 24 h after it
 *  closed (local time); else null. N is whole minutes, at least 1. */
export function badgeOf(open: Outage | null, last: Outage | null, now: number, hhmm: (ms: number) => string = localHhmm): string | null {
	if (open) return `down ${mins(now - open.start)} min, ${clsOf(open)}`;
	if (last && last.end !== null && now - last.end <= BADGE_MS) return `back since ${hhmm(last.end)}, down ${mins(last.end - last.start)} min, ${clsOf(last)}`;
	return null;
}
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error("no answer in time")), ms);
		p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
	});
}
/** The VM list for labels and name look-ups: the current one, else the step's last good one, else null (labels are uuids). */
async function namesOf(d: RouteDeps): Promise<{ uuid: string; name: string; sandbox: boolean }[] | null> {
	try {
		const l = await within(Promise.resolve().then(() => d.list()), d.timeoutMs ?? AV_NAMES_TIMEOUT_MS);
		// Roadmap 2.7: a restore-test copy keeps no history either (availability.ts drops it): it counts as a sandbox here, so the
		// route never lists it as a guest and vm=<copy name> is a 404 (Task 1 left this to Task 3).
		if (Array.isArray(l) && l.length > 0) return l.map((v) => ({ uuid: lc(v.uuid), name: String(v.name), sandbox: isSandbox(v.tags) || isRestoreCopy(v.tags) }));
	} catch { /* fall back */ }
	const f = d.fallback?.() ?? [];
	return f.length ? f.map((v) => ({ uuid: lc(v.uuid), name: typeof v.name === "string" ? v.name : lc(v.uuid), sandbox: isSandbox(v.tags) || isRestoreCopy(v.tags) })) : null;
}
/** vm=<uuid|name>: a uuid as it is; a name through the CURRENT list only (a new VM with an old name is that new VM). */
function vmParam(q: URLSearchParams, list: { uuid: string; name: string; sandbox: boolean }[] | null): string | undefined {
	const v = q.get("vm");
	if (v === null || v === "") return undefined;
	if (v.length > 200) throw new AvailabilityQueryError(400, "vm must be a VM uuid or name");
	if (UUID_RE.test(lc(v))) return lc(v);
	const hit = (list ?? []).filter((x) => x.name === v && !x.sandbox);
	if (hit.length === 1) return hit[0].uuid;
	if (hit.length > 1) throw new AvailabilityQueryError(409, `more than one VM is called ${clean(v, 80)}: ask by uuid`);
	throw new AvailabilityQueryError(404, list ? `no VM called ${clean(v, 80)} (sandboxes keep no history)` : `no VM called ${clean(v, 80)} could be found (the VM list cannot be read now: ask by uuid)`);
}
function range(q: URLSearchParams, now: number, dflt: number): { from: number; to: number } {
	const t = (k: string, def: number) => { const v = q.get(k); if (v === null || v === "") return def; if (!ISO_8601.test(v) || !Number.isFinite(Date.parse(v))) throw new AvailabilityQueryError(400, `${k} must be an ISO-8601 time with a zone`); return Date.parse(v); };
	const to = t("to", now), from = t("from", to - dflt);
	return from <= to ? { from, to } : { from: to, to: from };
}

/** GET /v1/availability?vm=<uuid|name>&days=7|30. */
export async function availabilityView(q: URLSearchParams, d: RouteDeps) {
	if (d.off || !d.av || !d.av.ok()) return { error: AV_UNAVAILABLE };
	const av = d.av, now = (d.now ?? Date.now)();
	const dq = q.get("days");
	if (dq !== null && dq !== "7" && dq !== "30") throw new AvailabilityQueryError(400, "days must be 7 or 30");
	const days: 7 | 30 = dq === "30" ? 30 : 7;
	const list = await namesOf(d);
	const one = vmParam(q, list);
	const nameOf = new Map((list ?? []).map((v) => [v.uuid, v.name]));
	let uuids: string[];
	if (one) uuids = [one];
	else if (list) uuids = list.filter((v) => !v.sandbox && UUID_RE.test(v.uuid)).map((v) => v.uuid);
	else uuids = [...new Set(av.outages({ from: now - days * D, to: now }).map((o) => o.uuid))]; // no list at all: the VMs with outages
	const vms = uuids.map((uuid) => {
		const outs = av.outages({ from: now - days * D, to: now, uuid });
		const open = outs.find((o) => o.end === null) ?? null;
		const last = outs.find((o) => o.end !== null) ?? null;
		return { uuid, name: nameOf.get(uuid) ?? uuid, figures: av.figures(uuid, days, now), open, last, badge: badgeOf(open, last, now, d.hhmm) };
	});
	return { vms };
}
/** GET /v1/availability/outages?from=ISO&to=ISO&vm= : newest first, at most 500, each labelled by its uuid's current name. */
export async function outagesView(q: URLSearchParams, d: RouteDeps) {
	if (d.off || !d.av || !d.av.ok()) return { error: AV_UNAVAILABLE };
	const now = (d.now ?? Date.now)();
	const { from, to } = range(q, now, 30 * D);
	const list = await namesOf(d);
	const uuid = vmParam(q, list);
	const nameOf = new Map((list ?? []).map((v) => [v.uuid, v.name]));
	const outs = d.av.outages({ from, to, ...(uuid ? { uuid } : {}) }).slice(0, MAX_ROUTE_OUTAGES);
	return { outages: outs.map((o) => ({ ...o, name: nameOf.get(o.uuid) ?? o.uuid })) };
}

export type ArcRow = { vm: string; uuid: string; from: string; to: string; minutes: number; cls: CauseClass; cause: string; source: "outage" | "backfill" | "arc-disconnected" };
/** Arc reads looked at before the asked range, to find the last Connected read that bounds an interval (and which VMs are
 *  Arc guests). LIMIT: an interval that began more than this before `from` starts at its first not-Connected read in reach. */
export const ARC_LOOKBACK_MS = 30 * D;
/** The Arc gap ledger rows for [from, to] (pure). Arc guests: VMs whose latest read (up to `now`) is not "absent". Rows:
 *  every outage of an Arc guest overlapping the range, and every not-Connected interval (from the last read that saw
 *  Connected, or the first read that did not when there is none, to the next read that saw Connected; `to` empty while still
 *  not Connected) overlapping it. Ordered by start, oldest first (as Sentinel's heartbeat table is read). */
export function arcGapRows(reads: { uuid: string; at: number; status: string }[], outages: Outage[], from: number, to: number, now: number, nameOf: (u: string) => string): ArcRow[] {
	const by = new Map<string, { at: number; status: string }[]>();
	// An "unknown" read (stored before fix round 1, or by any other path) is not evidence either way: left out.
	for (const r of [...reads].filter((x) => ARC_KEEP.has(x.status)).sort((a, b) => a.at - b.at)) { const l = by.get(r.uuid) ?? []; l.push(r); by.set(r.uuid, l); }
	const guests = new Set([...by].filter(([, l]) => l.length > 0 && l[l.length - 1].status !== "absent").map(([u]) => u));
	const iso = (ms: number) => new Date(ms).toISOString();
	const rows: (ArcRow & { s: number })[] = [];
	for (const o of outages) {
		if (!guests.has(o.uuid)) continue;
		const e = o.end ?? now;
		rows.push({ s: o.start, vm: nameOf(o.uuid), uuid: o.uuid, from: iso(o.start), to: o.end === null ? "" : iso(o.end), minutes: Math.round((e - o.start) / MIN),
			cls: clsOf(o), cause: clean(o.mark ? `${o.cause.text} (re-classed by the owner: ${o.mark.why})` : o.cause.text, 200), source: o.source === "backfill" ? "backfill" : "outage" });
	}
	for (const u of guests) {
		const l = by.get(u)!.filter((r) => r.status !== "absent");
		let start: number | null = null, seenNot: string[] = [], lastConnected: number | null = null;
		const push = (endAt: number | null) => {
			const s = start!, e = endAt ?? now;
			if (s <= to && e >= from) {
				const counts = [...new Set(seenNot)].map((w) => `${w} x${seenNot.filter((x) => x === w).length}`).join(", ");
				rows.push({ s, vm: nameOf(u), uuid: u, from: iso(s), to: endAt === null ? "" : iso(endAt), minutes: Math.round((e - s) / MIN), cls: "unexplained",
					cause: clean(`Arc agent not Connected (${counts}); bounds are the inventory reads around it`, 200), source: "arc-disconnected" });
			}
		};
		for (const r of l) {
			if (r.status === "Connected") {
				if (start !== null) { push(r.at); start = null; seenNot = []; }
				lastConnected = r.at;
			} else {
				if (start === null) start = lastConnected ?? r.at;
				seenNot.push(r.status);
			}
		}
		if (start !== null) push(null);
	}
	return rows.sort((a, b) => a.s - b.s || a.uuid.localeCompare(b.uuid)).map(({ s: _s, ...r }) => r);
}
const CSV_COLUMNS: (keyof ArcRow)[] = ["vm", "uuid", "from", "to", "minutes", "cls", "cause", "source"];
/** One CSV field: quoted when it holds a comma, quote or line break; a leading = + - @ (a spreadsheet formula) is neutralised
 *  with an apostrophe. */
function csvField(v: unknown): string {
	let s = String(v ?? "").replace(/[\r\n]+/g, " ");
	if (/^[=+\-@\t]/.test(s)) s = `'${s}`;
	return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function arcCsv(rows: ArcRow[]): string {
	return [CSV_COLUMNS.join(","), ...rows.map((r) => CSV_COLUMNS.map((k) => csvField(r[k])).join(","))].join("\n") + "\n";
}
/** GET /v1/availability/arc-gaps?from=ISO&to=ISO&format=json|csv. CSV travels inside the JSON answer ({format, csv}), so it
 *  passes the broker's reply scrubbing like every other answer; the CLI prints the text. */
export async function arcGapsView(q: URLSearchParams, d: RouteDeps) {
	if (d.off || !d.av || !d.av.ok()) return { error: AV_UNAVAILABLE };
	const fmt = q.get("format") ?? "json";
	if (fmt !== "json" && fmt !== "csv") throw new AvailabilityQueryError(400, "format must be json or csv");
	const now = (d.now ?? Date.now)();
	const { from, to } = range(q, now, 30 * D);
	const list = await namesOf(d);
	const nameOf = new Map((list ?? []).map((v) => [v.uuid, v.name]));
	const reads = d.av.arcReads(Math.min(from, now) - ARC_LOOKBACK_MS, Math.max(to, now));
	const rows = arcGapRows(reads, d.av.outages({ from, to }), from, to, now, (u) => nameOf.get(u) ?? u);
	return fmt === "csv" ? { format: "csv", csv: arcCsv(rows) } : { rows };
}
