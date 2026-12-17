// chartblock.js: chart blocks in the agent chat (Atlas phase 2, Task 14; design §5.3 and §12 Q4).
//
// The model may write a fenced block
//     ```chart
//     {"series": ["vm.<uuid>.cpu", "hw.inlet"], "from": "2026-12-14T12:00:00Z", "to": "2026-12-14T18:00:00Z"}
//     ```
// or the same with "range": "1h"|"6h"|"24h"|"48h"|"7d"|"30d" instead of from/to. The model chooses WHAT to show; the data never
// comes from its text: the console reads the series from the broker's metrics route ("metrics" view, the same route the host
// tab's trends chart uses) and draws them with metrics.js's chart(), inside a frame only this module makes (class chartblock,
// attribute data-console-chart), captioned with the provenance: "drawn by the console from broker data · <series> · <interval>".
//
// Rules this file keeps:
//   * Strict spec (parseChartSpec): a JSON object with exactly the keys above; 1..6 distinct series, each ONE name of the
//     metrics route's shape (ui.ts METRIC_SERIES without the wildcard, as digest-view.ts SERIES_RE); from/to in the route's own
//     ISO form (ui.ts ISO_8601: the route silently DROPS a looser time and the broker then answers its default range, which would
//     put the wrong hours under an absolute caption), from < to; or one range of the list. Anything else: null (shown as code).
//   * Existence: every series must be in the broker's `?list=1` answer (read once per scope, lazily, on the first block that
//     comes into view); otherwise the block falls back to the JSON as code with "not drawn: unknown series …".
//   * Provenance (§12 Q4): an absolute block always draws its own interval, so reopening yesterday's conversation draws
//     yesterday's hours; a relative one is labelled a live window drawn now (HH:MM UTC), so it never passes for the hours the
//     message was written in. Times in the caption are UTC and say so.
//   * Budget: at most CHART_LIMIT (6) blocks per scope ("view": chat.js makes one per opened conversation and resets it when a
//     conversation opens) take a slot when they are BUILT; the 7th and later show "not drawn: 6 charts per view" and a "draw"
//     button (the owner's explicit click goes past the limit). A block with a slot fetches only when it first comes into view
//     (one IntersectionObserver per scope). The list read is one more request per scope, counted apart from the six.
//   * Never a streamed block: the caller hands over only a CLOSED fence of a durable entry (richtext.js with chat.js's context;
//     the activity strip's partial uses an inert context that keeps chart fences as code).
//   * Everything from the model or the broker (series names, VM labels, the raw JSON) reaches the page as text (textContent,
//     h()'s text), never parsed as markup; no style attribute (CSS classes only; the chart's own SVG uses attributes, as metrics.js does).
//   * Import-clean: no DOM, observer or timer at import (web-dev/chartblock-units-test.mjs imports it in Node).

import { h, view, READ_TIMEOUT_MS } from "./core.js";
import { chart, unitOf, seriesClass } from "./metrics.js";

/** Charts fetched per view (scope) without the owner's click. */
export const CHART_LIMIT = 6;
/** The relative windows a block may ask for, in ms. */
export const CHART_RANGES = { "1h": 3600_000, "6h": 6 * 3600_000, "24h": 24 * 3600_000, "48h": 48 * 3600_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };
/** Points asked for per series (as the trends chart); the route clamps to 10..1000. */
const POINTS = 300;
/** A block longer than this is not a chart spec (a spec of six 80-character names is well under it). */
const MAX_RAW = 2000;
/** One series name of the metrics route's shape (ui.ts METRIC_SERIES, one name, no wildcard; digest-view.ts SERIES_RE). */
const SERIES_RE = /^[a-z0-9._-]{1,80}$/;
/** The metrics route's time form (ui.ts ISO_8601): anything looser is dropped by the route, so it is refused here. */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const STEP_WORDS = { raw: "30-second readings", "5m": "5-minute means", "1h": "hourly means" };
const VM_METRICS = { cpu: "CPU, % of its own vCPUs", mem_used_mib: "memory used", disk_read_bps: "disk read", disk_write_bps: "disk write", net_rx_bps: "net in", net_tx_bps: "net out" };

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** A valid ISO time of the route's form whose calendar fields are real (Date.parse rolls 2026-02-30 over; this refuses it). */
function isoMs(v) {
	if (typeof v !== "string" || !ISO_8601.test(v)) return null;
	const ms = Date.parse(v);
	if (!fin(ms)) return null;
	const [y, mo, d] = v.slice(0, 10).split("-").map(Number), [hh, mi] = v.slice(11, 16).split(":").map(Number);
	if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate() || hh > 23 || mi > 59) return null;
	return ms;
}

/**
 * The block's spec, or null. Pure. raw: the fence's text. Returns { series, from, to } or { series, range } with only those keys
 * (the original strings kept), so the caller can never smuggle anything else through.
 */
export function parseChartSpec(raw) {
	if (typeof raw !== "string" || raw.length > MAX_RAW) return null;
	let o;
	try { o = JSON.parse(raw); } catch { return null; }
	if (!o || typeof o !== "object" || Array.isArray(o)) return null;
	const keys = Object.keys(o);
	if (own(o, "__proto__") || !keys.includes("series")) return null;
	const s = o.series;
	if (!Array.isArray(s) || s.length < 1 || s.length > CHART_LIMIT || !s.every((n) => typeof n === "string" && SERIES_RE.test(n)) || new Set(s).size !== s.length) return null;
	if (keys.length === 2 && keys.includes("range")) return typeof o.range === "string" && own(CHART_RANGES, o.range) ? { series: [...s], range: o.range } : null;
	if (keys.length === 3 && keys.includes("from") && keys.includes("to")) {
		const a = isoMs(o.from), b = isoMs(o.to);
		return a !== null && b !== null && a < b ? { series: [...s], from: o.from, to: o.to } : null;
	}
	return null;
}

/** The window a spec draws, in ms: an absolute spec its own interval; a relative one the range ending at `now`. Pure. */
export function chartWindow(spec, now) {
	if (spec.range) return { from: now - CHART_RANGES[spec.range], to: now };
	return { from: Date.parse(spec.from), to: Date.parse(spec.to) };
}

const pad2 = (n) => String(n).padStart(2, "0");
// Dates dotted as the console writes them (Intersect: 2026.12.14), clock times 24-hour; everything in UTC.
const utcDay = (d) => `${d.getUTCFullYear()}.${pad2(d.getUTCMonth() + 1)}.${pad2(d.getUTCDate())}`;
const utcHm = (d) => `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;

/** The chart's time-axis labels in UTC (metrics.js chart's opts.timeFmt), so the axis agrees with the UTC caption: HH:MM for a
 *  span up to 48 h, MM.DD above (as metrics.js fmtTime, which is browser-local). */
export function fmtTimeUtc(ms, spanMs) {
	const d = new Date(ms);
	return spanMs <= 48 * 3600_000 ? utcHm(d) : `${pad2(d.getUTCMonth() + 1)}.${pad2(d.getUTCDate())}`;
}

/**
 * The provenance caption. Pure; UTC, so it reads the same on every machine.
 *   absolute: "drawn by the console from broker data · <series> · 2026.12.14 12:00–18:00 UTC" (both dates when they differ)
 *   relative: "drawn by the console from broker data · <series> · live window, drawn now 18:04 UTC" (the range asked for is in
 *             the block's meta line: "last 6h")
 */
export function chartCaption(spec, drawnAt) {
	const head = `drawn by the console from broker data · ${spec.series.join(", ")}`;
	if (spec.range) return `${head} · live window, drawn now ${utcHm(new Date(drawnAt))} UTC`;
	const a = new Date(Date.parse(spec.from)), b = new Date(Date.parse(spec.to));
	const end = utcDay(a) === utcDay(b) ? utcHm(b) : `${utcDay(b)} ${utcHm(b)}`;
	return `${head} · ${utcDay(a)} ${utcHm(a)}–${end} UTC`;
}

/**
 * A fresh scope (one per view: chat.js keeps one per conversation view). used: slots taken; gen: bumped by resetScope, so an
 * answer that lands after a reset draws nothing; list: the cached `?list=1` promise; io: the scope's observer (made lazily).
 * onReplace(old, node) (optional, Atlas Task 15): called when a block's frame is swapped for another node (an unknown series falls
 * back to the JSON as code), so a caller that watches the frame's size (chat.js keeps a reader's place when a block grows in
 * place, ruling T9-e) can watch the new node instead.
 */
export function chartScope(opts = {}) { return { used: 0, gen: 0, list: null, io: null, onReplace: typeof opts.onReplace === "function" ? opts.onReplace : null }; }
/** Take one of the scope's CHART_LIMIT slots (true) or none is left (false). */
export function takeSlot(scope) { if (scope.used >= CHART_LIMIT) return false; scope.used++; return true; }
/** A view started again: six slots again, the list read again, and blocks of the old generation never fetch or draw. */
export function resetScope(scope) { scope.used = 0; scope.gen++; scope.list = null; scope.io?.disconnect(); scope.io = null; }
/**
 * The blocks under `root` are about to be thrown away (Atlas Task 15: chat.js redraws a body made before the first fleet read once
 * the names are known; the redraw reuses the old blocks by their text, and calls this for the ones still left under the old body):
 * each gives back the slot it took, leaves the scope's observer and never fetches or draws. Blocks elsewhere in the scope are
 * untouched (no generation change).
 */
export function releaseBlocks(root, scope) {
	for (const fig of root?.querySelectorAll?.("figure.chartblock") ?? []) {
		if (fig.__chartDead) continue;
		fig.__chartDead = true;
		if (fig.__chartSlot) scope.used = Math.max(0, scope.used - 1);
		delete fig.__chartLoad;
		scope.io?.unobserve(fig);
	}
}

/** The broker's series names as a Set, read once per scope; null when the read failed (the next block tries again). */
async function seriesList(scope) {
	if (!scope.list) {
		const p = view("metrics", "?list=1", { timeoutMs: READ_TIMEOUT_MS }).then((a) => (a && !a.error && !a.off && Array.isArray(a.names) ? new Set(a.names.filter((n) => typeof n === "string")) : null), () => null);
		scope.list = p;
		p.then((set) => { if (!set && scope.list === p) scope.list = null; });
	}
	return scope.list;
}

/**
 * Read a spec's data. Never throws. Returns { state, from, to, answer?, unknown? }:
 *   "unknown"      a series the broker's list does not have (nothing else fetched)
 *   "unavailable"  the list or the data could not be read, or the store answered an error / off
 *   "empty"        an answer with no reading in the window
 *   "drawn"        an answer to draw (answer: the broker's { series, markers, labels }); missing: the spec's series the answer
 *                  did not carry (named in the meta line, never dropped silently)
 */
export async function loadChart(spec, scope, now) {
	const { from, to } = chartWindow(spec, now);
	const names = await seriesList(scope);
	if (!names) return { state: "unavailable", from, to };
	const unknown = spec.series.filter((n) => !names.has(n));
	if (unknown.length) return { state: "unknown", from, to, unknown };
	let a;
	try {
		a = await view("metrics", `?series=${encodeURIComponent(spec.series.join(","))}&from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}&points=${POINTS}`, { timeoutMs: READ_TIMEOUT_MS }); // (C1/ST-5: a hung read ends as "unavailable", with "try again")
	} catch { return { state: "unavailable", from, to }; }
	if (!a || typeof a !== "object" || a.error || a.off || !Array.isArray(a.series)) return { state: "unavailable", from, to };
	// Only the series the spec asked for are drawn, each once, whatever else the answer carries.
	const seen = new Set();
	const series = a.series.filter((sr) => sr && spec.series.includes(sr.name) && Array.isArray(sr.points) && !seen.has(sr.name) && seen.add(sr.name));
	const hasValue = (sr) => sr.points.some((p) => Array.isArray(p) && fin(p[0]) && fin(p[1]));
	if (!series.some(hasValue)) return { state: "empty", from, to };
	const missing = spec.series.filter((n) => !series.some((sr) => sr.name === n && hasValue(sr)));
	return { state: "drawn", from, to, missing, answer: { series, markers: Array.isArray(a.markers) ? a.markers : [], labels: a.labels && typeof a.labels === "object" ? a.labels : {} } };
}

/**
 * How much of the WINDOW a series' answer covers (fix round 1, review I1). Pure. The broker sends ONE null per run of empty
 * buckets and nothing before the first or after the last reading (metrics.ts withGaps, bucketPoints), so the answer's own point
 * count says nothing about coverage. Instead the window [from, to] is cut into buckets as the broker cuts a capped answer:
 * width = max(the series' step, ceil((to - from + 1) / points)), where the step is 300 s for "5m", 3600 s for "1h", and for "raw"
 * the median spacing of consecutive readings (or the collector's cadence when there are fewer than two: 60 s for vm.*, 30 s for
 * the hardware series). expected = the window's whole buckets (a partial last bucket shorter than one step only when it holds a
 * reading: fix round 2); present = expected buckets holding at least one non-null reading.
 * A window reaching past now or before the store's retention counts those stretches as empty, which is what the plot shows.
 * Returns { present, expected, width } (width in ms).
 */
export function coverage(sr, from, to, points = POINTS) {
	const pts = (Array.isArray(sr?.points) ? sr.points : []).filter((p) => Array.isArray(p) && fin(p[0]) && fin(p[1]) && p[0] >= from && p[0] <= to);
	let step = sr?.step === "5m" ? 300_000 : sr?.step === "1h" ? 3600_000 : 0;
	if (!step) {
		const gaps = [];
		for (let i = 1; i < pts.length; i++) gaps.push(pts[i][0] - pts[i - 1][0]);
		gaps.sort((a, b) => a - b);
		step = gaps.length && gaps[Math.floor(gaps.length / 2)] > 0 ? gaps[Math.floor(gaps.length / 2)] : String(sr?.name).startsWith("vm.") ? 60_000 : 30_000;
	}
	const width = Math.max(step, Math.ceil((to - from + 1) / points));
	// Fix round 2 (re-review I1): only buckets whose whole span lies inside the window are expected. The window's last bucket is
	// usually PARTIAL (a clock off the sample grid leaves a few seconds after the last full bucket, where no reading can be yet):
	// it counts only when it is at least one step long (a reading was due in it) or actually holds a reading.
	const span = to - from + 1, whole = Math.floor(span / width), partial = span - whole * width;
	const filled = new Set(pts.map((p) => Math.floor((p[0] - from) / width)));
	const expected = Math.max(1, whole + (partial > 0 && (partial >= step || filled.has(whole)) ? 1 : 0));
	const present = [...filled].filter((b) => b < expected).length;
	return { present, expected, width };
}
/** A bucket width in words: "30-second", "5-minute", "2.4-hour". */
function widthWords(ms) {
	const s = ms / 1000;
	return s < 120 ? `${Math.round(s)}-second` : s < 7200 ? `${+(s / 60).toFixed(1)}-minute` : `${+(s / 3600).toFixed(1)}-hour`;
}
/** The coverage words for the meta line. items: [{ c: coverage(), label }]. One phrase when every series has the same figure,
 *  else each series named: "readings in 68 of 72 5-minute buckets" / "readings: CPU 2 of 4 30-second buckets · …". */
export function coverageText(items) {
	const one = (c) => `${c.present} of ${c.expected} ${widthWords(c.width)} buckets`;
	if (!items.length) return "";
	const first = one(items[0].c);
	if (items.every((it) => one(it.c) === first)) return `readings in ${first}`;
	return `readings: ${items.map((it) => `${it.label} ${one(it.c)}`).join(" · ")}`;
}

/** A legend line for a series: the VM's name from the broker's labels (text) and the metric in words; hardware names as they are. */
function seriesText(name, labels) {
	const m = /^vm\.([^.]+)\.(.+)$/.exec(name);
	if (!m) return name;
	const label = typeof labels[`vm.${m[1]}`] === "string" ? labels[`vm.${m[1]}`].slice(0, 40) : `${m[1].slice(0, 8)} (removed or renamed)`;
	return `${label} · ${VM_METRICS[m[2]] ?? m[2]}`;
}

/** The JSON as code (an invalid spec, or an unknown series), with the reason when there is one. */
function codeFallback(raw, why) {
	const fb = h("div", { class: "chartblock-fallback", "data-chart": "fallback" },
		why ? h("div", { class: "hint chartblock-why", text: why }) : null,
		h("pre", { class: "code" }, h("code", { class: "lang-json", text: raw })));
	fb.__chartRaw = raw; // (the fence's text: chat.js reuses a block by it when it draws a body again)
	return fb;
}

/**
 * The block for a fence. spec: ignored beyond a hint (the block re-validates from `raw`, so a caller can never hand it an
 * unchecked object); raw: the fence's text; scope: the view's chartScope(). Returns the console's frame, or the JSON as code
 * when the spec is invalid. data-chart on the frame: waiting | loading | capped | drawn | empty | unavailable.
 */
export function chartBlock(spec, raw, scope) {
	const sp = parseChartSpec(raw);
	if (!sp) return codeFallback(String(raw ?? ""), null);
	const gen = scope.gen;
	const plot = h("div", { class: "chartblock-plot" });
	const status = h("div", { class: "hint chartblock-status" });
	const legend = h("ul", { class: "trend-legend chartblock-legend" });
	const meta = h("div", { class: "hint chartblock-meta" });
	const foot = h("div", { class: "chartblock-foot" });
	const fig = h("figure", { class: "chartblock", "data-console-chart": "", "data-chart": "waiting" },
		// (final review D7, TRI-12: a " · " between the two words, so copying and screen readers get "BROKER METRICS · requested
		// by the agent", not the two run together)
		h("div", { class: "chartblock-head" }, h("span", { class: "chartblock-src", text: "BROKER METRICS" }), h("span", { class: "chartblock-sep", text: " · " }), h("span", { class: "chartblock-by", text: "requested by the agent" })),
		status, plot, legend, meta, foot);
	// (TRI-12: the caption is the FIGURE's own figcaption, its last direct child, so the figure is named by it; the foot row keeps
	// only the buttons, try again and draw. A block with buttons has no caption element at all.)
	let capEl = null;
	const caption = (text) => { foot.replaceChildren(); capEl ??= h("figcaption", { class: "chartblock-caption" }); capEl.textContent = text; fig.append(capEl); };
	const footOnly = (...kids) => { capEl?.remove(); foot.replaceChildren(...kids); };
	fig.__chartRaw = String(raw); // (the fence's text: chat.js reuses a block by it when it draws a body again)
	const set = (state, words = "") => { fig.dataset.chart = state; status.textContent = words; };
	const stale = () => scope.gen !== gen || fig.__chartDead === true;

	async function load() {
		if (stale()) return;
		set("loading", "reading broker data");
		footOnly();
		const now = Date.now();
		const r = await loadChart(sp, scope, now);
		if (stale()) return;
		// Taken off the page while its data was on the way (Atlas Task 15: chat.js keeps a switched-away conversation's nodes and
		// re-attaches them): wait again, keeping the slot, and load once it is in view again (nothing is drawn into a detached node).
		if (!fig.isConnected) { set("waiting", "drawn when it comes into view"); arm(); return; }
		if (r.state === "unknown") {
			const fb = codeFallback(raw, `not drawn: unknown series ${r.unknown.join(", ")}`);
			fig.replaceWith(fb);
			scope.onReplace?.(fig, fb);
			return;
		}
		if (r.state === "unavailable") {
			set("unavailable", "not drawn: broker metrics unavailable");
			footOnly(h("button", { type: "button", class: "btn chartblock-retry", text: "try again", onclick: () => { load(); } }));
			return;
		}
		if (r.state === "empty") { set("empty", "no readings in this window"); caption(chartCaption(sp, now)); return; }
		const { series, markers, labels } = r.answer;
		const res = chart(plot, series.filter((sr) => !r.missing.includes(sr.name)), markers, { from: r.from, to: r.to }, { timeFmt: fmtTimeUtc });
		const shown = series.filter((sr) => res.drawn.includes(sr.name));
		set("drawn");
		legend.replaceChildren(...shown.map((sr, i) => h("li", { class: seriesClass(i, shown.length) }, h("span", { class: "sw" }), " ", seriesText(sr.name, labels))));
		// The meta line: the step, how much of the WINDOW holds readings (coverage: gaps are drawn as breaks, never joined, and
		// counted here as empty buckets), and what was not drawn.
		const steps = [...new Set(shown.map((sr) => STEP_WORDS[sr.step] ?? "readings"))].join(", ");
		const cov = coverageText(shown.map((sr) => ({ c: coverage(sr, r.from, r.to), label: seriesText(sr.name, labels) })));
		const skipped = series.filter((sr) => !res.drawn.includes(sr.name) && !r.missing.includes(sr.name));
		meta.textContent = [sp.range ? `last ${sp.range}` : "", steps, cov, `retrieved ${utcHm(new Date(now))} UTC`,
			skipped.length ? `not drawn (at most two units per chart): ${skipped.map((sr) => `${seriesText(sr.name, labels)} (${unitOf(sr.name) || "value"})`).join(", ")}` : "",
			r.missing.length ? `no readings: ${r.missing.map((n) => seriesText(n, labels)).join(", ")}` : ""].filter(Boolean).join(" · ");
		caption(chartCaption(sp, now));
	}

	if (!takeSlot(scope)) {
		set("capped", `not drawn: ${CHART_LIMIT} charts per view`);
		footOnly(h("button", { type: "button", class: "btn chartblock-draw", text: "draw", onclick: () => { scope.used++; fig.__chartSlot = true; load(); } }));
		return fig;
	}
	fig.__chartSlot = true; // (releaseBlocks gives it back)
	set("waiting", "drawn when it comes into view");
	if (typeof IntersectionObserver !== "function") { queueMicrotask(load); return fig; }
	arm();
	return fig;

	/** Load when the frame first comes into view (the scope's one observer, made lazily). */
	function arm() {
		if (typeof IntersectionObserver !== "function" || stale()) return;
		if (!scope.io) {
			scope.io = new IntersectionObserver((items, io) => {
				for (const it of items) if (it.isIntersecting) { io.unobserve(it.target); it.target.__chartLoad?.(); }
			}, { rootMargin: "0px" });
		}
		fig.__chartLoad = () => { delete fig.__chartLoad; load(); };
		scope.io.observe(fig);
	}
}

/**
 * RichCtx.chart for richtext.js (which comes before this module in the bundle ORDER, so it cannot import the parser): returns the
 * frame for a valid spec, or null when `raw` is not a valid spec (richtext then renders the fence as an ordinary code block).
 * chat.js: `chart: richChart(scope)` with the open conversation's scope.
 */
export function richChart(scope) { return (_spec, raw) => (parseChartSpec(raw) ? chartBlock(null, raw, scope) : null); }
