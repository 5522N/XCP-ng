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
	svg.append(s("path", { class: "spark-line", d: pathData(points, x, y) }));
	return svg;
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

const MARKER_KINDS = new Set(["plan", "boot", "firmware", "bios", "broker", "hardware"]);
const clipText = (v, n) => { const t = String(v ?? ""); return t.length > n ? `${t.slice(0, n)}…` : t; };
/** At most two units are drawn per chart (left and right axis); the rest are returned so the caller can say so. */
export function chooseUnits(series) {
	const units = [];
	for (const sr of series) { const u = unitOf(sr.name); if (!units.includes(u)) units.push(u); }
	return { drawn: units.slice(0, 2), skipped: units.slice(2) };
}

/** Draw the trends chart into `container` (its children are replaced). series: the broker's [{ name, step, points }]; markers:
 *  [{ at, kind, label }]; range: { from, to } in ms.
 *  Returns { drawn: [series names], skipped: [units not drawn] }. One path per drawn series; each unit gets its own y scale
 *  (the first on the left axis, the second on the right); markers are vertical lines with a short label and the class
 *  mk-<kind>. */
export function chart(container, series, markers, range) {
	const W = 640, H = 274, L = 58, R = 58, T = 48, B = 26; // T: room above the frame for two rows of marker labels and the unit titles
	const { drawn: units, skipped } = chooseUnits(series);
	const shown = series.filter((sr) => units.includes(unitOf(sr.name)));
	const svg = s("svg", { class: "trend-svg", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "history chart", preserveAspectRatio: "xMidYMid meet" });
	const { from, to } = range, span = Math.max(1, to - from);
	const x = (t) => L + ((t - from) / span) * (W - L - R);
	// Plot area frame and time ticks.
	svg.append(s("rect", { class: "ch-frame", x: L, y: T, width: W - L - R, height: H - T - B }));
	for (let i = 0; i <= 4; i++) {
		const t = from + (span * i) / 4, px = x(t);
		svg.append(s("line", { class: "ch-grid", x1: px, x2: px, y1: T, y2: H - B }), s("text", { class: "ch-tick ch-x", x: px, y: H - 8, "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle", text: fmtTime(t, span) }));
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
	// Series paths: the colour class follows the position in the chart's own list (seriesClass: grey plus one lime highlight
	// for up to two series, the categorical --data-1..6 for more).
	shown.forEach((sr, i) => {
		const sc = scales.find((q) => q.u === unitOf(sr.name));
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
		const w = txt.length * CH, end = px + 3 + w > W - 4, x0 = end ? px - 3 - w : px + 3; // right-aligned near the right edge
		const row = rows.findIndex((spans) => spans.every(([a, b]) => x0 + w + GAP <= a || x0 >= b + GAP));
		if (row >= 0) rows[row].push([x0, x0 + w]);
		svg.append(s("g", { class: `ch-marker mk-${kind}` },
			s("title", { text: full }),
			s("line", { x1: px, x2: px, y1: row >= 0 ? 14 + row * 13 : T, y2: H - B }),
			row >= 0 ? s("text", { class: "ch-mk-label", x: end ? px - 3 : px + 3, y: 11 + row * 13, "text-anchor": end ? "end" : "start", text: txt }) : null));
	});
	// The unit names above the axes.
	units.forEach((u, ui) => svg.append(s("text", { class: "ch-unit", x: ui === 0 ? L : W - R, y: T - 8, "text-anchor": ui === 0 ? "start" : "end", text: u || "value" })));
	container.replaceChildren(svg);
	return { drawn: shown.map((sr) => sr.name), skipped };
}
