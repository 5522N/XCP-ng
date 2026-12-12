// digest.js: the console's DIGEST tab (key D; roadmap 2.4 + 2.8, Task 5; spec "Console").
//
// What it shows: the live digest "since you last looked" (facts only, never the model) by default, with the latest daily
// and weekly digests below it; "daily" and "weekly" show a stored digest, with a picker for older ones. Each digest is a row
// of headline stat tiles (a count the agent could not read is "unknown", never 0), the spoken line, the model's summary
// (stored digests only; each line was fact-checked by the agent), then one `| SECTION` block per section in the agent's
// order. The capacity block adds a small table of the window's temperatures with sparklines (/api/view/metrics) and the
// storage forecast as a table, both read for the digest's own window (/api/view/capacity, the broker's /v1/capacity).
//
// Data: /api/view/digest?kind=since|daily|weekly[&id=][&since=ISO] and /api/view/digests?kind= (agent src/ui.ts,
// src/digest-view.ts). Opening the live view records the owner's look in the agent. The tab repaints every minute (app.js),
// so the live view keeps the start it opened with (`since=` on every repaint) until the tab is left and opened again
// (digestOpened); otherwise each repaint would record a look and shrink the window to a minute.
//
// Safety: every value from the agent is set as TEXT (h()'s `text`, i.e. textContent), never as HTML: section lines carry VM
// and job names from the broker. Generic over the sections the agent sends, so sections added later (Task 6b) render too;
// a line may be a string or { text, mark }.

import { $, h, view } from "./core.js";
import { sparkline } from "./metrics.js";

/** kind: the view on show; id: a stored digest (null = the latest); anchor: the live view's start (ISO) for this opening. */
const dstate = { kind: "since", id: null, anchor: null, token: 0 };
/** app.js calls this when the tab is opened from another tab: the next live view starts from the last look again. */
export function digestOpened() { dstate.anchor = null; }

const KINDS = [["since", "since you looked"], ["daily", "daily"], ["weekly", "weekly"]];
const TILES = [["incidents_opened", "incidents opened"], ["incidents_closed", "incidents closed"], ["serious", "serious"], ["approvals_waiting", "approvals waiting"], ["due_soon", "due soon"]];
const SENSORS = [["inlet", "Inlet", "hw.inlet"], ["cpu1", "CPU 1", "hw.cpu1"], ["cpu2", "CPU 2", "hw.cpu2"], ["ctrl", "Controller", "hw.ctrl"]];
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const fig = (x, unit = "") => (isNum(x) ? `${x.toLocaleString("en-GB", { maximumFractionDigits: 1 })}${unit}` : "unknown");
const GIB = 1024 ** 3;

/** One headline tile. "approvals waiting" above 0 takes the lime top rule (the one thing that needs the owner). */
function tile(label, value, accent) {
	return h("div", { class: `stat mini-stat dg-tile${accent ? " accent-rule" : ""}` }, h("div", { class: "label muted", text: label }), h("div", { class: "value num", text: isNum(value) ? String(value) : "unknown" }));
}
/** A `| SECTION` block: the label, its lines (a marker such as "new" as a small tag), its note. */
function section(sec) {
	const lines = Array.isArray(sec?.lines) ? sec.lines : [];
	return h("div", { class: "dg-sec", "data-key": String(sec?.key ?? "") },
		h("div", { class: "section-label", text: String(sec?.label ?? sec?.key ?? "section").toLowerCase() }),
		lines.length ? h("ul", { class: "dg-lines" }, lines.map((l) => h("li", {}, l?.mark ? h("span", { class: "tag muted dg-mark", text: String(l.mark) }) : null, l?.mark ? " " : null, h("span", { text: typeof l === "string" ? l : String(l?.text ?? "") }))))
			: h("div", { class: "hint", text: "nothing in this period" }),
		sec?.note ? h("div", { class: "hint dg-note", text: String(sec.note) }) : null,
		sec?.key === "capacity" ? h("div", { class: "dg-cap", id: "dg-cap" }, h("span", { class: "hint", text: "reading capacity for this window…" })) : null);
}

/** The capacity tables for the digest's window: temperatures with sparklines, then the storage forecast. */
async function fillCapacity(d, token) {
	const slot = $("#dg-cap");
	if (!slot || !d?.window?.from || !d?.window?.to) { slot?.replaceChildren(); return; }
	const q = `?from=${encodeURIComponent(d.window.from)}&to=${encodeURIComponent(d.window.to)}`;
	let cap = null, why = "";
	try { cap = await view("capacity", q); } catch (e) { why = e?.message ?? "no answer"; }
	if (token !== dstate.token || !document.contains(slot)) return;
	if (!cap || typeof cap !== "object" || cap.error || !cap.temperature) { slot.replaceChildren(h("div", { class: "hint", text: `capacity tables unavailable: ${String(cap?.error ?? why ?? "no answer").slice(0, 120)}` })); return; }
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
	slot.replaceChildren(h("div", { class: "label muted", text: "temperatures in this window" }), tempTable, h("div", { class: "label muted", text: "storage forecast" }), storage);
	// Sparklines: one metrics request for the four sensors over the same window; fail-quiet (the table already says it all).
	try {
		const from = Date.parse(d.window.from), to = Date.parse(d.window.to);
		const m = await view("metrics", `?series=${encodeURIComponent(SENSORS.map((x) => x[2]).join(","))}&from=${encodeURIComponent(d.window.from)}&to=${encodeURIComponent(d.window.to)}&points=96`);
		if (token !== dstate.token || !m || m.error || !Array.isArray(m.series)) return;
		const by = new Map(m.series.map((s) => [s.name, s]));
		for (const td of slot.querySelectorAll(".dg-spark[data-series]")) td.replaceChildren(sparkline(by.get(td.dataset.series)?.points ?? [], { from, to, label: `${td.dataset.series} in this window` }));
	} catch { /* no sparklines: the table stands on its own */ }
}

/** One digest: label, window, note, spoken line, tiles, summary, sections. */
function digestBlock(d) {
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
		(Array.isArray(d?.sections) ? d.sections : []).map(section));
}

/** Below the live view: the latest daily and weekly digest, one row each with its spoken line and an "open" button. */
async function latestRows(token) {
	const [day, week] = await Promise.all(["daily", "weekly"].map((k) => view("digest", `?kind=${k}`).catch((e) => ({ error: e?.message ?? "no answer" }))));
	if (token !== dstate.token) return null;
	const row = (k, d) => h("div", { class: "dg-latest-row", "data-kind": k },
		h("div", { class: "row tight" }, h("span", { class: "label", text: k }), h("span", { class: "hint", text: d?.label ?? (d?.error ? String(d.error).slice(0, 80) : "none yet") }), h("div", { class: "grow" }),
			d?.label ? h("button", { type: "button", class: "btn ghost", text: "open", onclick: () => { dstate.kind = k; dstate.id = d.id ?? null; renderDigest(); } }) : null),
		d?.spoken ? h("div", { class: "hint", text: String(d.spoken) }) : null);
	return h("div", { class: "dg-sec", id: "dg-latest" }, h("div", { class: "section-label", text: "latest stored digests" }), row("daily", day), row("weekly", week));
}

export async function renderDigest() {
	const token = ++dstate.token, kind = dstate.kind;
	const q = kind === "since" ? `?kind=since${dstate.anchor ? `&since=${encodeURIComponent(dstate.anchor)}` : ""}` : `?kind=${kind}${dstate.id ? `&id=${encodeURIComponent(dstate.id)}` : ""}`;
	let d = null, why = "";
	try { d = await view("digest", q); } catch (e) { why = e?.message ?? "no answer"; }
	if (token !== dstate.token) return;
	const body = $("#tab-digest");
	if (d?.mode === "off") {
		body.replaceChildren(h("div", { id: "digest" }, h("div", { class: "section-label", text: "digest" }),
			h("div", { class: "hint", id: "digest-off", text: "digest off: AGENT_DIGEST=off in model.conf, so no digest is built and none is shown." })));
		return;
	}
	if (kind === "since" && d?.window?.from && !dstate.anchor) dstate.anchor = d.window.from;
	// The kind switch and, for stored digests, the picker of older ones (newest first, labelled "week to Monday <date>").
	const seg = h("div", { class: "seg", role: "group", "aria-label": "Digest kind" }, KINDS.map(([k, label]) =>
		h("button", { type: "button", class: `seg-opt${k === kind ? " active" : ""}`, "data-kind": k, "aria-pressed": k === kind ? "true" : "false", text: label, onclick: () => { dstate.kind = k; dstate.id = null; renderDigest(); } })));
	let pick = null;
	if (kind !== "since") {
		const list = await view("digests", `?kind=${kind}`).catch(() => null);
		if (token !== dstate.token) return;
		const items = Array.isArray(list?.items) ? list.items : [];
		if (items.length) {
			pick = h("select", { class: "input dg-pick", id: "dg-pick", "aria-label": `Older ${kind} digests`, onchange: (ev) => { dstate.id = ev.target.value || null; renderDigest(); } },
				items.map((it) => { const o = h("option", { value: String(it.id), text: String(it.label ?? it.id) }); if ((dstate.id ?? d?.id) === it.id) o.selected = true; return o; }));
		}
	}
	const bar = h("div", { class: "row tight dg-bar" }, seg, pick);
	const main = d && !d.error ? digestBlock(d) : h("div", { class: "hint", id: "dg-none", text: kind === "since" ? `The live digest did not load: ${String(d?.error ?? why).slice(0, 160)}` : `No ${kind} digest to show: ${String(d?.error ?? why).slice(0, 160)}. One is built at 09:00 local${kind === "weekly" ? " on Mondays" : ""}.` });
	body.replaceChildren(h("div", { id: "digest", class: "dg" }, bar, main));
	if (d && !d.error) fillCapacity(d, token);
	if (kind === "since") { const l = await latestRows(token); if (l && token === dstate.token) $("#digest")?.append(l); }
}
