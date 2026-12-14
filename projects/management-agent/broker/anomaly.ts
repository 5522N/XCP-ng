// anomaly.ts: "what is unusual" for the daily/weekly digest (spec "Ambitions" 1, roadmap 2.4/2.8). Pure maths: no I/O, no
// clock, no import from broker.ts (importing that starts a live broker). The caller (metrics-wire.ts capacityView) reads the
// hourly tier of metrics.db and hands plain hourly points in.
//
// Method: each series is compared hour by hour with ITS OWN baseline at the SAME HOUR OF DAY over the 30 days before the
// judged window (a backup at 02:00 every night is normal at 02:00, not at 14:00). The baseline is robust: median and MAD
// (median absolute deviation), so a few earlier incidents inside the 30 days do not widen "normal" the way a standard
// deviation would.
//   z = (value - median) / max(1.4826 x MAD, floor)
// Ruling L (2026-12-12): the standard robust z-score, where 1.4826 x MAD estimates the standard deviation for normal noise,
// so |z| >= 3 means about 3 standard deviations (+5 MAD is z 3.4, listed; +4 MAD is z 2.7, not). The plain-MAD form first
// built listed a pure-noise series in 25-33 % of 24 h windows; the self-test now bounds that at 10 % (seeded noise).
// Judgement calls the owner's controller confirmed (Task 6a, concern 2): the floors below; at least 7 same-hour days of
// baseline; the hour of day in local time; and the thermal margin (capacity.ts) leaving out hw.ctrl (ssacli: no iLO limit)
// and hw.pcizone.max (the highest of several zones: no one limit is its own).
// Limits worth knowing:
//  - The floor (scaleFloor) stops a series whose MAD is 0 or tiny (integer iLO temperatures, an idle disk at night) from
//    dividing by zero or listing a trivial wobble as z = 1000. The floors are judgement calls, named below.
//  - A same-hour baseline needs at least MIN_BASELINE samples (a week); until then the series is not scored at all, so the
//    first week after deploy says "not enough history" rather than "nothing unusual".
//  - "Consecutive" means adjacent hour INDICES with the same direction: a missing hour breaks a run.
//  - Runs are followed from LOOKBACK_HOURS before the window, so a departure that straddles the window start (08:00-10:00
//    across the 09:00 digest) is one run with its real start, not one hour in each digest. A run must reach into the window
//    to be listed (one that ended before it belonged to the earlier digest). The baseline ends where the lookback starts.
//    A run that already stands at the scan's first hour began earlier than can be seen: it is flagged since_clamped.
//  - unusual() lists one entry per series (its strongest run), the top TOP of all series by |z|. runs() (Explain this, roadmap
//    3.6) lists EVERY run of every series instead, with its end, for the console's bands; unusual() is built on it.
import type { Series } from "./capacity.ts";

const H = 3600e3;
const DAY = 86400e3;
export const BASELINE_DAYS = 30;
export const Z_MIN = 3;
export const RUN_MIN = 2;
export const MIN_BASELINE = 7;
export const TOP = 3;
/** MAD -> standard deviation for normal data (Ruling L: the standard robust z-score). */
export const MAD_TO_SD = 1.4826;
/** Hours before the window in which a run may have started (its `since` is exact up to this far back). */
export const LOOKBACK_HOURS = 24;

/** since_clamped (review Important 1): the run already stood at the scan's first hour (LOOKBACK_HOURS before the window),
 *  so it began earlier than `since` says: `since` is the earliest hour seen and `hours` means "at least". */
export type Unusual = { series: string; label: string; z: number; since: number; direction: "up" | "down"; hours: number; since_clamped?: true };
export type UnusualInput = {
	/** hourly points (one per hour, at the hour's start as metrics.ts returns the hourly tier); label is the broker's, never guest text */
	series: { name: string; label: string; points: Series }[];
	/** the judged window: hours [ceil(from/H), floor(to/H)); runs are followed from LOOKBACK_HOURS before it, and the baseline
	 *  is the BASELINE_DAYS before that */
	from: number; to: number;
	/** hour of day of an epoch ms; default local time (the broker's TZ), so "same hour" follows the owner's day */
	hourOf?: (at: number) => number;
};

/**
 * The smallest scale (1.4826 x MAD) a series is judged with, in its own unit. Judgement calls (recorded in the Task 6a report):
 * temperatures 1 C (the iLO reads whole degrees), CPU 2 percentage points, memory 64 MiB, disk and network 512 KiB/s
 * (so z >= 3 needs a sustained 1.5 MiB/s above the usual at that hour). Anything else 1 unit.
 */
export function scaleFloor(name: string): number {
	if (name.startsWith("hw.")) return 1;
	if (name.endsWith(".cpu")) return 2;
	if (name.endsWith(".mem_used_mib")) return 64;
	if (name.endsWith("_bps")) return 512 * 1024;
	return 1;
}

/** Median of a non-empty list (mean of the middle two for an even count). */
function median(xs: number[]): number {
	const s = [...xs].sort((a, b) => a - b), n = s.length;
	return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** One run of consecutive hours with the same direction at |z| >= Z_MIN, reaching into the window. `until` is the END (ms,
 *  exclusive) of its last hour: the run covers [since, until). Same fields as Unusual otherwise. */
export type UnusualRun = { series: string; label: string; since: number; until: number; direction: "up" | "down"; z: number; hours: number; since_clamped?: true };

/** Every run of one series in the window, in time order; `scored` says whether any hour had a usable baseline. */
function scan(name: string, label: string, points: Series, hStart: number, hEnd: number, hourOf: (at: number) => number): { found: UnusualRun[]; scored: boolean } {
	const floor = scaleFloor(name);
	const hScan = hStart - LOOKBACK_HOURS;
	const baseFrom = hScan * H - BASELINE_DAYS * DAY;
	// Same-hour baselines: hour of day -> values in the 30 days before the lookback (the followed hours are never in it).
	const byHour = new Map<number, number[]>();
	const judged = new Map<number, number>(); // hour index -> value
	for (const p of points) {
		if (!p || !Number.isFinite(p.at) || !Number.isFinite(p.value)) continue;
		if (p.at >= baseFrom && p.at < hScan * H) {
			const k = hourOf(p.at), a = byHour.get(k) ?? [];
			a.push(p.value); byHour.set(k, a);
		} else if (p.at >= hScan * H && p.at < hEnd * H) judged.set(Math.floor(p.at / H), p.value);
	}
	const stats = new Map<number, { med: number; scale: number }>();
	for (const [k, vs] of byHour) {
		if (vs.length < MIN_BASELINE) continue;
		const med = median(vs);
		stats.set(k, { med, scale: Math.max(MAD_TO_SD * median(vs.map((v) => Math.abs(v - med))), floor) });
	}
	let scored = false;
	const found: UnusualRun[] = [];
	let cur: { start: number; last: number; dir: 1 | -1; peak: number } | null = null;
	const close = () => {
		// Listed only when long enough AND reaching into the window (a run wholly in the lookback was the earlier digest's).
		if (cur && cur.last - cur.start + 1 >= RUN_MIN && cur.last >= hStart)
			found.push({ series: name, label, z: Math.round(cur.peak * 10) / 10, since: cur.start * H, until: (cur.last + 1) * H, direction: cur.dir > 0 ? "up" : "down", hours: cur.last - cur.start + 1,
				...(cur.start === hScan ? { since_clamped: true as const } : {}) });
		cur = null;
	};
	for (let h = hScan; h < hEnd; h++) {
		const v = judged.get(h), st = stats.get(hourOf(h * H));
		if (v === undefined || !st) { close(); continue; }
		if (h >= hStart) scored = true;
		const z = (v - st.med) / st.scale; // scale >= floor > 0: never a division by zero
		const dir: 1 | -1 = z > 0 ? 1 : -1;
		if (Math.abs(z) < Z_MIN) { close(); continue; }
		if (cur && cur.dir === dir && cur.last === h - 1) { cur.last = h; if (Math.abs(z) > Math.abs(cur.peak)) cur.peak = z; }
		else { close(); cur = { start: h, last: h, dir, peak: z }; }
	}
	close();
	return { found, scored };
}

/**
 * Every unusual run overlapping the window, per series (input order, then time order), with `until` the end of the run's last
 * hour. `scored` names the series that had a usable baseline for at least one judged hour (absent = "not enough history", not
 * "nothing unusual"); `hours` is the number of complete hours judged. Same maths and constants as unusual(), no new threshold.
 */
export function runs(input: UnusualInput): { runs: UnusualRun[]; scored: string[]; hours: number } {
	const g = scanAll(input);
	return { runs: g.groups.flatMap((x) => x.found), scored: g.groups.filter((x) => x.scored).map((x) => x.name), hours: g.hours };
}

/** Scan every input series once, keeping one group per input series (so a repeated name is still scanned, and judged, twice). */
function scanAll(input: UnusualInput): { groups: { name: string; found: UnusualRun[]; scored: boolean }[]; hours: number } {
	const hourOf = input.hourOf ?? ((at: number) => new Date(at).getHours());
	const hStart = Math.ceil(input.from / H), hEnd = Math.floor(input.to / H);
	// hours = complete hours judged; 0 (a "since" window under an hour) is its own reason, not "not enough history".
	if (!(hEnd > hStart)) return { groups: [], hours: 0 };
	return { groups: (input.series ?? []).map((s) => ({ name: s.name, ...scan(s.name, s.label, s.points ?? [], hStart, hEnd, hourOf) })), hours: hEnd - hStart };
}

/**
 * The top TOP departures from normal in the window, strongest first: each series' strongest run (the earliest wins a tie
 * inside a series), over runs(). `scored` counts the series that had a usable baseline for at least one judged hour: 0 means
 * "not enough history", not "nothing unusual". `hours` is the number of complete hours judged.
 */
export function unusual(input: UnusualInput): { list: Unusual[]; scored: number; hours: number } {
	const g = scanAll(input);
	const found: Unusual[] = [];
	for (const x of g.groups) {
		let best: UnusualRun | null = null;
		for (const u of x.found) if (!best || Math.abs(u.z) > Math.abs(best.z)) best = u; // strict: the earliest wins a tie
		if (best) { const { until: _until, ...u } = best; found.push(u); }
	}
	// Ties: the later start first (the fresher departure is the one to read about).
	found.sort((a, b) => Math.abs(b.z) - Math.abs(a.z) || b.since - a.since);
	return { list: found.slice(0, TOP), scored: g.groups.filter((x) => x.scored).length, hours: g.hours };
}

// ---- per-local-day judging (Explain this, final fix wave C1; overturns the spec's Ruling J) ---------------------------------
// The earlier route re-ran runs() over whatever window it was asked for, and the agent asked for a fixed 30 days to name a
// stretch. Because runs() anchors its baseline to the START of the judged window, a 30-day scan judged today against readings
// 31-61 days old: a different detector from the 6 h and 48 h views (a spike over 12 days of history was missed; a slow drift
// listed as unusual for days). Now every caller judges fixed LOCAL DAYS: each day (00:00-24:00 local) is one runs() call, so it
// is judged against the 30 days before its own look-back (the same maths, constants, floors, minimum baseline and look-back as
// runs()), and a day is judged the same way whichever view asks for it. Runs from different days are merged by (series,
// direction, since), keeping the one that reaches latest: the look-back carries a run's true start across ONE day edge, so a
// run that crosses midnight is one run. Limits: a run longer than the look-back plus a day is cut into overlapping pieces
// (the later day sees it from its look-back's first hour, flagged since_clamped); each piece is a stable key of its own.

/** The most local days one request judges (a 30-day view plus the day it starts in). */
export const DAYS_MAX = 31;

/** Local midnight at or before `at` (the broker's TZ), the default day boundary. */
export function localDayStart(at: number): number {
	const d = new Date(at);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

/**
 * The local days a window [from, to) overlaps, judged up to the last complete hour before `now`: each as [start, end) with
 * `end` the day's end or that hour, whichever is first. At most DAYS_MAX (the NEWEST are kept). A day with no complete hour
 * yet is left out. `dayStartOf` maps a time to its day's start (default local midnight); a day's end is the next day's start
 * (found from 30 h on, so a 23 h or 25 h day at a clock change is still one day).
 */
export function judgedDays(from: number, to: number, now: number, dayStartOf: (at: number) => number = localDayStart): [number, number][] {
	const cap = Math.floor(now / H) * H;
	const end = Math.min(to, cap);
	if (!Number.isFinite(from) || !Number.isFinite(end) || !(end > from)) return [];
	const days: [number, number][] = [];
	// A long request (the chart's 400 days) starts its walk a little over DAYS_MAX days before its end: only those are kept.
	for (let ds = dayStartOf(Math.max(from, end - (DAYS_MAX + 2) * DAY)), guard = 0; ds < end && guard < DAYS_MAX + 4; guard++) {
		const next = dayStartOf(ds + 30 * H);
		const de = Math.min(next, cap);
		if (Math.floor(de / H) > Math.ceil(ds / H)) days.push([ds, de]);
		ds = next;
	}
	return days.slice(-DAYS_MAX);
}

/**
 * Every unusual run overlapping [from, to), judged per local day (see above). `hours` counts the complete hours judged, and
 * `from`/`to` are the first judged day's start and the last judged hour's end (what was judged, not what was asked);
 * `readFrom` is the earliest hour any day's baseline reads (callers read the hourly tier from there). `scored` names the
 * series with a usable baseline on at least one judged day. Runs: input order of series, then time order.
 */
export function dayRuns(input: UnusualInput & { now: number; dayStartOf?: (at: number) => number }): { runs: UnusualRun[]; scored: string[]; hours: number; from: number; to: number } {
	const days = judgedDays(input.from, input.to, input.now, input.dayStartOf);
	if (!days.length) return { runs: [], scored: [], hours: 0, from: input.from, to: input.from };
	const merged = new Map<string, UnusualRun>();
	const scored = new Set<string>();
	let hours = 0;
	for (const [ds, de] of days) {
		const r = runs({ series: input.series, from: ds, to: de, hourOf: input.hourOf });
		hours += r.hours;
		for (const n of r.scored) scored.add(n);
		for (const x of r.runs) {
			const k = `${x.series}|${x.direction}|${x.since}`, old = merged.get(k);
			if (!old || x.until > old.until) merged.set(k, x);
		}
	}
	const order = new Map((input.series ?? []).map((s, i) => [s.name, i] as const));
	const list = [...merged.values()].filter((x) => x.until > input.from && x.since < input.to)
		.sort((a, b) => (order.get(a.series) ?? 0) - (order.get(b.series) ?? 0) || a.since - b.since);
	return { runs: list, scored: (input.series ?? []).map((s) => s.name).filter((n, i, a) => scored.has(n) && a.indexOf(n) === i), hours, from: Math.ceil(days[0][0] / H) * H, to: Math.floor(days[days.length - 1][1] / H) * H };
}

/** The earliest time a per-day judgement of these days reads (the first day's look-back and its 30-day baseline). */
export function dayReadFrom(days: [number, number][]): number {
	return days.length ? Math.ceil(days[0][0] / H) * H - LOOKBACK_HOURS * H - BASELINE_DAYS * DAY : NaN;
}

/** unusual()'s choice over runs already found (the digest's top departures, judged per day): each series' strongest run (the
 *  earliest wins a tie), then the TOP strongest, the later start first on a tie. */
export function topOfRuns(list: UnusualRun[]): Unusual[] {
	const best = new Map<string, UnusualRun>();
	for (const u of list) { const b = best.get(u.series); if (!b || Math.abs(u.z) > Math.abs(b.z) || (Math.abs(u.z) === Math.abs(b.z) && u.since < b.since)) best.set(u.series, u); }
	const found = [...best.values()].map(({ until: _until, ...u }) => u as Unusual);
	found.sort((a, b) => Math.abs(b.z) - Math.abs(a.z) || b.since - a.since);
	return found.slice(0, TOP);
}
