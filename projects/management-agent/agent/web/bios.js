// bios.js: the host tab's BIOS cooling section (roadmap 2.2, host_bios): the BIOS line (setting, active and pending value,
// today's latest start, the back-out rule, the last result), a running experiment's phase strip (host cycle → watch with its
// countdown → result or back-out) with its live readings, and one experiment card per recent experiment: the watch readings
// drawn over the controller's before-window and its 7-day same-hour band, the limit lines, the back-out marker, the broker's
// verdict line (verbatim, never reworded), fan bars before and after, and the report's sampling sentence.
//
// Rules this file keeps:
//   * The data is the agent's /api/view/bios (ui.ts consoleBios: bios-view.ts facts, read field by field; no notes, no
//     read_error text). Every value reaches the page as TEXT (h()'s `text`, textContent); nothing goes through innerHTML.
//   * Served without sign-in like every root .js: no site values and no secrets here (placeholders only in web-dev/).
//   * No inline style attributes (CSP): colours and strokes come from app.css classes on the console's own tokens; the fan
//     bars' widths are set through the CSSOM, as the restore proofs' RTO split does.
//   * Units: readings are [epoch SECONDS, controller, slot]; report windows and metrics points are epoch MILLISECONDS. Both
//     are turned into minutes from the first watch reading once, here.
//   * The before-window and the 7-day band come from the metrics store (the "metrics" view), the same series and windows the
//     broker's report used, so the picture agrees with the verdict; with no history the card says so in words.

import { $$, h, view, fmtDate, READ_TIMEOUT_MS } from "./core.js";
// Task 16 carry (ST-5, ruling FR-C1): the running card's "bios-run" job and the history reads carry the opt-in read time limit,
// so a hung read ends and the job is free for its next tick.
const R = { timeoutMs: READ_TIMEOUT_MS };
import { experimentChart } from "./metrics.js";
import { every } from "./poll.js";

const MIN = 60_000, DAY = 86_400_000;
const fin = (x) => typeof x === "number" && Number.isFinite(x);
const c1 = (v) => (fin(v) ? `${+v.toFixed(1)} °C` : "—");
/** How many recent experiments get a full card (the rest are rows); the running card refreshes this often. */
const CARDS = 3, REFRESH_MS = 30_000, TICK_MS = 15_000;
const OUTCOME = { ok: ["kept", "ok"], backed_out: ["backed out", "warn"], failed: ["failed", "fail"] };
const PHASES = [["experiment", "host cycle"], ["watch", "watch"], ["result", "result"]];
/** Fan series name (hw.fan.N) to its label. */
const fanLabel = (n) => `Fan ${String(n).replace(/^hw\.fan\./, "")}`;
const metricsQ = (series, from, to, points) => `?series=${encodeURIComponent(series)}&from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}&points=${points}`;
/** A finished experiment's history never changes: its before-window and band are read once per plan and kept for the page's
 *  life (the running card redraws the section every 30 s; this keeps those redraws from re-reading the metrics store). */
const historyCache = new Map();
const goodPoints = (a, name) => (a && typeof a === "object" && !a.error && !a.off && Array.isArray(a.series) ? a.series.find((sr) => sr.name === name)?.points ?? [] : null);

/** Readings [[epoch s, ctrl, slot]] as two series on a minutes axis from `t0` (epoch s). */
function watchSeries(readings, t0) {
	const rd = (Array.isArray(readings) ? readings : []).filter((r) => Array.isArray(r) && fin(r[0]));
	return { ctrl: rd.map((r) => [(r[0] - t0) / 60, fin(r[1]) ? r[1] : null]), slot: rd.map((r) => [(r[0] - t0) / 60, fin(r[2]) ? r[2] : null]) };
}
/** The 7-day same-hour band from one metrics answer over band7.from..to (ms): each point's offset from the watch's clock time
 *  on its own day; points within the window's length are pooled into 15 buckets (2 min each for a 30-minute watch), min and max per bucket. */
export function foldBand(points, wFrom, lenMs) {
	const n = 15, step = Math.max(1, lenMs / n), lo = Array(n).fill(null), hi = Array(n).fill(null);
	for (const p of Array.isArray(points) ? points : []) {
		if (!Array.isArray(p) || !fin(p[0]) || !fin(p[1])) continue;
		const off = (((p[0] - wFrom) % DAY) + DAY) % DAY;
		if (off > lenMs) continue;
		const k = Math.min(n - 1, Math.floor(off / step));
		lo[k] = lo[k] === null ? p[1] : Math.min(lo[k], p[1]); hi[k] = hi[k] === null ? p[1] : Math.max(hi[k], p[1]);
	}
	// An empty bucket stays in the list as [minute, null, null]: the chart breaks the band there, never bridges it.
	return lo.map((l, k) => [((k + 0.5) * step) / MIN, l, l === null ? null : hi[k]]);
}

/** The whole section. `b`: the console's view (or null when the read failed). */
export function biosBlock(b) {
	const label = h("div", { class: "section-label", text: "bios cooling" });
	if (!b || typeof b !== "object") return h("div", { id: "bios" }, label, h("div", { class: "hint", text: "The BIOS view is not available from the agent yet." }));
	if (b.error === true) return h("div", { id: "bios" }, label, h("div", { class: "hint err", text: "The BIOS state is not available now: the broker could not give it." }));
	const cat = b.catalogue && typeof b.catalogue === "object" ? Object.entries(b.catalogue) : [];
	const [setting, entry] = cat[0] ?? ["ThermalConfig", null];
	const rule = entry?.backout ?? null;
	const exps = Array.isArray(b.experiments) ? b.experiments.filter((r) => r && typeof r === "object") : [];
	const last = exps.find((r) => !r.restore) ?? null;
	const pendingDiffers = b.readable && b.pending !== b.active;
	const meta = h("div", { class: "rp-meta bx-meta" },
		h("span", { class: "label muted", text: "setting" }), h("span", { class: "mono", text: String(setting) }),
		h("span", { class: "label muted", text: "active" }), h("span", { id: "bx-active", class: "mono", text: b.readable ? String(b.active) : "not readable now" }),
		h("span", { class: "label muted", text: "pending" }), h("span", { id: "bx-pending", class: `mono${pendingDiffers ? " bx-differs" : ""}`, text: b.readable ? `${b.pending}${pendingDiffers ? " (differs: settle it by hand first)" : ""}` : "not readable now" }),
		h("span", { class: "label muted", text: "values" }), h("span", { class: "mono", text: entry ? entry.values.join(" · ") : "no catalogue served" }),
		h("span", { class: "label muted", text: "back-out" }), h("span", { class: "bx-rule", text: rule ? `controller ≥ ${rule.ctrl_c} °C or slot sensor ≥ ${rule.slot_c} °C on ${rule.consecutive} readings in a row, or nothing read for ${rule.blind_min} min, during a ${rule.watch_min} min watch; at any hour` : "—" }),
		h("span", { class: "label muted", text: "latest start" }), h("span", { id: "bx-latest", class: "mono", text: b.latest_start_today ?? "—" }),
		h("span", { class: "label muted", text: "last result" }), h("span", { id: "bx-last", class: "mono", text: last ? `${fmtDate(last.started)} · ${last.from ?? "?"} → ${last.to} · ${OUTCOME[last.outcome]?.[0] ?? "?"}${last.report?.verdict ? ` · ${last.report.verdict}` : ""}` : "no experiment yet" }));
	const running = b.running && typeof b.running === "object" ? runningCard(b.running, rule) : null;
	const cards = exps.slice(0, CARDS).map((r, i) => expCard(r, rule, i));
	const older = exps.slice(CARDS);
	const rows = older.length ? h("table", { class: "table bx-older" }, h("thead", {}, h("tr", {}, h("th", { text: "started" }), h("th", { text: "by" }), h("th", { text: "values" }), h("th", { text: "outcome" }), h("th", { text: "verdict" }))),
		h("tbody", {}, older.map((r) => h("tr", {}, h("td", { class: "mono", text: fmtDate(r.started) }), h("td", { class: "mono", text: r.by === "hand" ? "by hand" : r.plan }), h("td", { class: "mono", text: `${r.from ?? "?"} → ${r.to}` }),
			h("td", {}, statusOf(r)), h("td", { text: r.report?.verdict ?? (r.restore ? "restore: nothing was watched" : "not recorded") }))))) : null;
	const sec = h("div", { id: "bios", class: "bios" }, label, meta, running,
		cards.length ? h("div", { class: "bx-grid" }, cards) : h("div", { class: "hint", text: "No BIOS experiment yet. Ask the agent for host_bios with a value from the catalogue; your Touch ID approves it." }), rows);
	return sec;
}

function statusOf(r) {
	if (r.restore) return h("span", { class: "status info", text: "restored" });
	const [word, tone] = OUTCOME[r.outcome] ?? ["?", "info"];
	return h("span", { class: `status ${tone}`, text: r.outcome === "backed_out" && r.reason ? `${word} (${r.reason})` : word });
}

/** The figure card around a chart: the house window bar ([>_] name · [ FIG. n ] · what the axis is). */
function figure(name, fig, right, body, legend) {
	return h("figure", { class: "window trend-card bx-fig" },
		h("figcaption", { class: "window-bar" }, h("span", { text: `[>_] ${name}` }), h("span", { text: `[ FIG. ${fig} ]` }), h("span", { text: right })),
		h("div", { class: "window-body" }, body, legend));
}
function legendOf(drawn) {
	const items = [["ctrl", "dh", "controller (watch)"], ["slot", "dg", "slot sensor (watch)"], ["before", "bx-sw-before", "controller, before"], ["band", "bx-sw-band", "controller, 7-day same hours"]];
	return h("ul", { class: "trend-legend bx-legend" }, items.filter(([k]) => drawn.includes(k)).map(([, cls, text]) => h("li", { class: cls }, h("span", { class: "sw" }), " ", text)),
		drawn.some((d) => /^limit /.test(d)) ? h("li", { class: "bx-sw-limit" }, h("span", { class: "sw" }), " limits") : null,
		drawn.includes("marker") ? h("li", { class: "bx-sw-marker" }, h("span", { class: "sw" }), " back-out") : null);
}
const limitsOf = (rule) => (rule ? [{ v: rule.ctrl_c, label: `controller limit ${rule.ctrl_c} °C` }, { v: rule.slot_c, label: `slot limit ${rule.slot_c} °C` }] : []);

/** One finished experiment's card. */
function expCard(r, rule, i) {
	const rd = Array.isArray(r.readings) ? r.readings.filter((x) => Array.isArray(x) && fin(x[0])) : [];
	const t0 = rd.length ? rd[0][0] : null;
	const rep = r.report && typeof r.report === "object" ? r.report : null;
	const watchMin = rule?.watch_min ?? 30;
	const lastMin = rd.length ? (rd[rd.length - 1][0] - t0) / 60 : 0;
	const lenMs = rep ? Math.max(rep.watch.to - rep.watch.from, 10 * MIN) : null;
	const span = Math.max(watchMin, lastMin, lenMs ? lenMs / MIN : 0);
	const ws = t0 !== null ? watchSeries(rd, t0) : { ctrl: [], slot: [] };
	const marker = r.outcome === "backed_out" && rd.length ? { at: lastMin, label: `back-out (${r.reason ?? "?"})` } : null;
	const chartBox = h("div", { class: "trend-view bx-chart" });
	const legend = h("div", {});
	const note = h("div", { class: "hint bx-history" });
	const draw = (before, band) => { const drawn = experimentChart(chartBox, { ctrl: ws.ctrl, slot: ws.slot, before, band, limits: limitsOf(rule), marker, span, label: `watch of ${r.from ?? "?"} to ${r.to}` }); legend.replaceChildren(legendOf(drawn)); return drawn; };
	if (r.restore) chartBox.replaceChildren(h("div", { class: "hint", text: "A restore of the previous value: nothing was watched." }));
	else if (!rd.length) chartBox.replaceChildren(h("div", { class: "hint", text: "No watch readings were recorded." }));
	else {
		draw([], []);
		if (rep) {
			note.textContent = "reading the before-window and the 7-day band…";
			// The history arrives after the card is on the page (two metrics reads); the watch is drawn at once.
			(async () => {
				let before = null, bandPts = null;
				const kept = historyCache.get(r.plan);
				if (kept) ({ before, bandPts } = kept);
				else {
					try { before = goodPoints(await view("metrics", metricsQ("hw.ctrl", rep.before.from, rep.before.to, 96), R), "hw.ctrl"); } catch { before = null; }
					// The band: one small read per day (the same clock window on each of the 7 days before), so every day is read
					// at the store's own resolution; one read over the whole week would come back about every half hour.
					try {
						const days = await Promise.all(Array.from({ length: 7 }, (_, k) => view("metrics", metricsQ("hw.ctrl", rep.watch.from - (k + 1) * DAY, rep.watch.from - (k + 1) * DAY + lenMs, 60), R)));
						const got = days.map((a) => goodPoints(a, "hw.ctrl"));
						bandPts = got.every((g) => g === null) ? null : got.flatMap((g) => g ?? []);
					} catch { bandPts = null; }
					// Only a full answer is kept (a failed read is tried again at the next drawing).
					if (before !== null && bandPts !== null) historyCache.set(r.plan, { before, bandPts });
				}
				const b = (before ?? []).filter((p) => Array.isArray(p) && fin(p[0])).map((p) => [(p[0] - rep.before.from) / MIN, fin(p[1]) ? p[1] : null]);
				const band = bandPts ? foldBand(bandPts, rep.watch.from, lenMs) : [];
				const drawn = draw(b, band);
				note.textContent = [drawn.includes("before") ? null : "no stored controller readings before the experiment", drawn.includes("band") ? null : "no 7-day history at these hours"].filter(Boolean).join("; ");
			})();
		} else note.textContent = r.by === "hand" ? "by hand, before the metrics store: before-window and 7-day band not recorded" : "no report: before-window and 7-day band not recorded";
	}
	// Peaks: the report's (the watch, the before-window, the 7-day band); a hand run's from its own readings.
	const peakOf = (k) => { const xs = rd.map((x) => x[k]).filter(fin); return xs.length ? Math.max(...xs) : null; };
	const stat = (k, val, sub) => h("div", { class: "rp-stat" }, h("div", { class: "label muted", text: k }), h("div", { class: "value num", text: val }), h("div", { class: "delta", text: sub }));
	const nr = "not recorded";
	const stats = r.restore ? null : h("div", { class: "rp-stats bx-stats" },
		stat("controller peak", c1(rep?.watch.ctrl.peak ?? peakOf(1)), rep ? `before ${c1(rep.before.ctrl.peak)} · 7 d ${c1(rep.band7.ctrl.peak)}` : `before ${nr}`),
		stat("slot peak", c1(rep?.watch.slot.peak ?? peakOf(2)), rep ? `before ${c1(rep.before.slot.peak)} · 7 d ${c1(rep.band7.slot.peak)}` : `before ${nr}`),
		stat("inlet", c1(rep?.watch.inlet ?? r.inlet), rep && fin(rep.inlet_delta) ? `change ${rep.inlet_delta > 0 ? "+" : ""}${rep.inlet_delta} °C` : nr));
	const verdict = h("p", { class: "bx-verdict" }, h("span", { class: "label muted", text: "verdict" }), " ", h("span", { class: "bx-verdict-text", text: rep?.verdict ?? (r.restore ? "a restore, not an experiment" : nr) }));
	return h("article", { class: `rp-card bx-card bx-tone-${r.restore ? "info" : OUTCOME[r.outcome]?.[1] ?? "info"}`, id: `bx-${i}`, "data-plan": r.plan, "data-outcome": r.outcome },
		h("div", { class: "rp-head" }, h("span", { class: "rp-name mono", text: `${r.setting} ${r.from ?? "?"} → ${r.to}` }), statusOf(r)),
		h("div", { class: "hint mono bx-when", text: `${fmtDate(r.started)} · ${r.by === "hand" ? "by hand" : r.plan}${fin(r.watched_s) ? ` · watched ${Math.round(r.watched_s / 60)} min` : ""}${r.quiet_hours_backout ? " · backed out in quiet hours" : ""}` }),
		verdict,
		r.restore ? null : figure("watch", i + 2, "°C · minutes", chartBox, legend), r.restore ? null : note,
		stats, r.restore ? null : fanBars(r, rep),
		rep?.sampling ? h("div", { class: "hint bx-sampling", text: rep.sampling } ) : null);
}

/** Fan bars: per fan, the before-window mean (grey) over the watch mean (lime), in %; a hand run has its fans read by hand
 *  during the watch only. Widths through the CSSOM. */
function fanBars(r, rep) {
	let rows = [];
	if (rep) {
		const names = [...new Set([...Object.keys(rep.before.fans ?? {}), ...Object.keys(rep.watch.fans ?? {})])].sort((a, b) => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, "")));
		rows = names.map((n) => [fanLabel(n), rep.before.fans?.[n], rep.watch.fans?.[n]]);
	} else if (Array.isArray(r.fans_pct) && r.fans_pct.length) rows = r.fans_pct.map((v, k) => [`Fan ${k + 1}`, null, v]);
	if (!rows.length) return h("div", { class: "hint bx-fans-none", text: "fans not recorded" });
	const bar = (cls, v) => { const i = h("i", { class: cls }); if (fin(v)) i.style.width = `${Math.max(0, Math.min(100, v))}%`; return h("span", { class: "bx-bar" }, i); };
	const pct = (v) => (fin(v) ? `${Math.round(v)} %` : "—");
	return h("div", { class: "bx-fans" },
		h("div", { class: "bx-fans-head" }, h("span", { class: "label muted", text: "fans" }), h("span", { class: "label muted bx-k-before", text: "before" }), h("span", { class: "label muted bx-k-watch", text: "watch" }),
			rep && fin(rep.fan_delta) ? h("span", { class: "mono bx-fan-delta", text: `change ${rep.fan_delta > 0 ? "+" : ""}${rep.fan_delta} pts` }) : null),
		...rows.map(([name, before, watch]) => h("div", { class: "bx-fan" }, h("span", { class: "mono bx-fan-name", text: name }),
			h("div", { class: "bx-fan-bars" }, bar("bx-before-bar", before), bar("bx-watch-bar", watch)),
			h("span", { class: "mono num bx-fan-v", text: `${fin(before) ? pct(before) : r.by === "hand" ? "not recorded" : "—"} → ${pct(watch)}` }))));
}

/** The running experiment: phase strip (host cycle → watch with its countdown → result, or back-out), live readings. It
 *  re-reads the view every 30 s and counts down every 15 s while it is on the page and the tab is visible (poll.js job
 *  "bios-run", idle once the card has left the page). */
function runningCard(rn, rule) {
	const watchMin = rule?.watch_min ?? 30;
	const at = rn.phase === "experiment" ? 0 : rn.phase === "watch" ? 1 : rn.phase === "backout" || rn.phase === "done" ? 2 : -1;
	const left = () => (rn.phase === "watch" && fin(rn.watch_started) ? Math.max(0, Math.ceil((rn.watch_started + watchMin * 60 - Date.now() / 1000) / 60)) : null);
	const cd = h("span", { class: "bx-countdown countdown mono", text: "" });
	const setCd = () => { const l = left(); cd.textContent = rn.phase !== "watch" ? "" : l === null ? "start not reported" : `${l} min left`; };
	setCd();
	const steps = PHASES.map(([k, word], i) => h("li", { class: `bx-step${i < at ? " is-done" : ""}${i === at ? " is-now" : ""}`, "data-step": k },
		h("span", { class: "bx-step-n mono", text: String(i + 1) }), h("span", { class: "bx-step-w", text: i === 2 && rn.phase === "backout" ? "back-out" : word }), i === 1 ? cd : null));
	const strip = h("ol", { class: "bx-phases", "aria-label": `phase: ${rn.phase ?? "unknown"}` }, steps);
	const t0 = fin(rn.watch_started) ? rn.watch_started : rn.readings_tail?.[0]?.[0] ?? null;
	const box = h("div", { class: "trend-view bx-chart" }), legend = h("div", {});
	if (t0 !== null && rn.readings_tail?.length) { const ws = watchSeries(rn.readings_tail, t0); const drawn = experimentChart(box, { ctrl: ws.ctrl, slot: ws.slot, before: [], band: [], limits: limitsOf(rule), marker: null, span: watchMin, label: "the running watch" }); legend.replaceChildren(legendOf(drawn)); }
	else box.replaceChildren(h("div", { class: "hint", text: rn.phase === "experiment" ? "The host is cycling with the new value; readings start with the watch." : "No watch readings yet." }));
	const card = h("article", { class: "rp-card bx-card bx-running", id: "bx-run", "data-plan": rn.plan, "data-phase": rn.phase ?? "" },
		h("div", { class: "rp-head" }, h("span", { class: "rp-name mono", text: `${rn.setting ?? "?"} → ${rn.value ?? "?"}` }), h("span", { class: "tag bx-live", text: rn.status === "resuming" ? "resuming" : "running" })),
		h("div", { class: "hint mono", text: `${rn.plan} · the owner's Stop is on the plan's running card in the reviews tray (the header's reviews button)` /* (final review D6, PAR-4) */ }),
		strip, figure("live watch", 1, `°C · ${rn.readings_tail?.length ?? 0} readings`, box, legend));
	// Atlas Task 4: a job of the console's one scheduler (poll.js) instead of an own timer. One job for the one running card
	// (a newer card registers the same name and replaces it); it runs only while this card is on the page, never while the page
	// is hidden (poll.js), and the re-read replaces the whole section (and with it the card, which ends this job's condition).
	every("bios-run", TICK_MS, async () => {
		setCd();
		if ((Date.now() - (card.__last ?? 0)) < REFRESH_MS) return;
		card.__last = Date.now();
		try { const sec = $$("#bios")[0]; if (sec) sec.replaceWith(biosBlock(await view("bios", "", R))); } catch { /* the next tick tries again */ }
	}, { when: () => card.isConnected, defer: true });
	card.__last = Date.now();
	return card;
}
