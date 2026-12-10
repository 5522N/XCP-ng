// Trend rules (Wave 1.1, task 3): OBSERVE ONLY. Two fixed rules read the last 15 minutes of the hardware history and
// raise a `watch` finding when a temperature climbs fast, before any fixed limit is reached:
//   trend:ctrl   the storage controller rose 10 C or more within 15 minutes
//   trend:inlet  the inlet air rose 5 C or more within 15 minutes
// Limits and assumptions:
//  - Pure: no clock, no store, no I/O; the caller (hardware.ts) queries the store and passes the points in.
//  - A rise = the latest value minus the LOWEST value earlier in the window, with no gap between that value and the
//    latest point. A null point (the store's break for missing samples) or a silence longer than GAP_MS ends the
//    contiguous run, so a rise "across" an outage is never reported.
//  - The latest point must itself be a reading (a trailing null means the sensor is silent now: nothing is said).
//  - Findings are level `watch`: the hardware monitor pushes only alert/critical, so these reach the Watch feed alone.
//  - The text carries whole numbers and no site values: "controller +<n> C in <m> min".

export type TrendPoint = [number, number | null];
export type TrendFinding = { key: string; level: "watch"; text: string };

export const TREND_WINDOW_MS = 15 * 60_000;
/** Silence longer than this between two neighbouring points is a break (the monitor ticks every 30 s, the slowest
 *  source about every 5 minutes). */
export const TREND_GAP_MS = 5 * 60_000;
export const CTRL_RISE_C = 10;
export const INLET_RISE_C = 5;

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

/** The trend findings for the controller and inlet series (points [ms, value|null]), judged at `now` (ms). */
export function trendFindings(h: { ctrl: TrendPoint[]; inlet: TrendPoint[] }, now: number): TrendFinding[] {
	const out: TrendFinding[] = [];
	const c = rise(h.ctrl, now);
	if (c && c.c >= CTRL_RISE_C) out.push({ key: "trend:ctrl", level: "watch", text: `controller +${Math.round(c.c)} C in ${c.min} min` });
	const i = rise(h.inlet, now);
	if (i && i.c >= INLET_RISE_C) out.push({ key: "trend:inlet", level: "watch", text: `inlet +${Math.round(i.c)} C in ${i.min} min` });
	return out;
}
