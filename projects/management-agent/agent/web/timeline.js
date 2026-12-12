// timeline.js: the swimlane timeline of an incident report (roadmap 2.3, Task 6; spec "Ambitions", item 3). A pure drawing
// function: timelineSvg(report, facts, opts) returns an <svg> element; panels.js puts it in the report view's [ FIG. 1 ] card.
//
//   x     the report's span: facts.span when the facts are there, else opened to closed (an open report: to opts.now)
//   rows  "host" first, then one row per VM in the report's scope. A host-scope report names no VMs, so its VM rows come
//         from the VMs the facts and alerts name (outages, plans, guests down, alert scopes), at most opts.maxRows; the
//         rest are counted in a "+N more" line inside the figure, never dropped silently
//   marks alert (a tick in the warning text colour), recovery (success text colour), plan (an ink bar from its time to its
//         end when the facts give one, else a short ink bar: Facts.plans carries one time only), autopilot, guard and
//         hardware actions (a short ink tick on the host row: an action names no VM field, and guest text is never parsed
//         for one), guest outages (an error-colour bar in the VM's row; planned ones hatched), and the temperature series on
//         the host row (grey lines, the hottest series as the one lime highlight)
//
// Rules this file keeps (the same as metrics.js):
//   * every element is made with document.createElementNS; any text (VM names, duties) goes in through textContent only,
//     never innerHTML; a mark's <title> carries fixed words, a duty name and a time, never an alert's or a fact's text
//   * no style attributes (the Content-Security-Policy forbids them) and no colour literals: classes in app.css pick the
//     console's tokens. The one attribute that names paint is the planned-outage fill, url(#<pattern id>), a reference to the
//     hatch pattern defined in this same SVG (its line colour comes from a class too)
//   * every mark is clamped to the span (items arriving late or stamped in the future cannot draw outside the figure)

import { pathData } from "./metrics.js";

const NS = "http://www.w3.org/2000/svg";
/** Build an SVG element: attrs as attributes (null/undefined/false left out), `text` as textContent, kids appended. */
function s(tag, attrs = {}, ...kids) {
	const el = document.createElementNS(NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "text") el.textContent = v; else el.setAttribute(k, String(v));
	}
	for (const kid of kids.flat()) if (kid) el.append(kid);
	return el;
}
const ms = (v) => { const t = typeof v === "number" ? v : Date.parse(String(v ?? "")); return Number.isFinite(t) ? t : null; };
const hhmm = (t) => new Date(t).toISOString().slice(11, 16); // UTC, as the console's dates are
const clip = (v, n) => { const t = String(v ?? ""); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
let patternSeq = 0; // unique hatch-pattern id per drawing (several figures may share a page)

// Geometry in viewBox units (the SVG scales to the card's width; strokes do not scale: vector-effect in app.css).
const W = 720, LABEL_W = 84, PAD_R = 12, ROW_H = 30, TOP = 8, AXIS_H = 22;

/** The rows: "host", then the scope's VMs (or, for a host report, the VMs the report names), capped at `max`. */
export function timelineRows(report, facts, max = 8) {
	const scope = report?.scope;
	let vms = [];
	if (Array.isArray(scope)) vms = scope.filter((v) => typeof v === "string" && v);
	else {
		const seen = new Set();
		const add = (v) => { if (typeof v === "string" && v && !seen.has(v)) { seen.add(v); vms.push(v); } };
		for (const o of facts?.outages ?? []) add(o?.vm);
		for (const g of facts?.guestsDown ?? []) if (g?.minutes > 0) add(g.vm);
		for (const p of facts?.plans ?? []) add(p?.vm);
		for (const i of report?.items ?? []) add(i?.scope);
	}
	return { rows: ["host", ...vms.slice(0, max)], more: Math.max(0, vms.length - max) };
}

/**
 * The swimlane figure. `report` is the report view's object (scope, opened, closed, items), `facts` its facts or null.
 * opts: { now (ms, the end of an open report without facts), maxRows (default 8), label (the figure's accessible name) }.
 */
export function timelineSvg(report, facts, opts = {}) {
	const now = ms(opts.now) ?? Date.now();
	let from = ms(facts?.span?.from), to = ms(facts?.span?.to);
	if (from === null || to === null) { from = ms(report?.opened) ?? now; to = ms(report?.closed) ?? now; }
	if (!(to > from)) to = from + 60_000; // a zero-length span still draws (one minute wide)
	const { rows, more } = timelineRows(report, facts, opts.maxRows ?? 8);
	const H = TOP + rows.length * ROW_H + AXIS_H + (more ? 14 : 0);
	const x0 = LABEL_W, x1 = W - PAD_R;
	const x = (t) => x0 + ((Math.min(Math.max(t, from), to) - from) / (to - from)) * (x1 - x0);
	const rowOf = (name) => { const i = rows.indexOf(name); return i < 0 ? 0 : i; };
	const yTop = (i) => TOP + i * ROW_H;

	const hatch = `tl-hatch-${++patternSeq}`;
	const svg = s("svg", { class: "rep-tl", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.label ?? "incident timeline", preserveAspectRatio: "xMinYMin meet" },
		s("defs", {}, s("pattern", { id: hatch, width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" },
			s("path", { class: "tl-hatch-line", d: "M0 0V6" }))));

	// Lanes: a hairline under each row and its label (text only).
	// The row's <title> (its full name, as a tooltip) sits on the group, so the label's own text is the name alone.
	const lanes = rows.map((name, i) => s("g", { class: "tl-row", "data-row": name }, s("title", { text: name }),
		s("text", { class: "tl-label", x: 0, y: yTop(i) + ROW_H / 2 + 4, text: clip(name, 13) }),
		s("line", { class: "tl-lane", x1: x0, x2: x1, y1: yTop(i) + ROW_H - 0.5, y2: yTop(i) + ROW_H - 0.5 })));
	svg.append(...lanes);
	const rowG = (i) => lanes[i];

	// Time axis: 4 to 6 ticks on round minutes, labelled HH:MM (UTC).
	const axisY = TOP + rows.length * ROW_H;
	const stepMin = [1, 2, 5, 10, 15, 30, 60, 120, 240, 360, 720, 1440].find((m) => (to - from) / (m * 60_000) <= 6) ?? 1440;
	const step = stepMin * 60_000;
	const axis = s("g", { class: "tl-axis" }, s("line", { class: "tl-axis-line", x1: x0, x2: x1, y1: axisY, y2: axisY }));
	for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
		axis.append(s("line", { class: "tl-grid", x1: x(t), x2: x(t), y1: TOP, y2: axisY }), s("text", { class: "tl-tick", x: x(t), y: axisY + 15, "text-anchor": "middle", text: hhmm(t) }));
	}
	svg.append(axis);

	// Temperatures on the host row: every series on one scale across the band; the hottest (highest maximum) is the highlight.
	const temps = (facts?.temps ?? []).filter((t) => Array.isArray(t?.points) && t.points.length && typeof t.max === "number" && typeof t.min === "number");
	if (temps.length) {
		const lo = Math.min(...temps.map((t) => t.min)), hi = Math.max(...temps.map((t) => t.max));
		const yb = yTop(0) + ROW_H - 4, yt = yTop(0) + 4;
		const y = (v) => (hi > lo ? yb - ((v - lo) / (hi - lo)) * (yb - yt) : (yb + yt) / 2);
		const hottest = temps.reduce((a, b) => (b.max > a.max ? b : a));
		for (const t of temps) {
			const pts = t.points.filter((p) => Array.isArray(p) && p[0] >= from && p[0] <= to);
			rowG(0).append(s("path", { class: `tl-temp${t === hottest ? " hot" : ""}`, d: pathData(pts, x, y) }, s("title", { text: `${clip(t.series, 40)} ${t.min} to ${t.max} C` })));
		}
	}

	// Outages: a bar in the VM's row from its start to its end (an open one runs to the span's end); planned ones hatched.
	for (const o of facts?.outages ?? []) {
		const a = ms(o?.from); if (a === null || !rows.includes(o?.vm)) continue;
		const b = ms(o?.to) ?? to, i = rowOf(o.vm), planned = o.cls === "planned";
		rowG(i).append(s("rect", { class: `tl-outage${planned ? " planned" : ""}`, x: x(a), y: yTop(i) + 9, width: Math.max(2, x(b) - x(a)), height: ROW_H - 18, fill: planned ? `url(#${hatch})` : null },
			s("title", { text: `${planned ? "planned" : clip(o.cls, 20) || "unexplained"} outage ${hhmm(Math.max(a, from))} to ${o?.to ? hhmm(Math.min(b, to)) : "still down"}` })));
	}
	// Plans: an ink bar in the plan's VM row (or the host row).
	for (const p of facts?.plans ?? []) {
		const a = ms(p?.at); if (a === null) continue;
		const end = ms(p?.end ?? p?.finished), i = rowOf(p?.vm);
		const w = end !== null && end > a ? Math.max(3, x(end) - x(a)) : 4;
		rowG(i).append(s("rect", { class: "tl-plan", x: x(a), y: yTop(i) + 3, width: w, height: 4 }, s("title", { text: `plan ${clip(p.verb, 30)} ${clip(p.status, 16)} at ${hhmm(a)}` })));
	}
	// Autopilot, guard and hardware actions: a short ink tick at the top of the host row.
	for (const act of facts?.actions ?? []) {
		const a = ms(act?.at); if (a === null) continue;
		rowG(0).append(s("line", { class: "tl-action", x1: x(a), x2: x(a), y1: yTop(0) + 2, y2: yTop(0) + 10 }, s("title", { text: `${clip(act.source, 12)} action at ${hhmm(a)}` })));
	}
	// Alerts and recoveries: a full-height tick in the row of the alert's VM (the host row when it names none of the rows).
	for (const it of report?.items ?? []) {
		if (it?.level !== "alert" && it?.level !== "recovered") continue;
		const a = ms(it.at); if (a === null) continue;
		const i = rowOf(it.scope), cls = it.level === "alert" ? "tl-alert" : "tl-recovery";
		rowG(i).append(s("line", { class: cls, x1: x(a), x2: x(a), y1: yTop(i) + 4, y2: yTop(i) + ROW_H - 4 }, s("title", { text: `${it.level === "alert" ? "alert" : "recovery"} · ${clip(it.duty, 20)} · ${hhmm(a)}` })));
	}
	if (more) svg.append(s("text", { class: "tl-more", x: x0, y: H - 3, text: `+${more} more VM${more === 1 ? "" : "s"} named in this report, not drawn` }));
	return svg;
}
