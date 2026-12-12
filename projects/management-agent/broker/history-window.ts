// history-window.ts: the optional time window of GET /v1/plans and GET /v1/log (daily/weekly digest, roadmap 2.4; spec
// ruling 5). Pure helpers, no I/O and no import from broker.ts (importing that starts a live broker), so the self-test
// (capacity-selftest.ts) drives them directly.
//
// Both routes answer exactly as before when neither `from` nor `to` is given. With a window they answer an object that also
// carries `truncated_before`: an ISO time when the answer does not reach back to `from` (the source starts later, or the
// cap kept only the newest items), else null. The digest then says "plans before <time> not kept" instead of implying that
// nothing happened earlier.
//
// Limits worth knowing:
//  - Plans are never deleted by the broker, so for plans truncated_before is set only by the cap. A plans folder that starts
//    after `from` cannot be told apart from "no plans then", so it is not reported.
//  - LOG.md stamps are LOCAL wall-clock times ("## YYYY-MM-DD" headings and "**HH:MM" entry starts, written by logmdEntry and
//    the scripts' `date`), read here in the broker's own time zone. In the hour the clocks go back an HH:MM is ambiguous: it is
//    read as the first of the two (Date's own rule); an entry can then sit up to an hour early in the window.
//  - An entry with no HH:MM is placed at its day's start (00:00 local); an entry before the first day heading has no time and
//    is left out of a window.

export class WindowError extends Error {}

/** Strict ISO-8601 (as metrics-wire.ts and agent/src/ui.ts): date, time to the minute, optional seconds and ms, a zone. */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
export const PLANS_WINDOW_CAP = 200;
export const LOG_WINDOW_CAP = 500;

/**
 * The window in `q`, or null when neither `from` nor `to` is given (the route then answers as before). `to` defaults to
 * `now`, `from` to `to - dfltSpanMs`. A value that is not strict ISO-8601, or a window that runs backwards, throws
 * WindowError (HTTP 400): unlike the metrics chart, a digest must never silently read a different period than it asked for.
 */
export function parseWindow(q: URLSearchParams, now: number, dfltSpanMs: number): { from: number; to: number } | null {
	const f = q.get("from"), t = q.get("to");
	if (f === null && t === null) return null;
	const time = (k: string, v: string | null, dflt: number) => {
		if (v === null) return dflt;
		const ms = ISO_8601.test(v) ? Date.parse(v) : NaN;
		if (!Number.isFinite(ms)) throw new WindowError(`${k} must be an ISO-8601 time with a zone, e.g. 2026-12-12T09:00:00Z`);
		return ms;
	};
	const to = time("to", t, now);
	const from = time("from", f, to - dfltSpanMs);
	if (from > to) throw new WindowError("from must not be after to");
	return { from, to };
}

type PlanLike = { created?: unknown; status?: unknown; decision?: { at?: unknown } | null; job?: { started?: unknown; finished?: unknown } | null };
/** Plan states that are still open: such a plan touches every moment from its creation until it settles. */
const OPEN = new Set(["pending", "approved", "executing", "resuming"]);
const ms = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN);

/**
 * The plans that touch [from, to]: created, decided, started or finished inside it, or still open and created by `to`
 * (a cycle that began before the window and is still running belongs in the digest). Newest created first, at most `cap`;
 * when the cap cuts, truncated_before is the creation time of the oldest plan kept.
 */
export function plansInWindow<T extends PlanLike>(plans: T[], from: number, to: number, _now: number, cap = PLANS_WINDOW_CAP): { plans: T[]; truncated_before: string | null } {
	const inW = (x: number) => Number.isFinite(x) && x >= from && x <= to;
	const hit = plans.filter((p) => {
		const c = ms(p.created);
		if ([c, ms(p.decision?.at), ms(p.job?.started), ms(p.job?.finished)].some(inW)) return true;
		return OPEN.has(String(p.status)) && Number.isFinite(c) && c <= to;
	}).sort((a, b) => String(b.created).localeCompare(String(a.created)));
	if (hit.length <= cap) return { plans: hit, truncated_before: null };
	const kept = hit.slice(0, Math.max(0, cap));
	const oldest = kept.length ? ms(kept[kept.length - 1].created) : NaN;
	return { plans: kept, truncated_before: Number.isFinite(oldest) ? new Date(oldest).toISOString() : new Date(to).toISOString() };
}

/** An entry's local time: its day heading plus the "**HH:MM" it starts with (00:00 without one); NaN with no dated heading. */
function entryTime(e: { day: string | null; text: string }): number {
	const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(e.day ?? "");
	if (!d) return NaN;
	const t = /^\*\*(\d{1,2}):(\d{2})/.exec(e.text);
	return new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), t ? Number(t[1]) : 0, t ? Number(t[2]) : 0).getTime();
}

/**
 * The LOG.md entries (recentEntries' shape, file order = oldest first) whose local time falls in [from, to], the newest
 * `cap` of them. truncated_before: the first dated entry's time when the log starts after `from`, or the oldest entry kept
 * when the cap cut (the later of the two when both apply); else null.
 */
export function logInWindow(entries: { day: string | null; text: string }[], from: number, to: number, cap = LOG_WINDOW_CAP): { entries: { day: string | null; text: string }[]; truncated_before: string | null } {
	const timed = entries.map((e) => ({ e, at: entryTime(e) })).filter((x) => Number.isFinite(x.at));
	const hit = timed.filter((x) => x.at >= from && x.at <= to);
	let cut = -Infinity;
	// reduce, not Math.min(...): LOG.md grows without bound and a spread of every entry could hit the argument limit.
	const first = timed.length ? timed.reduce((m, x) => Math.min(m, x.at), Infinity) : NaN;
	if (Number.isFinite(first) && first > from) cut = first;
	const kept = hit.length > cap ? hit.slice(hit.length - Math.max(0, cap)) : hit;
	if (hit.length > cap) cut = Math.max(cut, kept.length ? kept[0].at : to);
	return { entries: kept.map((x) => x.e), truncated_before: Number.isFinite(cut) ? new Date(cut).toISOString() : null };
}
