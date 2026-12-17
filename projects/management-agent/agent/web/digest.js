// digest.js: the console's DIGEST tab (key D; roadmap 2.4 + 2.8, Task 5; spec "Console").
//
// What it shows: the live digest "since you last looked" (facts only, never the model) by default, with the latest daily
// and weekly digests below it; "daily" and "weekly" show a stored digest, with a picker for older ones. Each digest is a row
// of headline stat tiles (a count the agent could not read is "unknown", never 0), the spoken line, the model's summary
// (stored digests only; each line was fact-checked by the agent), then one `| SECTION` block per section in the agent's
// order. The capacity block adds a small table of the window's temperatures with sparklines (/api/view/metrics) and the
// storage forecast as a table:
//   - a STORED digest draws them from the figures stored with it at build time (`capacity`, digest-wire.ts capacity_raw):
//     the broker's /v1/capacity takes an SR's size and use from XO's current list, so a live read would show today's storage
//     under an old digest's label (Task 5 review, Important 1). One stored without them says so;
//   - the LIVE view reads /api/view/capacity for its window (it ends now, so live is right there).
// The sparklines always come from /api/view/metrics: those are historical series, true for any window.
//
// Refresh (app.js repaints the shown tab every minute):
//   - a stored digest never changes, so once drawn it is not fetched again until the owner picks another one or reopens the tab;
//   - the live view is rebuilt off-screen (capacity tables, sparklines and the latest rows included) and swapped in once, so
//     the content never jumps through a "reading…" placeholder. It keeps the start it opened with (`since=` on every repaint)
//     until the tab is left and opened again (digestOpened); otherwise each repaint would record a look and shrink the window;
//   - while the page is hidden the live view is not fetched at all: opening it records the owner's look in the agent.
//
// Safety: every value from the agent is set as TEXT (h()'s `text`, i.e. textContent), never as HTML: section lines carry VM
// and job names from the broker. Generic over the sections the agent sends, so sections added later (Task 6b) render too;
// a line may be a string or { text, mark }.
//
// Task 6b (spec "Ambitions"): a standing item's marker (new / open / resolved against the previous digest of the same kind;
// sections that describe the period carry none, Ruling N) is a small tag; "new" takes the accent text colour (the one thing to skim), "resolved" is struck through. Three sections get a
// block under their lines, like capacity's tables:
//   - unusual: one row per departure (label, direction, z, since) with a sparkline of its series from /api/view/metrics,
//     started before `since` so the normal level shows first; "since at least" when the broker's look-back cut the run;
//   - runway: its lines alone (fill dates, VM room, thermal margin are sentences already);
//   - trends (weekly): small multiples, one bar chart a series over the 12 weeks (incidents, mean time to close, known-pattern
//     share, then each VM's unplanned minutes), grey bars with the newest week in the accent, a gap mark for an unknown week.
// The numbers come from the digest itself (digest-view.ts `unusual`, `trends`), checked there; series names are checked again
// here against the metrics view's shape before a request is made.

import { $, h, view, READ_TIMEOUT_MS } from "./core.js";
// Task 16 carry (ST-5, ruling FR-C1): the digest's GET reads carry the opt-in read time limit (the "view" job awaits them).
const R = { timeoutMs: READ_TIMEOUT_MS };
import { sparkline } from "./metrics.js";

/** kind: the view on show; id: a stored digest (null = the latest); anchor: the live view's start (ISO) for this opening;
 *  drawn: the stored digest now on show ("daily:<id>"), so a repaint leaves it alone; token: the newest render. */
const dstate = { kind: "since", id: null, anchor: null, drawn: null, token: 0 };
/** app.js calls this when the tab is opened from another tab: the live view starts from the last look again, and a stored
 *  digest is read again (a newer one may have been built meanwhile). */
export function digestOpened() { dstate.anchor = null; dstate.drawn = null; }

const KINDS = [["since", "since you looked"], ["daily", "daily"], ["weekly", "weekly"]];
const TILES = [["incidents_opened", "incidents opened"], ["incidents_closed", "incidents closed"], ["serious", "serious"], ["approvals_waiting", "approvals waiting"], ["due_soon", "due soon"]];
// The series each temperature row is computed from by /v1/capacity (broker metrics-wire.ts TEMP): the controller row is the
// iLO's slot sensor (hw.ctrl.slot, the one the trend rule watches), not the ssacli reading hw.ctrl.
const SENSORS = [["inlet", "Inlet", "hw.inlet"], ["cpu1", "CPU 1", "hw.cpu1"], ["cpu2", "CPU 2", "hw.cpu2"], ["ctrl", "Controller", "hw.ctrl.slot"]];
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const fig = (x, unit = "") => (isNum(x) ? `${x.toLocaleString("en-GB", { maximumFractionDigits: 1 })}${unit}` : "unknown");
const GIB = 1024 ** 3;
const hidden = () => document.visibilityState === "hidden";

/** One headline tile. "approvals waiting" above 0 takes the lime top rule (the one thing that needs the owner). */
function tile(label, value, accent) {
	return h("div", { class: `stat mini-stat dg-tile${accent ? " accent-rule" : ""}` }, h("div", { class: "label muted", text: label }), h("div", { class: "value num", text: isNum(value) ? String(value) : "unknown" }));
}
/** The markers the agent sets (digest-extra.ts markLines); anything else is shown as a plain muted tag. */
const MARKS = new Set(["new", "open", "resolved"]);
/** A `| SECTION` block: the label, its lines (a marker such as "new" as a small tag), its note, and the block `extras` holds
 *  for this section's key (capacity tables, unusual sparklines, trends small multiples), built before. */
function section(sec, extras) {
	const lines = Array.isArray(sec?.lines) ? sec.lines : [];
	const key = String(sec?.key ?? "");
	return h("div", { class: "dg-sec", "data-key": key },
		h("div", { class: "section-label", text: String(sec?.label ?? sec?.key ?? "section").toLowerCase() }),
		lines.length ? h("ul", { class: "dg-lines" }, lines.map((l) => { const mk = l?.mark ? String(l.mark) : "";
			return h("li", { class: MARKS.has(mk) ? `dg-line-${mk}` : null }, mk ? h("span", { class: `tag muted dg-mark${MARKS.has(mk) ? ` dg-mark-${mk}` : ""}`, text: mk }) : null, mk ? " " : null, h("span", { class: "dg-text", text: typeof l === "string" ? l : String(l?.text ?? "") })); }))
			: h("div", { class: "hint", text: "nothing in this period" }),
		sec?.note ? h("div", { class: "hint dg-note", text: String(sec.note) }) : null,
		extras && Object.hasOwn(extras, key) ? extras[key] : null);
}

/** A series name as the console's metrics view accepts it (ui.ts METRIC_SERIES, one name). */
const SERIES_RE = /^[a-z0-9._-]{1,80}$/;
const HOUR = 3600_000;
/** Local "12 Dec 03:00" for an ISO time (24-hour, the browser's zone: the owner's, the same as the agent's). */
const shortWhen = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)).replace(/,/g, "") : "?"; };

/** Ambition 1: the departures as a table, each with a sparkline of its series from before `since` to the window's end (one
 *  metrics request for all of them; fail-quiet, the table stands on its own). null when there is no departure. */
async function unusualBlock(d) {
	const list = (Array.isArray(d?.unusual) ? d.unusual : []).filter((u) => typeof u?.series === "string" && SERIES_RE.test(u.series) && Number.isFinite(Date.parse(u?.since ?? "")));
	if (!list.length || !d?.window?.to) return null;
	const to = Date.parse(d.window.to);
	// Start 12 hours before the earliest departure (24 when the broker's look-back cut the run) so the usual level shows first.
	const from = Math.min(...list.map((u) => Date.parse(u.since) - (u.since_clamped ? 24 : 12) * HOUR));
	const table = h("table", { class: "table compact-table dg-unusual", id: "dg-unusual" },
		h("thead", {}, h("tr", {}, ["series", "direction", "z", "since", "trend"].map((t) => h("th", { class: t === "z" ? "n" : null, text: t })))),
		h("tbody", {}, list.map((u) => h("tr", {}, h("td", { text: String(u.label ?? u.series) }), h("td", { class: "mono", text: u.direction === "down" ? "↓ low" : "↑ high" }),
			h("td", { class: "n", text: fig(u.z) }), h("td", { class: "mono", text: `${u.since_clamped ? "at least " : ""}${shortWhen(u.since)}` }),
			h("td", { class: "dg-spark", "data-series": u.series })))));
	const slot = h("div", { class: "dg-cap" }, table);
	try {
		const m = await view("metrics", `?series=${encodeURIComponent(list.map((u) => u.series).join(","))}&from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(d.window.to)}&points=96`, R);
		if (m && !m.error && Array.isArray(m.series)) {
			const by = new Map(m.series.map((s) => [s.name, s]));
			for (const td of slot.querySelectorAll(".dg-spark[data-series]")) td.replaceChildren(sparkline(by.get(td.dataset.series)?.points ?? [], { from, to, label: `${td.dataset.series} before and during the departure` }));
		}
	} catch { /* no sparklines */ }
	return slot;
}

const SVG = "http://www.w3.org/2000/svg";
const svgEl = (tag, attrs) => { const e = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); return e; };
/** One small multiple: a bar a week (oldest first), grey with the newest week in the accent; an unknown week (null) is a short
 *  dashed tick on the baseline, never a zero bar. The label and the newest value are text beside it. */
function bars(label, values, unit) {
	const w = 120, hgt = 28, pad = 1, n = Math.max(1, values.length), bw = (w - 2 * pad) / n;
	const known = values.filter((v) => typeof v === "number" && Number.isFinite(v));
	const max = Math.max(1, ...known);
	const svg = svgEl("svg", { class: "dg-wks", viewBox: `0 0 ${w} ${hgt}`, width: w, height: hgt, role: "img", "aria-label": `${label}, ${n} weeks` });
	values.forEach((v, i) => {
		const x = pad + i * bw;
		if (typeof v !== "number" || !Number.isFinite(v)) { svg.append(svgEl("line", { class: "dg-wk-none", x1: x + 1, x2: x + bw - 1, y1: hgt - 1, y2: hgt - 1 })); return; }
		const bh = Math.max(v > 0 ? 1.5 : 0.5, ((hgt - 2) * v) / max);
		svg.append(svgEl("rect", { class: i === values.length - 1 ? "dg-wk dg-wk-now" : "dg-wk", x: x + 0.5, y: hgt - 1 - bh, width: Math.max(1, bw - 1.5), height: bh }));
	});
	const last = values[values.length - 1];
	return h("div", { class: "dg-mult" }, h("div", { class: "label muted", text: label }), svg,
		h("div", { class: "hint mono num", text: `newest ${typeof last === "number" ? `${fig(last)}${unit}` : "unknown"} · highest ${known.length ? `${fig(Math.max(...known))}${unit}` : "unknown"}` }));
}
/** Ambition 4 (weekly): the small multiples. null when the digest holds no trends numbers. */
function trendsBlock(d) {
	const t = d?.trends;
	if (!t || !Array.isArray(t.weeks) || !t.weeks.length) return null;
	const col = (k) => t.weeks.map((w) => w?.[k]);
	const vms = Array.isArray(t.vms) ? t.vms : [];
	return h("div", { class: "dg-mults", id: "dg-trends" },
		bars("incidents a week", col("incidents"), ""), bars("mean time to close", col("mttc_min"), " min"), bars("known-pattern share", col("known_pct"), " %"),
		vms.map((v) => bars(`${String(v?.vm ?? "?")} unplanned`, Array.isArray(v?.minutes) ? v.minutes : [], " min")));
}

/** The capacity tables for a digest, built off-screen: its stored figures (daily, weekly) or a live read (the live view),
 *  then the sparklines for the same window from the metrics store. Returns the finished block. */
async function capacityBlock(d) {
	const slot = h("div", { class: "dg-cap", id: "dg-cap" });
	let cap = null, why = "";
	if (d.kind === "since") {
		if (d?.window?.from && d?.window?.to) {
			try { cap = await view("capacity", `?from=${encodeURIComponent(d.window.from)}&to=${encodeURIComponent(d.window.to)}`, R); } catch (e) { why = e?.message ?? "no answer"; }
		}
		if (!cap || typeof cap !== "object" || cap.error || !cap.temperature) { slot.append(h("div", { class: "hint", text: `capacity tables unavailable: ${String(cap?.error ?? (why || "no answer")).slice(0, 120)}` })); return slot; }
	} else {
		cap = d.capacity;
		if (!cap || typeof cap !== "object" || !cap.temperature) { slot.append(h("div", { class: "hint", text: "capacity figures not stored with this digest (built before they were kept, or capacity could not be read then); the lines above are what it recorded" })); return slot; }
	}
	const temp = cap.temperature ?? {};
	const tempTable = h("table", { class: "table compact-table dg-temps", id: "dg-temps" },
		h("thead", {}, h("tr", {}, ["sensor", "min", "mean", "max", "change", "trend"].map((t) => h("th", { class: ["min", "mean", "max", "change"].includes(t) ? "n" : null, text: t })))),
		h("tbody", {}, SENSORS.map(([k, label, series]) => { const t = temp[k] ?? {};
			return h("tr", {}, h("td", { text: label }), h("td", { class: "n", text: fig(t.min, " C") }), h("td", { class: "n", text: fig(t.mean, " C") }), h("td", { class: "n", text: fig(t.max, " C") }),
				h("td", { class: "n", text: isNum(t.change) ? `${t.change > 0 ? "+" : ""}${fig(t.change)} C` : String(t.note || "no earlier data").slice(0, 40) }),
				h("td", { class: "dg-spark", "data-series": series })); })));
	const srs = Array.isArray(cap.storage) ? cap.storage : [];
	const storage = srs.length ? h("table", { class: "table compact-table dg-storage", id: "dg-storage" },
		h("thead", {}, h("tr", {}, ["repository", "used", "size", "used %", "allocated", "growth a day", "full in"].map((t) => h("th", { class: t === "repository" ? null : "n", text: t })))),
		h("tbody", {}, srs.map((s) => { const f = s?.forecast ?? {};
			return h("tr", {}, h("td", { text: String(s?.name ?? "?") }), h("td", { class: "n", text: fig(s?.used_gib, " GiB") }), h("td", { class: "n", text: fig(s?.size_gib, " GiB") }), h("td", { class: "n", text: fig(s?.used_pct, " %") }),
				h("td", { class: "n", text: fig(s?.allocated_gib, " GiB") }), h("td", { class: "n", text: isNum(f.growth_per_day) ? `${fig(f.growth_per_day / GIB)} GiB` : "unknown" }),
				h("td", { class: "n", text: isNum(f.days_to_full) ? `${fig(f.days_to_full)} days` : String(f.note || "no forecast").slice(0, 40) })); })))
		: h("div", { class: "hint", text: "no storage repositories reported" });
	slot.append(h("div", { class: "label muted", text: d.kind === "since" ? "temperatures in this window" : "temperatures in this window (as stored)" }), tempTable,
		h("div", { class: "label muted", text: d.kind === "since" ? "storage forecast" : "storage forecast (as stored)" }), storage);
	// Sparklines: one metrics request for the four sensors over the digest's window; fail-quiet (the table stands on its own).
	try {
		const from = Date.parse(d.window.from), to = Date.parse(d.window.to);
		const m = await view("metrics", `?series=${encodeURIComponent(SENSORS.map((x) => x[2]).join(","))}&from=${encodeURIComponent(d.window.from)}&to=${encodeURIComponent(d.window.to)}&points=96`, R);
		if (m && !m.error && Array.isArray(m.series)) {
			const by = new Map(m.series.map((s) => [s.name, s]));
			for (const td of slot.querySelectorAll(".dg-spark[data-series]")) td.replaceChildren(sparkline(by.get(td.dataset.series)?.points ?? [], { from, to, label: `${td.dataset.series} in this window` }));
		}
	} catch { /* no sparklines */ }
	return slot;
}

/** One digest: label, window, note, spoken line, tiles, summary, sections (`extras`: the blocks under capacity, unusual and
 *  trends, already built). */
function digestBlock(d, extras) {
	const s = d?.summary;
	const w = d?.window ?? {};
	return h("div", { class: "dg-view", id: "dg-view", "data-kind": String(d?.kind ?? "") },
		h("div", { class: "section-label", id: "dg-label", text: `digest · ${String(d?.label ?? "?")}` }),
		h("div", { class: "hint mono", id: "dg-window", text: `${w.local_from ?? "?"} to ${w.local_to ?? "?"} · local time${d?.built && d.kind !== "since" ? ` · built ${String(d.built).slice(0, 16).replace("T", " ")}Z` : ""}` }),
		d?.note ? h("div", { class: "callout", id: "dg-note" }, h("span", { class: "label", text: "window changed" }), h("div", { text: String(d.note) })) : null,
		d?.spoken ? h("p", { class: "rep-spoken", id: "dg-spoken", text: String(d.spoken) }) : null,
		h("div", { class: "dg-tiles", id: "dg-tiles" }, TILES.map(([k, label]) => tile(label, d?.headline?.[k], k === "approvals_waiting" && d?.headline?.[k] > 0))),
		Array.isArray(d?.start_here) && d.start_here.length ? h("div", { class: "dg-sec", id: "dg-start" }, h("div", { class: "section-label", text: "start here" }), h("ol", { class: "dg-lines" }, d.start_here.map((t) => h("li", { text: String(t) })))) : null,
		s && Array.isArray(s.lines) ? h("div", { class: "dg-sec", id: "dg-summary" }, h("div", { class: "section-label", text: "summary · model, checked against the facts" }),
			s.lines.length ? h("ul", { class: "dg-lines" }, s.lines.map((l) => h("li", { text: String(l) }))) : h("div", { class: "hint", text: "no line passed the check" }),
			s.dropped?.count ? h("div", { class: "hint", id: "dg-dropped", text: `${s.dropped.count} summary line${s.dropped.count === 1 ? "" : "s"} dropped${Array.isArray(s.dropped.reasons) && s.dropped.reasons.length ? `: ${s.dropped.reasons.join("; ")}` : ""}` }) : null) : null,
		(Array.isArray(d?.sections) ? d.sections : []).map((sec) => section(sec, extras)));
}

/** Below the live view: the latest daily and weekly digest, one row each with its spoken line and an "open" button. */
async function latestRows() {
	const [day, week] = await Promise.all(["daily", "weekly"].map((k) => view("digest", `?kind=${k}`, R).catch((e) => ({ error: e?.message ?? "no answer" }))));
	const row = (k, d) => h("div", { class: "dg-latest-row", "data-kind": k },
		h("div", { class: "row tight" }, h("span", { class: "label", text: k }), h("span", { class: "hint", text: d?.label ?? (d?.error ? String(d.error).slice(0, 80) : "none yet") }), h("div", { class: "grow" }),
			d?.label ? h("button", { type: "button", class: "btn ghost", text: "open", onclick: () => { dstate.kind = k; dstate.id = d.id ?? null; renderDigest(); } }) : null),
		d?.spoken ? h("div", { class: "hint", text: String(d.spoken) }) : null);
	return h("div", { class: "dg-sec", id: "dg-latest" }, h("div", { class: "section-label", text: "latest stored digests" }), row("daily", day), row("weekly", week));
}

export async function renderDigest() {
	const kind = dstate.kind, key = `${kind}:${dstate.id ?? ""}`;
	// A stored digest already on show never changes: the minute's repaint leaves it (and the owner's scroll) alone.
	if (kind !== "since" && dstate.drawn === key && $("#dg-view")) return;
	// The live view records the owner's look when it is fetched: never while the page is hidden (a browser restoring tabs).
	if (kind === "since" && hidden()) return;
	const token = ++dstate.token;
	const q = kind === "since" ? `?kind=since${dstate.anchor ? `&since=${encodeURIComponent(dstate.anchor)}` : ""}` : `?kind=${kind}${dstate.id ? `&id=${encodeURIComponent(dstate.id)}` : ""}`;
	let d = null, why = "";
	try { d = await view("digest", q, R); } catch (e) { why = e?.message ?? "no answer"; }
	if (token !== dstate.token) return;
	const body = $("#tab-digest");
	if (d?.mode === "off") {
		dstate.drawn = null;
		body.replaceChildren(h("div", { id: "digest" }, h("div", { class: "section-label", text: "digest" }),
			h("div", { class: "hint", id: "digest-off", text: "digest off: AGENT_DIGEST=off in model.conf, so no digest is built and none is shown." })));
		return;
	}
	if (kind === "since" && d?.window?.from && !dstate.anchor) dstate.anchor = d.window.from;
	// Everything below is built off-screen and swapped in once (no placeholder, no jump).
	const seg = h("div", { class: "seg", role: "group", "aria-label": "Digest kind" }, KINDS.map(([k, label]) =>
		h("button", { type: "button", class: `seg-opt${k === kind ? " active" : ""}`, "data-kind": k, "aria-pressed": k === kind ? "true" : "false", text: label, onclick: () => { dstate.kind = k; dstate.id = null; renderDigest(); } })));
	const ok = d && !d.error;
	const [list, cap, unusual, latest] = await Promise.all([
		kind !== "since" ? view("digests", `?kind=${kind}`, R).catch(() => null) : null,
		ok ? capacityBlock(d) : null,
		ok ? unusualBlock(d) : null,
		kind === "since" ? latestRows() : null,
	]);
	const extras = { capacity: cap, unusual, trends: ok ? trendsBlock(d) : null };
	if (token !== dstate.token) return;
	// The picker of older stored digests (newest first, labelled "week to Monday <date>").
	let pick = null;
	const items = Array.isArray(list?.items) ? list.items : [];
	if (items.length) {
		pick = h("select", { class: "input dg-pick", id: "dg-pick", "aria-label": `Older ${kind} digests`, onchange: (ev) => { dstate.id = ev.target.value || null; renderDigest(); } },
			items.map((it) => { const o = h("option", { value: String(it.id), text: String(it.label ?? it.id) }); if ((dstate.id ?? d?.id) === it.id) o.selected = true; return o; }));
	}
	const main = ok ? digestBlock(d, extras) : h("div", { class: "hint", id: "dg-none", text: kind === "since" ? `The live digest did not load: ${String(d?.error ?? why).slice(0, 160)}` : `No ${kind} digest to show: ${String(d?.error ?? why).slice(0, 160)}. One is built at 09:00 local${kind === "weekly" ? " on Mondays" : ""}.` });
	body.replaceChildren(h("div", { id: "digest", class: "dg" }, h("div", { class: "row tight dg-bar" }, seg, pick), main, latest));
	dstate.drawn = kind !== "since" && ok ? key : null;
}
