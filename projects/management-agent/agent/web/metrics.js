// metrics.js: SVG drawing for the metrics store's history (Wave 1.1): small sparklines beside the hardware sensors and
// fans, and the trends chart of the host tab. Pure drawing, no fetching: panels.js gets the data from the "metrics" view
// and hands it here.
//
// Rules this file keeps:
//   * Every element is made with document.createElementNS (never innerHTML). Series names, VM names and marker labels can
//     quote the guests or the iLO, so they only ever reach the page through textContent.
//   * No inline style attributes (the page's Content-Security-Policy forbids them): colours and strokes come from CSS
//     classes in app.css that use the console's own variables (--data-*, --ink-*, --hairline...).
//   * A null value is a GAP (broker restart, iLO unreachable): the path is broken there with a new "M", never joined.
//   * The answer shape is the broker's: points are [ms, value|null][], markers { at (ms), kind, label }.

const NS = "http://www.w3.org/2000/svg";
/** Build an SVG element: attrs as attributes (null/undefined left out), `text` as textContent, kids appended. */
function s(tag, attrs = {}, ...kids) {
	const el = document.createElementNS(NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "text") el.textContent = v; else if (k === "class") el.setAttribute("class", v); else el.setAttribute(k, String(v));
	}
	for (const kid of kids.flat()) if (kid) el.append(kid);
	return el;
}
const fin = (x) => typeof x === "number" && Number.isFinite(x);
const r1 = (x) => Math.round(x * 10) / 10;

/** The SVG path data for a series: one "M" per unbroken run, "L" within a run. A null value, or a point that is not a
 *  finite pair, ends the run, so a gap is never bridged. A run of a single point is drawn as a dot (a zero-length line
 *  with round caps). `x` and `y` map a time and a value to pixels. */
export function pathData(points, x, y) {
	let d = "", open = false;
	const pts = Array.isArray(points) ? points : [];
	for (let i = 0; i < pts.length; i++) {
		const p = pts[i];
		if (!Array.isArray(p) || !fin(p[0]) || !fin(p[1])) { open = false; continue; }
		const px = r1(x(p[0])), py = r1(y(p[1]));
		const lone = !open && !(Array.isArray(pts[i + 1]) && fin(pts[i + 1][0]) && fin(pts[i + 1][1]));
		d += open ? `L${px} ${py}` : lone ? `M${px} ${py}h0.01` : `M${px} ${py}`;
		open = true;
	}
	return d;
}

/** A small line (no axes) of one series. opts: w, h (pixels, default 84 x 18), from, to (ms; default the points' own span),
 *  label (the accessible name). An empty or all-null series gives a flat dotted baseline, so a row always has its slot. */
export function sparkline(points, opts = {}) {
	const w = opts.w ?? 84, hgt = opts.h ?? 18, pad = 2;
	const pts = (Array.isArray(points) ? points : []).filter((p) => Array.isArray(p) && fin(p[0]) && fin(p[1]));
	const svg = s("svg", { class: "spark", viewBox: `0 0 ${w} ${hgt}`, width: w, height: hgt, role: "img", "aria-label": opts.label ?? "history", preserveAspectRatio: "none" });
	if (!pts.length) { svg.append(s("line", { class: "spark-empty", x1: pad, x2: w - pad, y1: hgt / 2, y2: hgt / 2 })); return svg; }
	const t0 = fin(opts.from) ? opts.from : pts[0][0], t1 = fin(opts.to) ? opts.to : pts[pts.length - 1][0];
	const vs = pts.map((p) => p[1]);
	let lo = Math.min(...vs), hi = Math.max(...vs);
	if (hi - lo < 1e-9) { lo -= 1; hi += 1; } // a flat series sits mid-height, not on the floor
	const x = (t) => pad + ((t - t0) / Math.max(1, t1 - t0)) * (w - 2 * pad);
	const y = (v) => hgt - pad - ((v - lo) / (hi - lo)) * (hgt - 2 * pad);
	// Roadmap 3.6: this series' unusual stretches as faint bands behind the line (no controls at this size: the Trends chart
	// has them). opts.bands: the broker's runs of THIS series ({ since, until, direction }).
	for (const b of bandsIn(opts.bands, t0, t1)) svg.append(s("rect", { class: `spark-band ${b.direction}`, x: r1(x(b.a)), y: 0, width: Math.max(1, r1(x(b.b) - x(b.a))), height: hgt }));
	svg.append(s("path", { class: "spark-line", d: pathData(points, x, y) }));
	return svg;
}
/** The unusual runs that overlap [from, to], clipped to it: { a, b, direction, run }. Anything not shaped like a run is skipped. */
function bandsIn(runs, from, to) {
	return (Array.isArray(runs) ? runs : []).filter((r) => r && fin(r.since) && fin(r.until) && (r.direction === "up" || r.direction === "down") && r.until > from && r.since < to)
		.map((r) => ({ a: Math.max(r.since, from), b: Math.min(r.until, to), direction: r.direction, run: r }));
}

// ---- units ---------------------------------------------------------------------------------------------------------
/** Unit of a series by its name: hw.fan.* and vm.*.cpu are %, hw.psu.watts W, vm.*.mem_used_mib MiB, vm.*_bps B/s, the
 *  other hw.* series are temperatures (deg C). An unknown name has the unit "" (and shares one axis with other unknowns). */
export function unitOf(name) {
	const n = String(name);
	if (/^hw\.fan\./.test(n)) return "%";
	if (n === "hw.psu.watts") return "W";
	if (/^hw\./.test(n)) return "°C";
	if (/\.cpu$/.test(n)) return "%";
	if (/\.mem_used_mib$/.test(n)) return "MiB";
	if (/_bps$/.test(n)) return "B/s";
	return "";
}
/** Axis label text for a value in a unit: B/s as KiB/s, MiB/s... (powers of 1024), MiB as GiB above 1024, others plain. */
export function fmtVal(v, unit) {
	if (!fin(v)) return "";
	if (unit === "B/s") { const u = ["B/s", "KiB/s", "MiB/s", "GiB/s"]; let i = 0, x = v; while (Math.abs(x) >= 1024 && i < u.length - 1) { x /= 1024; i++; } return `${+x.toFixed(x < 10 && i ? 1 : 0)} ${u[i]}`; }
	if (unit === "MiB") return Math.abs(v) >= 1024 ? `${+(v / 1024).toFixed(1)} GiB` : `${Math.round(v)} MiB`;
	const t = Math.abs(v) >= 100 ? Math.round(v) : +v.toFixed(1);
	return unit ? `${t} ${unit}` : `${t}`;
}
/** Round axis ticks between lo and hi (about n of them, steps of 1, 2, 5 x 10^k). */
export function niceTicks(lo, hi, n = 4) {
	if (!(hi > lo)) return [lo];
	const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
	const step = (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * mag;
	const out = [];
	for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
	return out;
}
const pad2 = (n) => String(n).padStart(2, "0");
/** Time axis label: HH:MM for a span up to 48 h, MM.DD above that (local time of the browser; Intersect dates are dotted). */
export function fmtTime(ms, spanMs) {
	const d = new Date(ms);
	return spanMs <= 48 * 3600_000 ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
}

/** The colour class of series `i` of `n` in a chart and its legend (Intersect data rule): one series is the primary ink
 *  line (d1); two are one lime highlight (dh, the first) and one grey (dg); three or more take the categorical palette
 *  d1..d6 (--data-1..6), the only case where hues are needed to tell the lines apart. */
export function seriesClass(i, n) {
	if (n <= 1) return "d1";
	if (n === 2) return i === 0 ? "dh" : "dg";
	return `d${(i % 6) + 1}`;
}

// "trend" (roadmap 3.6): a fast rise stored by the hardware monitor; drawn solid in the warning colour, with a [?] at its top
// instead of a label (its words are in the <title>).
const MARKER_KINDS = new Set(["plan", "boot", "firmware", "bios", "broker", "hardware", "trend"]);
const clipText = (v, n) => { const t = String(v ?? ""); return t.length > n ? `${t.slice(0, n)}…` : t; };
/** At most two units are drawn per chart (left and right axis); the rest are returned so the caller can say so. */
export function chooseUnits(series) {
	const units = [];
	for (const sr of series) { const u = unitOf(sr.name); if (!units.includes(u)) units.push(u); }
	return { drawn: units.slice(0, 2), skipped: units.slice(2) };
}

/** Draw the trends chart into `container` (its children are replaced). series: the broker's [{ name, step, points }]; markers:
 *  [{ at, kind, label }]; range: { from, to } in ms.
 *  Returns { drawn: [series names], skipped: [units not drawn], highlight(h) }. One path per drawn series; each unit gets its
 *  own y scale (the first on the left axis, the second on the right); markers are vertical lines with a short label and the
 *  class mk-<kind>.
 *  opts (roadmap 3.6, Explain this):
 *    bands      the broker's unusual runs ({ series, label, since, until, direction, z, hours, since_clamped? }): one
 *               translucent band each (class ch-band up|down, the status colours in app.css), behind the lines; a click or
 *               focus selects it (onSelect).
 *    onExplain  (key, mark) called by the [?] at the top edge of each band (key unusual:<series>:<direction>:<since>) and
 *               of each fast-rise marker (kind trend; key rise:<at>:<trend key>, from the label's first word).
 *    onSelect   (key, mark) called when a band or a rise is selected (click, or keyboard focus).
 *    selected   the key drawn as selected.
 *    timeFmt    (ms, spanMs) -> the time axis's label (default fmtTime, browser-local; chart blocks pass a UTC one).
 *    trendKey   (label) -> "trend:ctrl" | "trend:inlet" | null: a rise whose label gives none gets no [?].
 *    highlight  { series?: names, markers?: ms, points?: [{ series, at }] } applied at once; highlight(h) on the result
 *               re-applies another (null clears): named series bold (is-hl) and the others dimmed (is-dim), markers in the same
 *               minute thicker (is-hl), and a dot on each named series at each point's time. */
export function chart(container, series, markers, range, opts = {}) {
	const W = 640, H = 274, L = 58, R = 58, T = 48, B = 26; // T: room above the frame for two rows of marker labels and the unit titles
	const { drawn: units, skipped } = chooseUnits(series);
	const shown = series.filter((sr) => units.includes(unitOf(sr.name)));
	const svg = s("svg", { class: "trend-svg", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "history chart", preserveAspectRatio: "xMidYMid meet" });
	const { from, to } = range, span = Math.max(1, to - from);
	// opts.timeFmt (Atlas Task 14): the time-axis label maker, (ms, spanMs) -> text; the chat's chart blocks pass a UTC one so
	// the axis agrees with their UTC caption. Default: fmtTime (browser-local), so the host tab's chart is unchanged.
	const tfmt = typeof opts.timeFmt === "function" ? opts.timeFmt : fmtTime;
	const x = (t) => L + ((t - from) / span) * (W - L - R);
	// Plot area frame and time ticks.
	svg.append(s("rect", { class: "ch-frame", x: L, y: T, width: W - L - R, height: H - T - B }));
	for (let i = 0; i <= 4; i++) {
		const t = from + (span * i) / 4, px = x(t);
		svg.append(s("line", { class: "ch-grid", x1: px, x2: px, y1: T, y2: H - B }), s("text", { class: "ch-tick ch-x", x: px, y: H - 8, "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle", text: tfmt(t, span) }));
	}
	// One y scale per unit, from the values of the series in that unit (padded 5 %, a flat series gets a unit either side).
	const scales = units.map((u, ui) => {
		const vs = shown.filter((sr) => unitOf(sr.name) === u).flatMap((sr) => (sr.points ?? []).map((p) => p[1]).filter(fin));
		let lo = vs.length ? Math.min(...vs) : 0, hi = vs.length ? Math.max(...vs) : 1;
		if (u === "%" && lo >= 0) lo = Math.min(lo, 0);
		if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
		const padv = (hi - lo) * 0.05;
		if (lo !== 0) lo -= padv; // a zero floor (% and MiB) stays on the axis
		hi += padv;
		const y = (v) => H - B - ((v - lo) / (hi - lo)) * (H - T - B);
		const ticks = niceTicks(lo, hi, 4);
		const side = ui === 0 ? "l" : "r";
		for (const tv of ticks) {
			const py = y(tv);
			if (ui === 0) svg.append(s("line", { class: "ch-grid", x1: L, x2: W - R, y1: py, y2: py }));
			svg.append(s("text", { class: `ch-tick ch-y ch-y-${side}`, x: ui === 0 ? L - 6 : W - R + 6, y: py + 3, "text-anchor": ui === 0 ? "end" : "start", text: fmtVal(tv, u) }));
		}
		return { u, y };
	});
	// Unusual stretches (roadmap 3.6): bands behind the lines, over the whole plot height. Each is a focusable button-like rect
	// (select it, then [X] opens it); its [?] is drawn later, above the lines, at the band's top edge.
	const marks = [];
	const pick = (key, mark) => () => { svg.querySelectorAll(".is-sel").forEach((e) => e.classList.remove("is-sel")); svg.querySelectorAll(`[data-key="${CSS.escape(key)}"]`).forEach((e) => e.classList.add("is-sel")); opts.onSelect?.(key, mark); };
	for (const b of bandsIn(opts.bands, from, to)) {
		const key = `unusual:${b.run.series}:${b.direction}:${b.run.since}`, x0 = x(b.a), w = Math.max(2, x(b.b) - x0);
		const words = `${b.run.label ?? b.run.series} ${b.direction === "up" ? "higher" : "lower"} than usual, ${fmtTime(b.run.since, 0)} to ${fmtTime(b.run.until, 0)}`;
		const rect = s("rect", { class: `ch-band ${b.direction}${opts.selected === key ? " is-sel" : ""}`, x: r1(x0), y: T, width: r1(w), height: H - T - B, "data-key": key, "data-series": b.run.series,
			tabindex: 0, role: "button", "aria-label": `${clipText(words, 80)}: select` }, s("title", { text: words }));
		const mark = { key, kind: "unusual", run: b.run, x: x0 + w / 2 };
		rect.addEventListener("click", pick(key, mark)); rect.addEventListener("focus", pick(key, mark));
		svg.append(rect); marks.push(mark);
	}
	// Series paths: the colour class follows the position in the chart's own list (seriesClass: grey plus one lime highlight
	// for up to two series, the categorical --data-1..6 for more). seriesY keeps each drawn series' scale for the highlight dots.
	const seriesY = new Map();
	shown.forEach((sr, i) => {
		const sc = scales.find((q) => q.u === unitOf(sr.name));
		seriesY.set(sr.name, { points: sr.points, y: sc.y });
		svg.append(s("path", { class: `ch-line ${seriesClass(i, shown.length)}`, "data-series": sr.name, d: pathData(sr.points, x, sc.y) }));
	});
	// Markers: a vertical line through the plot; the label sits ABOVE the frame (never over the curves), clipped to 12 characters,
	// the full text in an SVG <title> child. Labels are staggered over two rows; a label that would touch another on both rows is
	// left out (its line and <title> stay). `halo` (CSS) paints the canvas colour round the glyphs.
	// Final-review I2: at most 60 markers, chosen and labelled in priority order: every non-plan marker (bios, firmware, boot,
	// hardware, broker) first, then plan markers, newest first in each group. So a week of plans can no longer push the BIOS
	// change out of the chart, and the rare kinds get the label rows first. Since labels are no longer placed left to right,
	// each row keeps the list of spans it has given out and a label takes the first row where it touches none of them.
	const CH = 6.8, MAXC = 12, GAP = 6, rows = [[], []];
	const inRange = (Array.isArray(markers) ? markers : []).filter((m) => m && fin(m.at) && m.at >= from && m.at <= to);
	const newest = (xs) => xs.sort((a, b) => b.at - a.at);
	[...newest(inRange.filter((m) => m.kind !== "plan")), ...newest(inRange.filter((m) => m.kind === "plan"))].slice(0, 60).forEach((m) => {
		const kind = MARKER_KINDS.has(m.kind) ? m.kind : "other", px = x(m.at), full = String(m.label ?? kind), txt = clipText(full, MAXC);
		// A fast rise takes no label row: its [?] (when its label names a trend) sits at the plot's top edge beside the line.
		if (kind === "trend") {
			const trend = opts.trendKey?.(full) ?? null, key = trend ? `rise:${m.at}:${trend}` : null;
			const g = s("g", { class: `ch-marker mk-trend${key && opts.selected === key ? " is-sel" : ""}`, "data-at": m.at, ...(key ? { "data-key": key, tabindex: 0, role: "button", "aria-label": `fast rise: ${clipText(full, 80)}: select` } : {}) },
				s("title", { text: full }), s("line", { x1: px, x2: px, y1: T, y2: H - B }));
			if (key) { const mark = { key, kind: "rise", marker: m, x: px }; g.addEventListener("click", pick(key, mark)); g.addEventListener("focus", pick(key, mark)); marks.push(mark); }
			svg.append(g);
			return;
		}
		const w = txt.length * CH, end = px + 3 + w > W - 4, x0 = end ? px - 3 - w : px + 3; // right-aligned near the right edge
		const row = rows.findIndex((spans) => spans.every(([a, b]) => x0 + w + GAP <= a || x0 >= b + GAP));
		if (row >= 0) rows[row].push([x0, x0 + w]);
		svg.append(s("g", { class: `ch-marker mk-${kind}`, "data-at": m.at },
			s("title", { text: full }),
			s("line", { x1: px, x2: px, y1: row >= 0 ? 14 + row * 13 : T, y2: H - B }),
			row >= 0 ? s("text", { class: "ch-mk-label", x: end ? px - 3 : px + 3, y: 11 + row * 13, "text-anchor": end ? "end" : "start", text: txt }) : null));
	});
	// The unit names above the axes.
	units.forEach((u, ui) => svg.append(s("text", { class: "ch-unit", x: ui === 0 ? L : W - R, y: T - 8, "text-anchor": ui === 0 ? "start" : "end", text: u || "value" })));
	// One [?] per band and rise, at the top edge INSIDE the frame (the label rows above belong to the markers), over the lines.
	// It is its own focusable button: Enter or a click explains; a [?] that would touch an earlier one moves down a row.
	if (opts.onExplain) {
		const placed = [];
		for (const mk of marks) {
			const w = 22, x0 = Math.min(Math.max(mk.x - w / 2, L + 1), W - R - w - 1);
			let row = 0; while (placed.some(([a, r]) => r === row && Math.abs(a - x0) < w + 2)) row++;
			placed.push([x0, row]);
			const g = s("g", { class: "ch-ex", "data-key": mk.key, tabindex: 0, role: "button", "aria-label": mk.kind === "rise" ? "explain this fast rise" : "explain this stretch" },
				s("title", { text: mk.kind === "rise" ? "Explain this fast rise" : "Explain this stretch" }),
				s("rect", { class: "ch-ex-box", x: r1(x0), y: T + 2 + row * 14, width: w, height: 12, rx: 2 }),
				s("text", { class: "ch-ex-text", x: r1(x0 + w / 2), y: T + 11 + row * 14, "text-anchor": "middle", text: "[?]" }));
			const go = (ev) => { ev.stopPropagation(); opts.onExplain(mk.key, mk); };
			g.addEventListener("click", go);
			g.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); go(ev); } });
			svg.append(g);
		}
	}
	// The highlight layer (evidence on the chart): dots go in their own group, last, so they sit over everything.
	const dots = s("g", { class: "ch-hl-dots" });
	svg.append(dots);
	const minute = (t) => Math.floor(t / 60_000);
	const highlight = (hl) => {
		svg.querySelectorAll(".ch-line.is-hl, .ch-line.is-dim, .ch-marker.is-hl").forEach((e) => e.classList.remove("is-hl", "is-dim"));
		dots.replaceChildren();
		if (!hl) return;
		const names = new Set((hl.series ?? []).filter((n) => seriesY.has(n)));
		if (names.size) svg.querySelectorAll(".ch-line").forEach((p) => p.classList.add(names.has(p.dataset.series) ? "is-hl" : "is-dim"));
		const mins = new Set((hl.markers ?? []).filter(fin).map(minute));
		svg.querySelectorAll(".ch-marker[data-at]").forEach((g) => { if (mins.has(minute(Number(g.dataset.at)))) g.classList.add("is-hl"); });
		for (const p of hl.points ?? []) {
			const sy = seriesY.get(p?.series);
			if (!sy || !fin(p.at) || p.at < from || p.at > to) continue;
			// The dot sits ON the nearest reading (its time and value), and only when that reading is within 1.5 of the series'
			// own steps of the cited time: inside a gap there is no reading to mark, so no dot.
			const pts = (sy.points ?? []).filter((q) => Array.isArray(q) && fin(q[0]));
			const step = pts.length > 1 ? (pts[pts.length - 1][0] - pts[0][0]) / (pts.length - 1) : Infinity;
			let best = null;
			for (const q of pts) if (Math.abs(q[0] - p.at) <= 1.5 * step && (best === null || Math.abs(q[0] - p.at) < Math.abs(best[0] - p.at))) best = q;
			if (best && fin(best[1])) dots.append(s("circle", { class: "ch-hl-dot", cx: r1(x(best[0])), cy: r1(sy.y(best[1])), r: 3.5 }));
		}
	};
	if (opts.highlight) highlight(opts.highlight);
	container.replaceChildren(svg);
	return { drawn: shown.map((sr) => sr.name), skipped, highlight };
}

// ---- the BIOS experiment chart (roadmap 2.2, host_bios; web/bios.js draws the card around it) --------------------------
/**
 * One experiment's watch on a MINUTES axis (0 = the first watch reading): the controller (the lime highlight, the series the
 * back-out rule trips on) and the slot sensor (grey) as the job read them, drawn over the controller's own BEFORE window (the
 * same length ending at the plan's start; dashed grey) and its 7-day same-hour band (min to max of the 7 days before at the
 * same clock time; a pale area). Horizontal limit lines at the catalogue's ctrl_c and slot_c are part of the y range, so a
 * limit is always on the chart; a back-out marker is a dashed vertical line at the last reading. Same primitives and classes
 * as the trends chart (pathData, niceTicks, ch-*), plus bx-band, bx-before and bx-limit (app.css). No inline style.
 *   opts: { ctrl, slot: [[min, C|null]...], before: [[min, C|null]...], band: [[min, lo, hi]...], limits: [{ v, label }],
 *           marker: { at: min, label } | null, span: minutes shown (at least the watch's length) }
 * Returns the names of what was drawn (for the legend and the tests).
 */
export function experimentChart(container, opts) {
	const W = 640, H = 220, L = 44, R = 28, T = 18, B = 24;
	const span = Math.max(1, fin(opts.span) ? opts.span : 30);
	const svg = s("svg", { class: "trend-svg bx-svg", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.label ?? "BIOS experiment watch", preserveAspectRatio: "xMidYMid meet" });
	const x = (m) => L + (Math.min(Math.max(m, 0), span) / span) * (W - L - R);
	const vals = [...(opts.ctrl ?? []), ...(opts.slot ?? []), ...(opts.before ?? [])].map((p) => p?.[1]).filter(fin);
	for (const b of opts.band ?? []) { if (fin(b?.[1])) vals.push(b[1]); if (fin(b?.[2])) vals.push(b[2]); }
	for (const l of opts.limits ?? []) if (fin(l?.v)) vals.push(l.v);
	let lo = vals.length ? Math.min(...vals) : 40, hi = vals.length ? Math.max(...vals) : 70;
	if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
	const padv = (hi - lo) * 0.08; lo -= padv; hi += padv;
	const y = (v) => H - B - ((v - lo) / (hi - lo)) * (H - T - B);
	svg.append(s("rect", { class: "ch-frame", x: L, y: T, width: W - L - R, height: H - T - B }));
	for (const tv of niceTicks(lo, hi, 4)) svg.append(s("line", { class: "ch-grid", x1: L, x2: W - R, y1: y(tv), y2: y(tv) }), s("text", { class: "ch-tick ch-y", x: L - 6, y: y(tv) + 3, "text-anchor": "end", text: `${+tv.toFixed(1)} °C` }));
	const xt = niceTicks(0, span, 5).filter((m) => m >= 0 && m <= span);
	for (const m of xt) svg.append(s("text", { class: "ch-tick ch-x", x: x(m), y: H - 8, "text-anchor": m === 0 ? "start" : "middle", text: `${+m.toFixed(1)} min` }));
	const drawn = [];
	// The band: the upper edge left to right, then the lower edge back, as one closed path per unbroken run (an entry with a
	// null edge is a gap: no history at that minute, never bridged). A run of one entry is drawn as a short vertical bar.
	const runs = [[]];
	for (const b of opts.band ?? []) {
		if (Array.isArray(b) && fin(b[0]) && fin(b[1]) && fin(b[2])) runs[runs.length - 1].push(b); else if (runs[runs.length - 1].length) runs.push([]);
	}
	const bandD = runs.filter((rn) => rn.length).map((rn) => {
		const pts = rn.length === 1 ? [[rn[0][0] - 0.2, rn[0][1], rn[0][2]], [rn[0][0] + 0.2, rn[0][1], rn[0][2]]] : rn;
		const up = pts.map((b) => `${r1(x(b[0]))} ${r1(y(b[2]))}`), down = pts.slice().reverse().map((b) => `${r1(x(b[0]))} ${r1(y(b[1]))}`);
		return `M${up.join("L")}L${down.join("L")}Z`;
	}).join("");
	if (bandD) { svg.append(s("path", { class: "bx-band", d: bandD })); drawn.push("band"); }
	if ((opts.before ?? []).some((p) => fin(p?.[1]))) { svg.append(s("path", { class: "bx-before", d: pathData(opts.before, x, y) })); drawn.push("before"); }
	for (const l of opts.limits ?? []) {
		if (!fin(l?.v)) continue;
		svg.append(s("g", { class: "bx-limit" }, s("line", { x1: L, x2: W - R, y1: y(l.v), y2: y(l.v) }), s("text", { class: "ch-mk-label", x: W - R - 4, y: y(l.v) - 3, "text-anchor": "end", text: String(l.label ?? "") })));
		drawn.push(`limit ${l.v}`);
	}
	if ((opts.slot ?? []).some((p) => fin(p?.[1]))) { svg.append(s("path", { class: "ch-line dg", "data-series": "slot", d: pathData(opts.slot, x, y) })); drawn.push("slot"); }
	if ((opts.ctrl ?? []).some((p) => fin(p?.[1]))) { svg.append(s("path", { class: "ch-line dh", "data-series": "ctrl", d: pathData(opts.ctrl, x, y) })); drawn.push("ctrl"); }
	if (opts.marker && fin(opts.marker.at)) {
		const px = x(opts.marker.at), end = px > W - 90;
		svg.append(s("g", { class: "ch-marker mk-bios bx-backout" }, s("title", { text: String(opts.marker.label ?? "") }),
			s("line", { x1: px, x2: px, y1: T, y2: H - B }), s("text", { class: "ch-mk-label", x: end ? px - 3 : px + 3, y: T + 10, "text-anchor": end ? "end" : "start", text: clipText(opts.marker.label, 24) })));
		drawn.push("marker");
	}
	container.replaceChildren(svg);
	return drawn;
}
