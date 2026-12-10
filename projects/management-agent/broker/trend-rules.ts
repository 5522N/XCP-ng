// Trend rules (Wave 1.1, task 3): OBSERVE ONLY. Two fixed rules read the last 15 minutes of the hardware history and
// raise a `watch` finding when a temperature climbs fast, before any fixed limit is reached:
//   trend:ctrl   the storage controller (the iLO's slot sensor, hw.ctrl.slot: 30 s cadence, one source) rose 10 C or
//                more within 15 minutes
//   trend:inlet  the inlet air rose 5 C or more within 15 minutes
// Limits and assumptions:
//  - Pure: no clock, no store, no I/O; the caller (hardware.ts) queries the store and passes the points in.
//  - A rise = the latest value minus the LOWEST value earlier in the window, with no gap between that value and the
//    latest point. A null point (the store's break for missing samples) or a silence longer than GAP_MS ends the
//    contiguous run, so a rise "across" an outage is never reported.
//  - The latest point must itself be a reading (a trailing null means the sensor is silent now: nothing is said).
//  - Findings are level `watch`: the hardware monitor pushes only alert/critical, so these reach the Watch feed alone.
//  - Hysteresis (carried state, kept by the caller, never in the store): once raised, a finding stays until its rise has
//    been below (threshold - 3 C) for 5 minutes (a silent sensor counts as below), so a rise hovering at the threshold
//    is one Watch item, not a new one every tick. Without a state argument the function is stateless.
//  - The text carries whole numbers and no site values: "controller +<n> C in <m> min".

export type TrendPoint = [number, number | null];
export type TrendFinding = { key: string; level: "watch"; text: string };

export const TREND_WINDOW_MS = 15 * 60_000;
/** Silence longer than this between two neighbouring points is a break (the monitor ticks every 30 s, the slowest
 *  source about every 5 minutes). */
export const TREND_GAP_MS = 5 * 60_000;
export const CTRL_RISE_C = 10;
export const INLET_RISE_C = 5;
export const TREND_CLEAR_BELOW_C = 3;
export const TREND_CLEAR_AFTER_MS = 5 * 60_000;
/** Carried between ticks by the caller: per finding key, the last text and since when the rise has been below the clear line. */
export type TrendState = Record<string, { text: string; lowSince: number | null }>;

/** The rise of one series over the window, or null when there is no latest reading or no earlier one in its run. */
function rise(points: TrendPoint[], now: number): { c: number; min: number } | null {
	const win = points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && p[0] >= now - TREND_WINDOW_MS && p[0] <= now).sort((a, b) => a[0] - b[0]);
	const last = win[win.length - 1];
	if (!last || typeof last[1] !== "number" || !Number.isFinite(last[1])) return null;
	// Walk back from the latest point while the run stays contiguous; keep the lowest value (the most recent one on a tie,
	// which gives the shortest, truest time for the rise).
	let minV = Infinity, minAt = last[0];
	for (let i = win.length - 2; i >= 0; i--) {
		const cur = win[i], next = win[i + 1];
		if (typeof cur[1] !== "number" || !Number.isFinite(cur[1]) || next[0] - cur[0] > TREND_GAP_MS) break;
		if (cur[1] < minV) { minV = cur[1]; minAt = cur[0]; }
	}
	if (minV === Infinity) return null;
	return { c: last[1] - minV, min: Math.max(1, Math.ceil((last[0] - minAt) / 60_000)) };
}

/** One rule with hysteresis: raise at `thr`; once raised keep until the rise is below thr - 3 for 5 min. */
function judge(key: string, label: string, r: { c: number; min: number } | null, thr: number, now: number, st: TrendState | undefined, out: TrendFinding[]) {
	const text = r ? `${label} +${Math.round(r.c)} C in ${r.min} min` : "";
	if (!st) { if (r && r.c >= thr) out.push({ key, level: "watch", text }); return; }
	const cur = st[key];
	if (!cur) { if (r && r.c >= thr) { st[key] = { text, lowSince: null }; out.push({ key, level: "watch", text }); } return; }
	if (r && r.c >= thr - TREND_CLEAR_BELOW_C) { cur.lowSince = null; cur.text = text; }
	else { cur.lowSince ??= now; if (now - cur.lowSince >= TREND_CLEAR_AFTER_MS) { delete st[key]; return; } }
	out.push({ key, level: "watch", text: cur.text });
}

/** The trend findings for the controller (slot sensor) and inlet series (points [ms, value|null]), judged at `now` (ms).
 *  Pass the same `state` object on every call to get the hysteresis. */
export function trendFindings(h: { ctrl: TrendPoint[]; inlet: TrendPoint[] }, now: number, state?: TrendState): TrendFinding[] {
	const out: TrendFinding[] = [];
	judge("trend:ctrl", "controller", rise(h.ctrl, now), CTRL_RISE_C, now, state, out);
	judge("trend:inlet", "inlet", rise(h.inlet, now), INLET_RISE_C, now, state, out);
	return out;
}
