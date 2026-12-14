// speed.ts: the agent's speed as numbers (Wave 1.6): one view of Scheduler.stats for the `self` duty's summary, the
// agent_speed tool and agent_status over MCP, and the rule that raises the "owner p90 doubled" alert.
//
// Only numbers and class names leave here: no conversation names, prompt text or call ids (the scheduler's records hold
// none either). Units: the scheduler works in ms; the view is in seconds (one decimal) and null where a class had no
// calls, because Scheduler.stats gives 0 for an empty set and "0 s" would read as "instant".
//
// Baseline (ruling for task 5): the `self` duty's state keeps one owner p90 per calendar day (local time of the container),
// the last SPEED_DAYS days, and only a day with at least SPEED_MIN_CALLS owner calls is kept, so a quiet day cannot drag
// the baseline down. The alert compares the last 24 hours' owner p90 with the median of the stored days before today.
// Limits: the scheduler keeps its records in memory (the newest KEEP), so a long-running day is judged from what is
// still there; the stored daily values survive restarts, the 24 h figure does not.
import type { CallClass, Scheduler } from "./scheduler.ts";

export const SPEED_DAYS = 7;
export const SPEED_MIN_CALLS = 10;
/** Days of baseline needed before the alert can fire. */
export const SPEED_MIN_BASELINE_DAYS = 3;
export const SPEED_ALERT_RATIO = 2;
export const SPEED_RECOVER_RATIO = 1.5;
const DAY_MS = 86_400_000;

export type SpeedClass = { n: number; p50_s: number | null; p90_s: number | null };
export type SpeedView = { window_hours: 24; owner: SpeedClass; triage: SpeedClass; background: SpeedClass; uncached_p50_tokens: number | null; owner_wait_p90_s: number | null;
	queue: Record<CallClass, number>; errors: number };
export type SpeedDay = { day: string; p90: number; n: number };
/** The part of the self duty's state this module owns. */
export type SpeedState = { speedDays?: SpeedDay[]; speedAlert?: boolean;
	/** epoch ms the standing alert was last confirmed (raised, or seen with >= SPEED_MIN_CALLS owner calls in 24 h) */ speedConfirmed?: number };
/** A standing alert with fewer than SPEED_MIN_CALLS owner calls in 24 h for this long is cleared (no data, not recovery). */
export const SPEED_STALE_MS = 48 * 3_600_000;

const sec = (ms: number, n: number): number | null => (n > 0 ? Math.round(ms / 100) / 10 : null);

/** The scheduler's last 24 hours as a view of numbers. */
export function speedView(s: Scheduler, nowMs: number): SpeedView {
	const st = s.stats(nowMs - DAY_MS);
	const cls = (c: CallClass): SpeedClass => ({ n: st.n[c], p50_s: sec(st.p50[c], st.n[c]), p90_s: sec(st.p90[c], st.n[c]) });
	// Roadmap 3.6: explain calls count as calls (uncached figure); they have no row of their own in this view.
	const calls = st.n.owner + st.n.triage + (st.n.explain ?? 0) + st.n.background;
	return { window_hours: 24, owner: cls("owner"), triage: cls("triage"), background: cls("background"),
		uncached_p50_tokens: calls > 0 && st.uncachedP50 > 0 ? Math.round(st.uncachedP50) : null, owner_wait_p90_s: sec(st.waitP90Owner, st.n.owner),
		queue: s.queueDepth(), errors: st.errors };
}

const fmt = (v: number | null) => (v === null ? "no calls" : `${v} s`);
/** "owner p50 <n> s, p90 <n> s; triage p50 <n> s; uncached p50 <n>k; queue <n>" ("no calls" where a class had none). */
export function speedLine(v: SpeedView): string {
	const owner = v.owner.n ? `owner p50 ${fmt(v.owner.p50_s)}, p90 ${fmt(v.owner.p90_s)}` : "owner no calls";
	const triage = v.triage.n ? `triage p50 ${fmt(v.triage.p50_s)}` : "triage no calls";
	const unc = v.uncached_p50_tokens === null ? (v.owner.n + v.triage.n + v.background.n > 0 ? "uncached p50 no data" : "uncached p50 no calls") : `uncached p50 ${(v.uncached_p50_tokens / 1000).toFixed(1)}k`;
	return `${owner}; ${triage}; ${unc}; queue ${v.queue.owner + v.queue.triage + (v.queue.explain ?? 0) + v.queue.background}`;
}

/** Local calendar day key (container time). */
export function dayKey(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const localMidnight = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const median = (xs: number[]) => { const a = [...xs].sort((p, q) => p - q); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
const fmtS = (ms: number) => String(Math.round(ms / 100) / 10);

export type SpeedStep = { line?: string; state: SpeedState; alerting: boolean;
	event?: { level: "alert"; text: string; subject: string } | { level: "recovered"; text: string; clears: { subject: string } } };

/** One hourly step of the self duty. Records today's owner p90 (if the day has enough calls), keeps the last SPEED_DAYS
 *  days before today plus today's provisional value, and decides the alert: raised when the last 24 h owner p90 is over
 *  twice the median of the stored earlier days (needs SPEED_MIN_BASELINE_DAYS of them and SPEED_MIN_CALLS owner calls in
 *  the 24 h); cleared when it is back under 1.5 times. With too few calls or days the previous verdict stands. */
export function speedStep(s: Scheduler | undefined, prev: SpeedState | undefined, nowMs: number): SpeedStep {
	const was = prev?.speedAlert === true;
	const keep: SpeedState = { speedDays: (prev?.speedDays ?? []).map((d) => ({ ...d })), speedAlert: was, ...(prev?.speedConfirmed !== undefined ? { speedConfirmed: prev.speedConfirmed } : {}) };
	if (!s) return { state: keep, alerting: was };
	let view: SpeedView, st24: ReturnType<Scheduler["stats"]>, today: ReturnType<Scheduler["stats"]>;
	try { view = speedView(s, nowMs); st24 = s.stats(nowMs - DAY_MS); today = s.stats(localMidnight(nowMs)); }
	catch { return { state: keep, alerting: was }; }
	const key = dayKey(nowMs);
	// Today's stored entry is replaced only by a live value built from MORE owner calls: after a restart the in-memory
	// window is short, and must neither erase the day nor overwrite it with a low-count p90.
	const stored = keep.speedDays!.find((d) => d.day === key);
	let days = keep.speedDays!.filter((d) => d.day !== key);
	if (today.n.owner >= SPEED_MIN_CALLS && today.n.owner >= (stored?.n ?? 0)) days.push({ day: key, p90: today.p90.owner, n: today.n.owner });
	else if (stored) days.push(stored);
	days = days.sort((a, b) => (a.day < b.day ? -1 : 1));
	// SPEED_DAYS full days before today, then today's provisional entry (not part of the baseline).
	const before = days.filter((d) => d.day !== key).slice(-SPEED_DAYS);
	const todayEntry = days.filter((d) => d.day === key);
	const state: SpeedState = { speedDays: [...before, ...todayEntry], speedAlert: was };
	const out: SpeedStep = { line: speedLine(view), state, alerting: was };
	// A standing alert needs fresh evidence: confirmed whenever the 24 h window has enough owner calls; with none for 48 h
	// it is cleared as stale (the text says so: this is not a recovery).
	if (was && st24.n.owner >= SPEED_MIN_CALLS) state.speedConfirmed = nowMs;
	else if (was) {
		const since = prev?.speedConfirmed ?? nowMs;
		state.speedConfirmed = since;
		if (nowMs - since >= SPEED_STALE_MS) {
			state.speedAlert = false; state.speedConfirmed = undefined; out.alerting = false;
			out.event = { level: "recovered", text: `self: the owner p90 alert cleared for lack of owner calls (under ${SPEED_MIN_CALLS} in 48 h), not because speed recovered`, clears: { subject: "speed" } };
			return out;
		}
	}
	if (before.length < SPEED_MIN_BASELINE_DAYS || st24.n.owner < SPEED_MIN_CALLS) return out;
	const base = median(before.map((d) => d.p90));
	if (!(base > 0)) return out;
	const ratio = st24.p90.owner / base;
	if (!was && ratio > SPEED_ALERT_RATIO) {
		state.speedAlert = true; state.speedConfirmed = nowMs; out.alerting = true;
		out.event = { level: "alert", text: `self: owner p90 ${fmtS(st24.p90.owner)} s is more than twice the 7-day baseline ${fmtS(base)} s`, subject: "speed" };
	} else if (was && ratio < SPEED_RECOVER_RATIO) {
		state.speedAlert = false; state.speedConfirmed = undefined; out.alerting = false;
		out.event = { level: "recovered", text: `self: owner p90 ${fmtS(st24.p90.owner)} s is back under 1.5 times the 7-day baseline ${fmtS(base)} s`, clears: { subject: "speed" } };
	}
	return out;
}
