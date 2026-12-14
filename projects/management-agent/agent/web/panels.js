// panels.js: the smaller panels of the console, moved out of app.js in phase 9 with their behaviour unchanged:
// the status tags in the top bar, the host summary in the rail (the ONE compact place the host is shown outside the
// host tab), and the host, backups, log and watch tabs.

import { $, $$, h, api, view, fmtDate, fmtMonth, kv, bar, md, hooks, media } from "./core.js";
import { sparkline, chart, seriesClass, fmtTime } from "./metrics.js";
import { renderApprovals } from "./approvals.js";
import { timelineSvg } from "./timeline.js";
import { biosBlock } from "./bios.js";
import { feedKey, explainableRow, keptAnswers, rowControl, openPanel, restorePanel, keepChartPanel, setChartContext, setXTarget, trendOfLabel } from "./explain.js";

export const panelCache = {};

export async function renderStatusTags() {
	const tags = $("#status-tags");
	const out = [];
	try { const s = await api("/api/status"); out.push(h("span", { class: "tag", title: s.llm, text: `llm · ${String(s.model).split(":")[0]}` })); } catch { out.push(h("span", { class: "tag bad", text: "agent · unreachable" })); }
	try { const hl = await view("health"); const checks = hl.checks.filter((c) => c.result !== "INFO"); const pass = checks.filter((c) => c.result === "PASS").length;
		out.push(h("span", { class: pass === checks.length ? "tag" : "tag bad", title: `checked ${fmtDate(hl.checked_at)}`, text: `health · ${pass}/${checks.length}` })); panelCache.health = hl;
	} catch { out.push(h("span", { class: "tag bad", title: "the broker or Xen Orchestra did not answer", text: "broker · unreachable" })); }
	try { const l = await view("lock"); out.push(h("span", { class: l.held ? "tag live" : "tag muted", text: l.held ? `lock · ${l.patch_run ? "patch run" : l.info?.holder ?? "held"}` : "lock · free" })); } catch {}
	// Keep the approvals and watch tags (other modules own them) and replace the rest.
	const keep = [$("#approval-tag"), $("#watch-tag")].filter(Boolean);
	tags.replaceChildren(...keep, ...out);
	renderApprovals();
	if (hooks.currentTab() !== "watch") renderWatch().catch(() => {}); // keeps the "watch · N" tag current
}

export async function renderHostMini() {
	const [host, srs] = await Promise.all([view("host"), view("srs")]);
	panelCache.host = host; panelCache.srs = srs;
	const sr = srs.find((s) => s.name === "Local storage") ?? srs[0];
	const memPct = (host.memory_gib.used / host.memory_gib.total) * 100;
	const up = Math.floor((Date.now() - Date.parse(host.up_since)) / 86400_000);
	$("#host-mini").replaceChildren(
		kv("host", host.name), kv("product", host.product), kv("cpu", `${host.cpu.threads} threads`),
		kv("memory", `${host.memory_gib.used} / ${host.memory_gib.total} GiB`), bar(memPct),
		kv("disk", `${sr.physical_used_gib} / ${sr.size_gib} GiB`), bar(sr.physical_used_pct),
		kv("up", up === 0 ? "< 1 day" : `${up} day${up === 1 ? "" : "s"}`));
}

export async function renderHost() {
	// The hardware monitor is optional (an older broker has no /v1/hardware): its section is left out when the read fails.
	// Roadmap 2.2: the BIOS cooling section is optional too (an older agent has no "bios" view): it says so when the read fails.
	const [host, srs, health, patch, hw, fw, bios] = await Promise.all([view("host"), view("srs"), panelCache.health ? Promise.resolve(panelCache.health) : view("health"), view("patch-status"), view("hardware").catch(() => null), view("firmware").catch(() => null), view("bios").catch(() => null)]);
	const sr = srs.find((s) => s.name === "Local storage") ?? srs[0];
	const stat = (label, value, delta, accent) => h("div", { class: `stat${accent ? " accent-rule" : ""}` }, h("div", { class: "label muted", text: label }), h("div", { class: "value num", text: value }), h("div", { class: "delta", text: delta }));
	const checks = health.checks;
	$("#tab-host").replaceChildren(
		h("div", { class: "section-label", text: "host" }),
		h("div", { class: "stats4" },
			stat("memory used", `${host.memory_gib.used} GiB`, `of ${host.memory_gib.total} GiB`),
			stat("disk physically used", `${sr.physical_used_pct} %`, `${sr.physical_used_gib} of ${sr.size_gib} GiB · ${sr.allocated_gib} GiB allocated`),
			stat("health checks", `${checks.filter((c) => c.result === "PASS").length}/${checks.filter((c) => c.result !== "INFO").length}`, `checked ${fmtDate(health.checked_at)}`, true),
			stat("next patch day", fmtDate(patch.next_run_day).slice(0, 10), patch.overdue ? "overdue" : `last done ${patch.last_month_done ? fmtMonth(patch.last_month_done) : "never"}`)),
		hw && typeof hw === "object" && !hw.error ? renderHardware(hw) : null,
		fw && typeof fw === "object" && !fw.error ? renderFirmware(fw) : null,
		biosBlock(bios),
		renderArcGaps(),
		h("div", { class: "section-label", text: "health checks" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "check" }), h("th", { text: "detail" }))),
			h("tbody", {}, checks.map((c) => h("tr", {}, h("td", {}, h("span", { class: `status ${c.result === "PASS" ? "ok" : c.result === "FAIL" ? "fail" : "info"}`, text: c.result })), h("td", { text: c.check }), h("td", { class: "mono", text: c.detail.trim() }))))),
		h("div", { class: "section-label", text: "patching" }),
		h("dl", {}, [["schedule", patch.schedule], ["launch agent", patch.launch_agent_loaded ? "loaded" : "NOT loaded"], ["in progress", patch.patch_run_in_progress ? "yes" : "no"], ["latest log", patch.latest_log ?? "—"]]
			.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		h("pre", { class: "code", text: patch.latest_log_summary.join("\n") || "no runs yet" }));
	// History sparklines (Wave 1.1) arrive after the section is in the page, from one metrics request.
	const hwEl = $("#hw"); if (hwEl) fillSparklines(hwEl);
}

// ---- hardware (phase 12): the broker's hardware monitor, GET /v1/hardware through the "hardware" view verb --------------
// Everything here is DATA from the iLO, the RAID controller or the broker: sensor and fan names, log lines and finding
// texts can quote the host, so they are set with textContent only (h()'s `text`) and clipped; nothing goes through html.
const HW_CLIP = 160;
const clip = (v, n = HW_CLIP) => { const t = String(v ?? ""); return t.length > n ? `${t.slice(0, n)}…` : t; };
const hwOk = (v) => /^(ok|good)$/i.test(String(v ?? ""));

/** The hardware section of the host tab: fans (missing shown as missing), the five hottest sensors as bars against their
 *  own critical limit, the RAID controller (temperature bar against its fixed critical limit), arrays, disks, PSUs, the
 *  newest five iLO IML entries, both scopes with mode and observed hours, and the last action. `hw` is the broker's reply. */
export function renderHardware(hw) {
	const r = hw.readings && typeof hw.readings === "object" ? hw.readings : null;
	const cfg = hw.config ?? {};
	const findings = Array.isArray(hw.findings) ? hw.findings : [];
	const loud = findings.filter((f) => f.level === "alert" || f.level === "critical");
	const quiet = findings.filter((f) => f.level === "watch");
	const sc = hw.scopes ?? {};
	const names = hw.vm_names ?? {};
	const row = (k, v, cls = "") => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { class: cls, text: v }));
	const head = h("div", { class: "section-label", text: "hardware" });
	const top = h("div", { class: "hw-status" },
		h("span", { class: `tag ${loud.length ? "bad" : "muted"}`, text: loud.length ? `${loud[0].level}${loud.length > 1 ? ` · ${loud.length}` : ""}` : hw.running === false ? "monitor not running" : "no alerts" }), " ",
		h("span", { class: "hint", text: hw.enabled === false ? "monitor switched off" : r ? `read ${fmtDate(r.at)}${Array.isArray(r.stale) && r.stale.length ? ` · not readable: ${r.stale.map((x) => clip(x, 20)).join(", ")}` : ""}` : "no reading yet" }));
	const fl = h("div", { class: "hw-findings" }, [...loud, ...quiet].slice(0, 8).map((f) => h("div", { class: "log-entry" }, h("span", { class: `tag ${f.level === "watch" ? "muted" : "bad"}`, text: clip(f.level, 12) }), " ", h("span", { text: clip(f.text) }))));
	if (!r) return h("div", { id: "hw", class: `hw${loud.length ? " hw-alert" : ""}` }, head, top, fl, hw.config_error ? h("div", { class: "hint err", text: clip(hw.config_error) }) : null);

	// Fans: a dead or absent-from-the-reading fan is "missing"; a bay the baseline already lists as missing is shown too.
	const fans = (Array.isArray(r.fans) ? r.fans : []).map((f) => ({ name: clip(f.name, 40), missing: f.pct === null || f.pct === undefined || f.pct === 0, pct: f.pct, health: f.health }));
	for (const n of Array.isArray(hw.baseline?.fansMissing) ? hw.baseline.fansMissing : []) if (!fans.some((f) => f.name === clip(n, 40))) fans.push({ name: clip(n, 40), missing: true, pct: null, health: "" });
	// A sparkline slot (filled later by fillSparklines); null when the row has no stored series.
	const spark = (series) => (series ? h("span", { class: "hw-spark", "data-series": series }) : null);
	const fanSeries = (name) => { const n = /(\d+)/.exec(String(name))?.[1]; return n ? `hw.fan.${Number(n)}` : null; }; // "Fan 2" -> hw.fan.2, as the store keys it
	const fanEls = fans.map((f) => h("span", { class: `hw-fan${f.missing ? " missing" : ""}${!f.missing && !hwOk(f.health) ? " bad" : ""}` }, `${f.name} · ${f.missing ? "missing" : `${f.pct} %${hwOk(f.health) ? "" : ` · ${clip(f.health, 20) || "unknown"}`}`}`, " ", spark(fanSeries(f.name))));

	// Temperatures: the five with the highest share of their own critical limit (a sensor with no reading or no limit is skipped).
	const alertPct = cfg.pct?.alert ?? 85;
	const sensors = (Array.isArray(r.sensors) ? r.sensors : []).filter((s) => typeof s.c === "number" && typeof s.critical === "number" && s.critical > 0)
		.map((s) => ({ ...s, pct: (s.c / s.critical) * 100 })).sort((a, b) => b.pct - a.pct).slice(0, 5);
	// History (Wave 1.1): a sparkline slot on each row whose sensor has a stored series (names as the broker's metrics-wire.ts
	// keys them); fillSparklines() draws them all from ONE metrics request after the section is in the page.
	const slot = Number.isInteger(r.ctrl?.slot) ? r.ctrl.slot : Number.isInteger(hw.baseline?.ctrlSlot) ? hw.baseline.ctrlSlot : null;
	const zones = (Array.isArray(r.sensors) ? r.sensors : []).filter((s) => typeof s.c === "number" && /PCI \d+ Zone/.test(String(s.name)));
	const hottestZone = zones.length ? zones.reduce((a, b) => (b.c > a.c ? b : a)).name : null;
	const seriesOfSensor = (name) => ({ "01-Inlet Ambient": "hw.inlet", "02-CPU 1": "hw.cpu1", "03-CPU 2": "hw.cpu2" })[name]
		?? (slot !== null && new RegExp(`PCI ${slot}$`).test(String(name)) ? "hw.ctrl.slot" : name === hottestZone ? "hw.pcizone.max" : null);
	// The controller's slot sensor always gets its row (and so its sparkline), even when it is not among the five hottest.
	const slotSensor = slot !== null ? (Array.isArray(r.sensors) ? r.sensors : []).find((s) => typeof s.c === "number" && new RegExp(`PCI ${slot}$`).test(String(s.name))) : null;
	if (slotSensor && !sensors.some((s) => s.name === slotSensor.name)) sensors.push({ ...slotSensor, pct: typeof slotSensor.critical === "number" && slotSensor.critical > 0 ? (slotSensor.c / slotSensor.critical) * 100 : 0 });
	const sensorEls = sensors.map((s) => h("div", { class: "barline hw-sensor" }, h("span", { text: clip(s.name, 40) }), h("span", { class: "mono", text: typeof s.critical === "number" ? `${s.c} / ${s.critical} C` : `${s.c} C` }), spark(seriesOfSensor(s.name)), bar(s.pct, alertPct)));

	// The RAID controller: its fixed critical limit (config.ctrl.critical, 80 C by default), not a percentage of an iLO limit.
	const c = r.ctrl && typeof r.ctrl === "object" ? r.ctrl : null;
	const ctrlLimit = cfg.ctrl?.critical ?? 80;
	let ctrlEl = h("div", { class: "hint hw-ctrl", text: "RAID controller: no reading (ssacli did not answer)" });
	if (c) {
		// The broker passes ssacli's temperature to the rules only on the tick right after a fresh dom0 read (each sample
		// counts once), so most ticks carry no tempC. Show the last real sample instead (hw.ctrl_last), with its age, so
		// the panel is not blank nine ticks in ten. Display only: nothing here feeds a decision.
		const last = hw.ctrl_last && typeof hw.ctrl_last.tempC === "number" ? hw.ctrl_last : null;
		const tempC = typeof c.tempC === "number" ? c.tempC : last ? last.tempC : null;
		const ageMin = typeof c.tempC !== "number" && last ? Math.max(0, Math.round((Date.now() - Date.parse(last.at)) / 60000)) : null;
		const age = ageMin === null || Number.isNaN(ageMin) ? "" : ageMin < 1 ? " · just now" : ageMin < 120 ? ` · ${ageMin} min ago` : ` · ${Math.round(ageMin / 60)} h ago`;
		const cb = bar(typeof tempC === "number" ? (tempC / ctrlLimit) * 100 : 0, ((cfg.ctrl?.alert ?? 75) / ctrlLimit) * 100);
		cb.classList.add("hw-ctrl-bar");
		ctrlEl = h("div", { class: "hw-ctrl" },
			h("div", { class: "barline" }, h("span", { text: `RAID controller · ${hwOk(c.status) ? "OK" : clip(c.status, 30)} · firmware ${clip(c.firmware, 20) || "?"}` }), h("span", { class: "mono", text: typeof tempC === "number" ? `${tempC} C of ${ctrlLimit} C${age}` : "no temperature" }), cb),
			h("div", { class: "hw-arrays" }, (Array.isArray(c.arrays) ? c.arrays : []).map((a) => h("span", { class: `hw-item${hwOk(a.status) ? "" : " bad"}`, text: `${clip(a.name, 30)} · ${clip(a.status, 40)}` }))),
			h("div", { class: "hw-disks" }, (Array.isArray(c.disks) ? c.disks : []).map((d) => h("span", { class: `hw-item${hwOk(d.status) ? "" : " bad"}`, text: `disk ${clip(d.bay, 20)} · ${clip(d.status, 30)}` }))));
	}
	const psus = (Array.isArray(r.psus) ? r.psus : []).map((p) => h("span", { class: `hw-item${p.present && hwOk(p.health) ? "" : " bad"}`, text: `${clip(p.name, 20)} · ${p.present ? clip(p.health, 20) : "absent"}` }));

	// Scopes (overheat, hung) with their mode and the hours observed so far; then the last action.
	const scopes = h("div", { class: "hw-scopes" }, ["overheat", "hung"].map((k) => h("span", { class: "hw-item", text: `${k} · ${clip(sc[k]?.mode, 10) || "?"} · ${typeof sc[k]?.observedHours === "number" ? sc[k].observedHours : "?"} h observed` })));
	const acts = [];
	if (hw.a1?.at) acts.push(`overheat action (${clip(hw.a1.phase, 20)}) since ${fmtDate(hw.a1.at)}, stopped: ${(Array.isArray(hw.a1.stopped) ? hw.a1.stopped : []).slice(0, 8).map((u) => clip(names[u] ?? u, 30)).join(", ") || "none yet"}`);
	if (hw.a2?.at) acts.push(`hung-host action (${clip(hw.a2.phase, 20)}) at ${fmtDate(hw.a2.at)}`);
	if (!acts.length) acts.push("no action under way");
	if (hw.lastResetAt) acts.push(`last reset ${fmtDate(hw.lastResetAt)}`);
	const w = Array.isArray(hw.wouldAct) && hw.wouldAct.length ? hw.wouldAct[hw.wouldAct.length - 1] : null;
	if (w) acts.push(`observe mode, would have acted: ${clip(w.scope, 20)}: ${clip(w.what, 60)} at ${fmtDate(w.at)}`);
	if (hw.breaker) acts.push("circuit breaker TRIPPED: no further action until the owner resets it");

	const iml = (Array.isArray(r.iml) ? r.iml : []).slice(-5).reverse();
	return h("div", { id: "hw", class: `hw${loud.length ? " hw-alert" : ""}` }, head, top, fl,
		h("div", { class: "hw-block hw-fans", "aria-label": "fans" }, fanEls),
		h("div", { class: "hw-block hw-sensors" }, sensorEls.length ? sensorEls : h("div", { class: "hint", text: "no temperature readings" })),
		ctrlEl,
		h("div", { class: "hw-block hw-psus" }, h("span", { class: "hw-item", text: `power ${clip(r.power?.state, 12) || "?"}` }), psus),
		scopes,
		h("div", { class: "hw-last hint", text: acts.join(" · ") }),
		trendsSection(fans.map((f) => fanSeries(f.name)).filter(Boolean)),
		h("div", { class: "section-label", text: "iLO integrated management log · newest 5" }),
		iml.length ? h("ul", { class: "hw-iml" }, iml.map((e) => h("li", { text: `${fmtDate(e.created)} · ${clip(e.severity, 12)} · ${clip(e.message)}` }))) : h("div", { class: "hint", text: "no entries" }));
}

// ---- history (Wave 1.1): sparklines and the trends chart, from the "metrics" view (/api/view/metrics -> broker /v1/metrics) ----
// The answer is { series: [{ name, step, points: [ms, value|null][] }], markers, labels: { "vm.<uuid>": name }, error?, off? }.
// Series, VM names and marker labels are data (guests can name a VM anything): they only reach the page through textContent.
const isoAt = (ms) => new Date(ms).toISOString();
const metricsQuery = (names, from, to, points) => `?series=${encodeURIComponent(names.join(","))}&from=${encodeURIComponent(isoAt(from))}&to=${encodeURIComponent(isoAt(to))}&points=${points}`;
/** A usable metrics answer, or null (the call failed, the store is unavailable, or metrics are switched off). */
const goodAnswer = (a) => (a && typeof a === "object" && !a.error && !a.off && Array.isArray(a.series) ? a : null);

/** Fill every .hw-spark slot under `root` with a sparkline of the last 6 hours (120 points). ONE request for all the series.
 *  Fail-quiet: with no history the slots stay empty (the trends section says "no history" in words). */
export async function fillSparklines(root) {
	const slots = $$(".hw-spark[data-series]", root);
	if (!slots.length) return;
	const to = Date.now(), from = to - 6 * 3600_000;
	let ans = null;
	// Roadmap 3.6: &unusual=1 brings the judged temperature series' unusual stretches, drawn as faint bands in their sparkline.
	try { ans = goodAnswer(await view("metrics", `${metricsQuery([...new Set(slots.map((e) => e.dataset.series))], from, to, 120)}&unusual=1`)); } catch { ans = null; }
	if (!ans) return;
	const by = new Map(ans.series.map((sr) => [sr.name, sr]));
	const runs = Array.isArray(ans.unusual?.runs) ? ans.unusual.runs : [];
	for (const e of slots) e.replaceChildren(sparkline(by.get(e.dataset.series)?.points ?? [], { from, to, label: `${e.dataset.series}, last 6 hours`, bands: runs.filter((r) => r?.series === e.dataset.series) }));
}

const RANGES = [["6h", "6 h", 6 * 3600_000], ["48h", "48 h", 48 * 3600_000], ["30d", "30 d", 30 * 86_400_000], ["400d", "400 d", 400 * 86_400_000]];
// sel: the key of the selected band or rise (roadmap 3.6), kept across repaints; X opens it.
const trendState = { range: "6h", target: "hw", token: 0, labels: {}, sel: null };
// The Hardware chart draws four lines only (Inlet, Controller slot, Controller, Fans average): CPU, PCI zone and the single fans
// stay sparklines. The fans are fetched in the same request and averaged here (FAN_AVG is a console-only series name).
const HW_TREND_SERIES = ["hw.inlet", "hw.ctrl.slot", "hw.ctrl"];
const FAN_AVG = "hw.fan.avg";
const vmSeries = (uuid) => [`vm.${uuid}.cpu`, `vm.${uuid}.mem_used_mib`];
const HW_NAMES = { "hw.inlet": "Inlet", "hw.ctrl.slot": "Controller slot", "hw.ctrl": "Controller", [FAN_AVG]: "Fans (average)", "hw.cpu1": "CPU 1", "hw.cpu2": "CPU 2", "hw.pcizone.max": "Hottest PCI zone", "hw.psu.watts": "PSU watts" };
const VM_METRICS = { cpu: "CPU %", mem_used_mib: "Memory used", disk_read_bps: "Disk read", disk_write_bps: "Disk write", net_rx_bps: "Net in", net_tx_bps: "Net out" };
const STEP_WORDS = { raw: "30-second readings", "5m": "5-minute averages", "1h": "hourly averages" };
/** What a legend line says for a series: a friendly name, never the raw id (a VM series by the VM's current name and its metric). */
export function seriesText(name) {
	const m = /^vm\.([^.]+)\.(.+)$/.exec(name);
	if (m) return `${clip(trendState.labels[`vm.${m[1]}`] ?? m[1].slice(0, 8), 40)} · ${VM_METRICS[m[2]] ?? "metric"}`;
	const f = /^hw\.fan\.(\d+)$/.exec(name);
	return HW_NAMES[name] ?? (f ? `Fan ${f[1]}` : "series");
}
/** The mean of the PRESENT fan values at each timestamp, null where no fan has a value there (so the line breaks, as a gap does). */
export function fanAverage(fans) {
	const by = new Map();
	for (const sr of fans) for (const p of Array.isArray(sr.points) ? sr.points : []) {
		if (!Array.isArray(p) || !Number.isFinite(p[0])) continue;
		const a = by.get(p[0]) ?? { sum: 0, n: 0 };
		if (typeof p[1] === "number" && Number.isFinite(p[1])) { a.sum += p[1]; a.n++; }
		by.set(p[0], a);
	}
	return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([at, a]) => [at, a.n ? Math.round((a.sum / a.n) * 100) / 100 : null]);
}

/** A drawn mark's record (for X and the panel's time) from the answer: a band's run or a rise's marker, by its key. */
function markOf(key, u, markers) {
	let m = /^unusual:([a-z0-9.]+):(up|down):(\d+)$/.exec(key);
	if (m) { const run = (u?.runs ?? []).find((r) => r?.series === m[1] && r.direction === m[2] && r.since === Number(m[3])); return run ? { key, kind: "unusual", run } : null; }
	m = /^rise:(\d+):/.exec(key);
	const marker = m ? (Array.isArray(markers) ? markers : []).find((x) => x?.kind === "trend" && x.at === Number(m[1])) : null;
	return marker ? { key, kind: "rise", marker } : null;
}

/** The #hw-trends section: range buttons (6 h, 48 h, 30 d, 400 d), a picker (Hardware, or one VM) and the chart. The choice is
 *  kept while the host tab is re-drawn. `fanSeriesNames` are the fans of the latest reading (hw.fan.<n>). */
function trendsSection(fanSeriesNames) {
	const head = h("div", { class: "section-label", text: "trends" });
	const view_ = h("div", { class: "trend-view" });
	const legend = h("ul", { class: "trend-legend" });
	const note = h("div", { class: "hint trend-note" });
	const steps = h("div", { class: "hint trend-steps" });
	const picker = h("select", { class: "trend-pick", "aria-label": "series" }, h("option", { value: "hw", text: "Hardware" }));
	const btns = RANGES.map(([k, label]) => h("button", { type: "button", class: "btn trend-range", "data-range": k, "aria-pressed": trendState.range === k ? "true" : "false", text: label }));
	// The chart sits in the Intersect window card: [>_] and the section's name, the figure number, the range shown.
	const rangeTxt = h("span", { class: "trend-fig-range" });
	const card = h("figure", { class: "window trend-card" },
		h("figcaption", { class: "window-bar" }, h("span", { text: "[>_] trends" }), h("span", { text: "[ FIG. 1 ]" }), rangeTxt),
		h("div", { class: "window-body" }, view_, legend));
	// Roadmap 3.6: the card is the anchor of a band's or rise's explanation panel (opened under it), and a line under the
	// chart says which judged series could not be scored yet and which mark is selected ([X] EXPLAIN).
	card.dataset.exId = "trends";
	const unusualNote = h("div", { class: "hint trend-unusual" });
	const xhint = h("div", { class: "hint ex-xhint" });
	const sec = h("div", { id: "hw-trends", class: "hw-trends", "data-ex-root": "chart" }, head, h("div", { class: "trend-controls" }, btns, picker), card, xhint, steps, unusualNote, note);
	const markWords = (mark) => (mark.kind === "rise" ? `fast rise at ${fmtTime(mark.marker.at, 0)}` : `${seriesText(mark.run.series)} ${mark.run.direction === "up" ? "higher" : "lower"} than usual`);
	/** Open a mark's explanation under the chart. A stretch clamped at the view's start has a start the 30-day scan does not
	 *  know (Ruling J): no request then, a fixed line says to widen the range. */
	const explainMark = (key, mark) => openPanel(card, key, { chart: true, anchorMs: mark.kind === "rise" ? mark.marker.at : (mark.run.since + mark.run.until) / 2,
		...(mark.run?.since_clamped ? { unavailable: "this stretch began before the chart's range: widen to 30 d to explain it" } : {}) });
	let marksByKey = new Map();
	const selectMark = (key, mark) => { trendState.sel = key; xhint.textContent = `[X] EXPLAIN · ${markWords(mark)}`; };
	setXTarget(() => { const m = trendState.sel && marksByKey.get(trendState.sel); if (!m || !card.isConnected) return false; explainMark(m.key, m); return true; });

	async function draw() {
		const token = ++trendState.token;
		const [, rangeLabel, ms] = RANGES.find(([k]) => k === trendState.range);
		rangeTxt.textContent = String(rangeLabel);
		const to = Date.now(), from = to - ms;
		const names = trendState.target === "hw" ? [...HW_TREND_SERIES, ...fanSeriesNames] : vmSeries(trendState.target);
		let ans = null;
		// Roadmap 3.6: the Hardware view asks for the unusual stretches too (only judged temperature series have them).
		try { ans = goodAnswer(await view("metrics", `${metricsQuery(names, from, to, 300)}${trendState.target === "hw" ? "&unusual=1" : ""}`)); } catch { ans = null; }
		if (token !== trendState.token) return; // a newer choice is on its way
		legend.replaceChildren(); note.textContent = ""; steps.textContent = ""; unusualNote.textContent = ""; xhint.textContent = "";
		setChartContext(null); marksByKey = new Map();
		// The Hardware view: the three temperature lines, then the average of the fans that are present (null where none is).
		let all = ans ? ans.series : [];
		if (ans && trendState.target === "hw") {
			const fans = ans.series.filter((sr) => /^hw\.fan\.\d+$/.test(sr.name));
			all = [...HW_TREND_SERIES.map((n) => ans.series.find((sr) => sr.name === n)).filter(Boolean), ...(fans.length ? [{ name: FAN_AVG, step: fans[0].step, points: fanAverage(fans) }] : [])];
		}
		const withData = all.filter((sr) => (sr.points ?? []).some((p) => Array.isArray(p) && typeof p[1] === "number"));
		if (!ans || !withData.length) { view_.replaceChildren(h("div", { class: "hint trend-empty", text: !ans ? "no history" : "no history in this range" })); keepChartPanel(new Set()); return; }
		Object.assign(trendState.labels, ans.labels && typeof ans.labels === "object" ? ans.labels : {});
		const u = trendState.target === "hw" && ans.unusual && typeof ans.unusual === "object" ? ans.unusual : null;
		// The explain marks belong to the Hardware view only (bands, and the [?] on fast rises): a VM's chart draws a rise as a plain line.
		const res = chart(view_, withData, ans.markers, { from, to }, {
			...(u ? { bands: Array.isArray(u.runs) ? u.runs : [], trendKey: trendOfLabel, onExplain: explainMark, onSelect: selectMark, selected: trendState.sel } : {}) });
		// The marks drawn this time (the X key and a kept selection look them up); a selection that is no longer drawn is dropped.
		marksByKey = new Map([...view_.querySelectorAll(".ch-ex")].map((e) => [e.dataset.key, markOf(e.dataset.key, u, ans.markers)]).filter(([, m]) => m));
		if (trendState.sel && marksByKey.get(trendState.sel)) selectMark(trendState.sel, marksByKey.get(trendState.sel)); else trendState.sel = null;
		setChartContext({ highlight: res.highlight, from, to, markers: Array.isArray(ans.markers) ? ans.markers : [] });
		// A repaint of the host tab built a new section: the open panel goes back under the card; a panel whose mark this
		// drawing no longer has (another range, a VM's chart) closes.
		restorePanel(sec);
		keepChartPanel(new Set(marksByKey.keys()));
		// "Not enough history": judged series the detector could not score yet (less than a week of same-hour history).
		if (u) { const missing = (Array.isArray(u.judged) ? u.judged : []).filter((n) => !(Array.isArray(u.scored) ? u.scored : []).includes(n)); if (missing.length) unusualNote.textContent = `${missing.map(seriesText).join(", ")}: not enough history to judge unusual stretches`; }
		const shown = withData.filter((sr) => res.drawn.includes(sr.name));
		legend.replaceChildren(...shown.map((sr, i) => h("li", { class: seriesClass(i, shown.length) }, h("span", { class: "sw" }), " ", seriesText(sr.name))));
		// One note on the step: a single sentence when every series has the same, otherwise each series with its own.
		const stepOf = (sr) => STEP_WORDS[sr.step] ?? "readings";
		const kinds = new Set(shown.map(stepOf));
		steps.textContent = kinds.size === 1 ? `${[...kinds][0]}` : shown.map((sr) => `${seriesText(sr.name)}: ${stepOf(sr)}`).join(" · ");
		const skippedSeries = withData.filter((sr) => !res.drawn.includes(sr.name)).map((sr) => seriesText(sr.name));
		if (skippedSeries.length) note.textContent = `not drawn (at most two units per chart: ${res.skipped.map((u) => u || "value").join(", ")}): ${skippedSeries.join(", ")}`;
	}
	btns.forEach((b) => b.addEventListener("click", () => { trendState.range = b.dataset.range; btns.forEach((x) => x.setAttribute("aria-pressed", String(x === b))); draw(); }));
	picker.addEventListener("change", () => { trendState.target = picker.value; draw(); });

	// The VM entries: the series list, grouped by uuid; labelled from the answer's `labels` (one small query for the CPU series).
	(async () => {
		try {
			const list = await view("metrics", "?list=1");
			const uuids = [...new Set((Array.isArray(list?.names) ? list.names : []).map((n) => /^vm\.([^.]+)\./.exec(n)?.[1]).filter(Boolean))].slice(0, 60);
			if (!uuids.length) return;
			const to = Date.now();
			try { Object.assign(trendState.labels, goodAnswer(await view("metrics", metricsQuery(uuids.map((u) => `vm.${u}.cpu`), to - 3600_000, to, 10)))?.labels ?? {}); } catch {}
			picker.append(...uuids.map((u) => h("option", { value: u, text: clip(trendState.labels[`vm.${u}`] ?? u.slice(0, 8), 40) })));
			if (uuids.includes(trendState.target)) picker.value = trendState.target; else trendState.target = "hw";
		} catch {}
	})();
	draw();
	return sec;
}

// ---- firmware (phase 13): GET /v1/firmware through the "firmware" view verb ------------------------------------------------
/** State words shown on each row (the word carries the meaning; the tag colour only echoes it). An unlisted state is shown
 *  clipped as received, never hidden. */
const FW_STATES = { "current": ["current", "muted"], "update-catalogued": ["update catalogued", "warn"], "update-not-catalogued": ["update published, not catalogued", "warn"], "not-published": ["not published", "muted"], "unknown": ["unknown", "muted"] };

/** One row per component of the latest check: component, running version, published version (the target of an update),
 *  state word. Every value is host or HPE data, so it goes in through textContent only and is clipped. Read-only: a
 *  firmware change is proposed through the agent and approved with Touch ID, never from this page. */
export function renderFirmware(fw) {
	const latest = fw.latest && typeof fw.latest === "object" ? fw.latest : null;
	const comps = latest && Array.isArray(latest.components) ? latest.components : [];
	const head = h("div", { class: "section-label", text: "firmware" });
	if (!latest) return h("div", { id: "hw-firmware", class: "hw-firmware" }, head, h("div", { class: "hint", text: "not checked yet" }));
	const rows = comps.slice(0, 8).map((c) => {
		const [word, tone] = FW_STATES[c.state] ?? [clip(c.state, 40) || "unknown", "muted"];
		const ver = (v, none) => (typeof v === "string" && v ? clip(v, 40) : none);
		return h("div", { class: "fw-row hw-block" },
			h("span", { class: "hw-item", text: clip(c.component, 20) || "?" }),
			h("span", { class: "mono", text: `running ${ver(c.running, "unknown")}` }),
			h("span", { class: "mono", text: `published ${ver(c.published, "none published")}` }),
			h("span", { class: `tag ${tone}`, text: word }));
	});
	return h("div", { id: "hw-firmware", class: "hw-firmware" }, head,
		h("div", { class: "hint", text: `checked ${fmtDate(latest.at)}` }),
		rows.length ? rows : h("div", { class: "hint", text: "no components reported" }));
}

// ---- Arc gaps (VM history and availability, roadmap 2.6): GET /api/view/arc-gaps ---------------------------------------
// The ledger of times an Azure Arc guest was out of contact: outages of Arc guests plus not-Connected intervals read from
// the inventory, for a date range (default the last 30 days). It exists to be pasted into a Sentinel heartbeat comparison,
// so "Copy as CSV" copies the broker's own CSV text (the route returns it inside the JSON as { format: "csv", csv }).
// Every value (VM name, cause text) is set as TEXT. The chosen range survives the host tab's repaints.
const arcRange = { from: null, to: null };
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);
/** The query string for the chosen range: whole UTC days, from 00:00:00 of `from` to 23:59:59 of `to`. */
function arcQuery(extra = "") {
	const from = arcRange.from ?? dayStr(Date.now() - 30 * 86_400_000), to = arcRange.to ?? dayStr(Date.now());
	return `?${extra}from=${encodeURIComponent(`${from}T00:00:00Z`)}&to=${encodeURIComponent(`${to}T23:59:59Z`)}`;
}
export function renderArcGaps() {
	const from = arcRange.from ?? dayStr(Date.now() - 30 * 86_400_000), to = arcRange.to ?? dayStr(Date.now());
	const out = h("div", { class: "hint", id: "arc-gaps-out", role: "status", text: "loading…" });
	const list = h("div", { id: "arc-gaps-list" });
	const fromEl = h("input", { type: "date", class: "input", id: "arc-from", "aria-label": "Arc gaps from (UTC date)", value: from });
	const toEl = h("input", { type: "date", class: "input", id: "arc-to", "aria-label": "Arc gaps to (UTC date)", value: to });
	const paintRows = (rows) => {
		if (!rows.length) { list.replaceChildren(h("div", { class: "hint", text: "No gaps in this range." })); return; }
		list.replaceChildren(h("table", { class: "table compact-table arc-table" },
			h("thead", {}, h("tr", {}, ["vm", "from", "to", "min", "class", "cause", "source"].map((t) => h("th", { class: t === "min" ? "n" : null, text: t })))),
			h("tbody", {}, rows.map((r) => h("tr", {},
				h("td", { text: clip(r.vm, 60) }),
				h("td", { class: "mono", text: fmtDate(r.from) }),
				h("td", { class: "mono", text: r.to ? fmtDate(r.to) : "still open" }),
				h("td", { class: "n num", text: String(r.minutes ?? "") }),
				h("td", {}, h("span", { class: `tag ${r.cls === "unplanned" ? "bad" : r.cls === "unexplained" ? "warn" : ""}`.trim(), text: clip(r.cls, 20) })),
				h("td", { title: clip(r.cause, 400), text: clip(r.cause, 120) }),
				h("td", { class: "mono", text: clip(r.source, 24) }))))));
	};
	const load = async () => {
		if (fromEl.value) arcRange.from = fromEl.value; if (toEl.value) arcRange.to = toEl.value;
		out.className = "hint"; out.textContent = "loading…";
		try {
			const r = await view("arc-gaps", arcQuery("format=json&"));
			if (r?.error) { list.replaceChildren(); out.className = "hint err"; out.textContent = `Arc gaps are not available: ${clip(r.error, 120)}`; return; }
			const rows = Array.isArray(r?.rows) ? r.rows : [];
			paintRows(rows);
			out.textContent = `${rows.length} row${rows.length === 1 ? "" : "s"} · UTC dates, whole days`;
		} catch (e) { list.replaceChildren(); out.className = "hint err"; out.textContent = `Arc gaps did not load: ${clip(e.message, 120)}`; }
	};
	const copy = async () => {
		if (fromEl.value) arcRange.from = fromEl.value; if (toEl.value) arcRange.to = toEl.value;
		try {
			const r = await view("arc-gaps", arcQuery("format=csv&"));
			if (r?.error || typeof r?.csv !== "string") throw new Error(r?.error ?? "no CSV in the answer");
			await navigator.clipboard.writeText(r.csv);
			out.className = "hint"; out.textContent = "Copied the CSV to the clipboard.";
		} catch (e) { out.className = "hint err"; out.textContent = `Not copied: ${clip(e.message, 120)}`; }
	};
	const el = h("div", { id: "arc-gaps", class: "arc-gaps" },
		h("div", { class: "section-label", text: "arc gaps" }),
		h("div", { class: "row tight" },
			h("label", { class: "label muted", for: "arc-from", text: "from" }), fromEl, h("label", { class: "label muted", for: "arc-to", text: "to" }), toEl,
			h("button", { type: "button", class: "btn ghost", id: "arc-load", text: "show", onclick: load }),
			h("button", { type: "button", class: "btn", id: "arc-copy", text: "Copy as CSV", title: "Copy the ledger for this range as CSV, for a Sentinel heartbeat comparison", onclick: copy }), out),
		list);
	load();
	return el;
}

// ---- restore proofs (roadmap 2.7, Task 4): the | RESTORE PROOFS section of the Backups tab --------------------------------
// The agent's /api/view/restores (ui.ts consoleRestores, restores-view.ts): the broker's GET /v1/restores read field by field
// (no reason text, no copy names), with each VM's proof state (ok, stale, none) by the restores duty's own rule and the next
// test's state as a fixed word (card, scheduled, skipped, none, off), so this file re-implements neither. Per long-lived VM a
// proof card: last proof and its age, RPO, RTO split into import / boot / shutdown, a 12-run sparkline of RTO, the step a failed
// run died at, the backup chain the job read, and the boot screenshot of the proving run as an image from the signed-in route
// /api/restores/<uuid>/screenshot (ruling M; a picture only, never read). Every value is set as TEXT (h's `text`,
// textContent), numbers are checked with Number.isFinite, times are the browser's local 24-hour time, and nothing
// site-specific lives here. An older agent without the view (404) or a broker with no restore proofs gives one hint line and the
// rest of the tab still draws.
const fin = (n) => typeof n === "number" && Number.isFinite(n);
/** Seconds as a short figure: "45 s", "11 min", "8.3 h"; "—" for none. */
const rpDur = (s) => (!fin(s) ? "—" : s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 360) / 10} h`);
/** An ISO time as the browser's local date and 24-hour time in the Intersect date style ("2026.12.16 11:00"); "—" for none. */
const rpWhen = (iso) => {
	const t = Date.parse(iso ?? "");
	if (!Number.isFinite(t)) return "—";
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
	return `${p.year}.${p.month}.${p.day} ${p.hour}:${p.minute}`;
};
function restoresBlock(r) {
	const label = h("div", { class: "section-label", text: "restore proofs" });
	if (!r || typeof r !== "object") return h("div", { id: "restores" }, label, h("div", { class: "hint", text: "Restore proofs are not available from the broker yet." }));
	if (r.error === true) return h("div", { id: "restores" }, label, h("div", { class: "hint err", text: "Restore proofs are not available now: the broker could not give the restore proofs now." }));
	const vms = Array.isArray(r.vms) ? r.vms.filter((v) => v && typeof v === "object") : [];
	const left = Array.isArray(r.leftovers) ? r.leftovers.filter((l) => l && typeof l === "object") : [];
	const maxAge = fin(r.max_age_days) ? r.max_age_days : 35;
	const n = r.next && typeof r.next === "object" ? r.next : {};
	const nextText = n.state === "off" ? "restore tests switched off (RESTORE_OFF)"
		: n.state === "card" ? `${String(n.vm ?? "?")}: plan ${String(n.plan ?? "?")} ${n.plan_status === "pending" ? "waits for your Touch ID" : `is ${String(n.plan_status ?? "?")}`}`
		: n.vm && (n.state === "scheduled" || n.state === "skipped") ? `${String(n.vm)} · ${rpWhen(n.due_at)}${n.state === "skipped" ? " · today's slot was skipped" : ""}` : "no long-lived VM can be proven now";
	const head = h("div", { class: "rp-meta" },
		h("span", { class: "label muted", text: "next test" }), h("span", { id: "rp-next", class: "mono", text: nextText }),
		h("span", { class: "label muted", text: "approval" }), h("span", { class: "mono", text: r.policy === "auto" ? "by policy" : "your Touch ID" }),
		h("span", { class: "label muted", text: "limit" }), h("span", { class: "mono", text: `proof under ${maxAge} days` }));
	const leftovers = left.length ? h("div", { id: "rp-leftovers", class: "callout warn" }, h("span", { class: "label", text: "left behind" }),
		h("div", {}, ...left.map((l) => h("div", { class: "mono rp-left" },
			`${l.source ? `copy of ${String(l.source)} · ` : ""}${String(l.uuid ?? "a copy")}${l.power_state ? ` · ${String(l.power_state).toLowerCase()}` : ""}${l.contained ? " · contained" : ""}`,
			l.since ? " · " : null, l.since ? h("span", { class: "rp-since", text: `since ${rpWhen(l.since)}` }) : null)),
			// What removes a copy depends on whether a restore run recorded it (R2: restore_cleanup accepts only a recorded copy).
			h("div", { class: "hint", text: left.every((l) => l.recorded === true)
				? "Never removed automatically: ask the agent for restore_cleanup of its uuid; your Touch ID approves it."
				: "Never removed automatically. A copy no restore run recorded is refused by restore_cleanup: remove it by hand after a look." }))) : null;
	return h("div", { id: "restores" }, label, head, leftovers,
		vms.length ? h("div", { class: "rp-grid" }, vms.map((v, i) => rpCard(v, i))) : h("div", { class: "hint", text: "No long-lived VM in the rotation." }));
}
/** One VM's proof card. */
function rpCard(v, i) {
	const runs = (Array.isArray(v.runs) ? v.runs : []).filter((x) => x && typeof x === "object").slice(-12);
	const okRuns = runs.filter((x) => x.outcome === "ok");
	const lastOk = okRuns[okRuns.length - 1] ?? null;
	const lr = v.last_run && typeof v.last_run === "object" ? v.last_run : null;
	const age = fin(v.age_days) ? v.age_days : null;
	const failed = lr && lr.outcome !== "ok";
	// The proof state comes from the agent (restores-view.ts proofState, the duty's rule).
	const tone = failed ? "fail" : v.proof === "ok" ? "ok" : "warn";
	const word = failed ? (lr.outcome === "failed" ? "failed" : "interrupted") : v.proof === "none" ? "no proof yet" : v.proof === "stale" ? "proof too old" : "proven";
	const stat = (k, val, sub) => h("div", { class: "rp-stat" }, h("div", { class: "label muted", text: k }), h("div", { class: "value num", text: val }), h("div", { class: "delta", text: sub ?? "" }));
	// RTO split: import, boot and shutdown of the run that proved the VM, as a bar of three parts (widths through the CSSOM).
	const parts = lastOk ? [["import", lastOk.import_s], ["boot", lastOk.boot_s], ["shutdown", lastOk.shutdown_s]].filter(([, s]) => fin(s)) : [];
	const total = parts.reduce((a, [, s]) => a + s, 0);
	const bar = h("div", { class: "rp-split", role: "img", "aria-label": parts.map(([k, s]) => `${k} ${rpDur(s)}`).join(", ") || "no measured run" },
		...parts.map(([k]) => h("i", { class: `rp-${k}` })));
	if (total > 0) [...bar.children].forEach((el, k) => { el.style.width = `${(100 * parts[k][1]) / total}%`; });
	// A sparkline of RTO over the last runs: one point per run (minutes), a failed or unmeasured run is a gap.
	const pts = runs.map((x, k) => [k, x.outcome === "ok" && fin(x.rto_s) ? x.rto_s / 60 : null]);
	const chain = lastOk?.chain && typeof lastOk.chain === "object" ? lastOk.chain : null;
	const name = String(v.vm ?? v.uuid ?? "?");
	// Ruling M: the proving run's boot screenshot, from the signed-in route. A picture for the owner, never read; if it does
	// not load, the image goes and a line says so.
	let shot = null;
	if (lastOk?.screenshot === true && typeof v.uuid === "string") {
		const note = h("div", { class: "hint rp-shotnote", text: "" });
		const img = h("img", { class: "rp-shot", src: media.restoreShot(v.uuid), alt: `Boot screenshot of ${name} from its last restore test (taken from the console, never read by the agent)`,
			onerror: () => { img.remove(); note.textContent = "The boot screenshot could not be loaded."; } });
		shot = h("figure", { class: "rp-shotbox" }, img, note);
	}
	return h("div", { class: `rp-card rp-tone-${tone}`, id: `rp-${i}`, "data-vm": name },
		h("div", { class: "rp-head" }, h("span", { class: "rp-name", text: name }), h("span", { class: `status ${tone}`, text: word })),
		h("div", { class: "rp-stats" },
			// The age is the figure (it is what the 35-day rule judges); the date sits under it (a full date does not fit a third).
			stat("last proof", v.last_ok_at ? (age !== null ? `${age} d ago` : "?") : "never", v.last_ok_at ? rpWhen(v.last_ok_at).slice(0, 10) : null),
			stat("rpo", rpDur(v.rpo_s), "restore point age"),
			stat("rto", rpDur(v.rto_s), "import + boot")),
		h("div", { class: "rp-splitrow" }, bar, h("div", { class: "rp-legend mono", text: parts.length ? parts.map(([k, s]) => `${k} ${rpDur(s)}`).join(" · ") : "no measured run yet" })),
		h("div", { class: "rp-trend" }, h("span", { class: "label muted", text: `rto · ${runs.length} run${runs.length === 1 ? "" : "s"}` }), sparkline(pts, { w: 120, h: 22, label: "restore time of each run, failed runs as gaps" })),
		failed ? h("div", { class: "rp-failstep mono", text: `last run ${lr.outcome === "failed" ? `failed at step ${String(lr.step ?? "?")}` : "was interrupted"} · ${rpWhen(lr.at)}${lr.plan ? ` · ${String(lr.plan)}` : ""}` }) : null,
		shot,
		h("div", { class: "rp-foot hint", text: chain && fin(chain.points) ? `backup chain ${chain.points} point${chain.points === 1 ? "" : "s"}${fin(chain.gaps_7d) ? `, ${chain.gaps_7d} gap${chain.gaps_7d === 1 ? "" : "s"} in 7 days` : ""}` : "backup chain not read yet" }));
}

export async function renderBackups() {
	// The restore proofs are optional (an older broker has no /v1/restores): their section says so when the read fails.
	const [b, rs] = await Promise.all([view("backups"), view("restores").catch(() => null)]);
	$("#tab-backups").replaceChildren(
		h("div", { class: "section-label", text: "jobs" }),
		h("dl", {}, b.jobs.map((j) => h("div", { class: "meta-row" }, h("dt", { text: j.kind }), h("dd", { text: `${j.name}${j.mode ? ` · ${j.mode}` : ""}` })))),
		h("div", { class: "section-label", text: "recent runs" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "job" }), h("th", { text: "started" }), h("th", { class: "n", text: "min" }))),
			h("tbody", {}, b.recent_runs.map((r) => h("tr", {}, h("td", {}, h("span", { class: `status ${r.status === "success" ? "ok" : "fail"}`, text: r.status })), h("td", { text: r.job }), h("td", { class: "mono", text: fmtDate(r.started) }), h("td", { class: "n", text: r.minutes ?? "—" }))))),
		restoresBlock(rs));
}

export async function renderLog() {
	const l = await view("log", "?entries=15");
	$("#tab-log").replaceChildren(h("div", { class: "section-label", text: `operations log · ${l.file}` }),
		...l.entries.slice().reverse().map((e) => h("div", { class: "log-entry" }, h("span", { class: "label", text: e.day ? e.day.replace(/-/g, ".") : "" }), h("div", { html: md(e.text) }))));
}

// Maintenance-aware incidents (Wave 1 speed task 4b; agent src/incidents-wire.ts incidentsView): one row per window
// (lock or plan), newest first: window id, scope, why, from/to, alerts folded (with a per-duty count as the row's title),
// the mode it ran in and the outcome. The agent sends no alert text here, and every value is set as text (h's `text`,
// i.e. textContent), never as HTML. Absent (an older agent) → nothing is drawn.
function incidentsBlock(inc) {
	if (!inc || typeof inc !== "object") return null;
	const rows = Array.isArray(inc.windows) ? inc.windows : [];
	const label = h("div", { id: "incidents-label", class: "section-label", text: `incidents · ${inc.mode ?? "?"} · ${rows.length}` });
	// Incon item 7: while the agent's lock/plan reads fail, one short line (built here from a time and a count, set as
	// text). It shows in every branch below, the error and empty ones included. Not a section label, not a row: the
	// ui-test counts both.
	const r = inc.reads && typeof inc.reads === "object" ? inc.reads : null;
	const reads = r ? [h("div", { id: "incidents-reads", class: "hint", text: `lock/plan reads failing since ${fmtDate(r.since).slice(11)} UTC (${Number(r.fails) || 0})` })] : [];
	if (inc.error) return h("div", { id: "incidents" }, label, ...reads, h("div", { class: "hint", text: String(inc.error) }));
	if (!rows.length) return h("div", { id: "incidents" }, label, ...reads, h("div", { class: "hint", text: "No maintenance window seen yet. A lock that names VMs, a maintenance lock or a running plan opens one." }));
	// Existing status classes only (app.css): all clear is ok; everything else (pending, re-investigated, observe) is info.
	const tone = (o) => (/^all clear/.test(o) ? "ok" : "info");
	return h("div", { id: "incidents" }, label, ...reads,
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, ...["window", "scope", "why", "from", "to", "folded", "mode", "outcome"].map((t) => h("th", { ...(t === "folded" ? { class: "n" } : {}), text: t })))),
			h("tbody", {}, rows.map((r) => h("tr", { class: "inc-row", title: Object.entries(r.duties ?? {}).map(([d, n]) => `${d} ${n}`).join(", ") },
				h("td", { class: "mono", text: String(r.id ?? "") }), h("td", { text: String(r.scope ?? "") }), h("td", { text: String(r.why ?? "") }),
				h("td", { class: "mono", text: fmtDate(r.from) }), h("td", { class: "mono", text: r.to ? fmtDate(r.to) : "open" }),
				h("td", { class: "n", text: String(r.folded ?? 0) }), h("td", { text: String(r.mode ?? "") }),
				h("td", {}, h("span", { class: `status ${tone(String(r.outcome ?? ""))}`, text: String(r.outcome ?? "") })))))));
}

// ---- incident reports (roadmap 2.3, Task 6): the | REPORTS list in the Watch tab and the report view ------------------------
// The agent's /api/view/reports and /api/view/report/<id> (agent src/reports-view.ts). Alert texts, action and iLO lines and
// outage causes can quote guests, the iLO or the model: every value is set as TEXT (h's `text`, i.e. textContent), never as
// HTML; the timeline (timeline.js) keeps the same rule. The report view replaces the Watch tab's body until "back" is pressed,
// and stays open across the 60-second repaints (reportState.open). Nothing here changes anything: "propose" only pre-fills
// the composer (hooks.askAbout), the owner sends it, and any plan the agent then proposes still waits for Touch ID.
const reportState = { open: null };
/** Open one report's view in the Watch tab (row click, the mock-up's &report=). */
export function openReport(id) {
	reportState.open = typeof id === "string" && id ? id : null;
	if (hooks.currentTab() === "watch") return renderWatch();
	hooks.showTab("watch");
}
hooks.openReport = openReport;
const REP_STATUS = { open: ["open", "warn"], "needs-you": ["needs you", "fail"], closed: ["closed", "ok"] };
const scopeText = (sc) => (sc === "host" ? "host" : Array.isArray(sc) && sc.length ? sc.map((v) => clip(v, 40)).join(", ") : "—");
const repStatus = (st) => { const [word, cls] = REP_STATUS[st] ?? [clip(st, 20) || "?", "info"]; return h("span", { class: `status ${cls}`, text: word }); };
/** Minutes as the figure caption writes a span: "30 min", "5 h". */
const spanWords = (ms) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`; };

/** The | REPORTS section: one row per report (open first), a click opens it. Null for an older agent (no answer). */
function reportsBlock(rl) {
	if (!rl || typeof rl !== "object" || rl.error) return null;
	const rows = Array.isArray(rl.reports) ? rl.reports : [];
	const label = h("div", { id: "reports-label", class: "section-label", text: `reports · ${rl.mode ?? "?"} · ${rows.length}` });
	if (!rows.length) return h("div", { id: "reports" }, label, h("div", { class: "hint", text: rl.mode === "off" ? "Incident reports are off (AGENT_REPORTS=off) or not wired in yet." : "No incident report yet. Each episode of alerts becomes one report here." }));
	return h("div", { id: "reports" }, label,
		h("table", { class: "table rep-table" }, h("thead", {}, h("tr", {}, ...["state", "kind", "scope", "opened", "min", "alerts", "guests down"].map((t) => h("th", { ...(["min", "alerts", "guests down"].includes(t) ? { class: "n" } : {}), text: t })))),
			h("tbody", {}, rows.map((r) => h("tr", { class: "rep-row", "data-id": String(r.id ?? ""), tabindex: "0", title: r.spoken ? clip(r.spoken, 200) : "open the report",
				onclick: () => openReport(String(r.id ?? "")), onkeydown: (ev) => { if (ev.key === "Enter") { ev.preventDefault(); openReport(String(r.id ?? "")); } } },
				h("td", {}, repStatus(r.status)),
				h("td", {}, h("span", { text: clip(r.kind, 20) }), r.knownPattern ? [" ", h("span", { class: "tag muted rep-known", text: "known pattern" })] : null),
				h("td", { text: scopeText(r.scope) }),
				h("td", { class: "mono", text: fmtDate(r.opened) }),
				h("td", { class: "n", text: typeof r.minutes === "number" ? String(r.minutes) : "open" }),
				h("td", { class: "n", text: String(r.alerts ?? 0) }),
				h("td", { class: "n", text: typeof r.guestsDown === "number" ? String(r.guestsDown) : "unknown" }))))));
}

/** A small facts table (header words, rows of text cells); null when there are no rows. */
function factTable(title, heads, rows, numCols = []) {
	if (!rows.length) return null;
	return h("div", { class: "rep-sub" }, h("div", { class: "label muted", text: title }),
		h("table", { class: "table compact-table" }, h("thead", {}, h("tr", {}, heads.map((t, i) => h("th", { ...(numCols.includes(i) ? { class: "n" } : {}), text: t })))),
			h("tbody", {}, rows.map((cells) => h("tr", {}, cells.map((c, i) => (c instanceof Node ? h("td", {}, c) : h("td", { class: numCols.includes(i) ? "n" : i === 0 ? "mono" : null, text: String(c ?? "") }))))))));
}

/** The report view: header, spoken line, the timeline figure, the facts, then the cause (apart from the facts), memory and
 *  the next step. `d` is the agent's /api/view/report/<id> answer. */
function reportView(d) {
	const back = h("button", { type: "button", class: "btn ghost", id: "report-back", text: "← watch", onclick: () => { reportState.open = null; renderWatch(); } });
	const f = d.facts && typeof d.facts === "object" ? d.facts : null;
	const items = Array.isArray(d.items) ? d.items : [];
	const spanMs = f ? Date.parse(f.span?.to) - Date.parse(f.span?.from) : (Date.parse(d.closed ?? "") || Date.now()) - Date.parse(d.opened);
	const meta = [["opened", fmtDate(d.opened)], ["closed", d.closed ? `${fmtDate(d.closed)} · ${d.minutes ?? "?"} min` : "still open"], ["alerts", String(d.alerts ?? 0)],
		["guests down", typeof d.guestsDown === "number" ? String(d.guestsDown) : "unknown"], ...(d.serious ? [["serious event", `${clip(d.serious.kind, 20)} at ${fmtDate(d.serious.at)}`]] : []),
		...(Array.isArray(d.links) && d.links.length ? [["linked", d.links.map((l) => clip(l, 30)).join(", ")]] : [])];
	const legend = h("ul", { class: "tl-legend" }, [["alert", "alert"], ["recovery", "recovery"], ["plan", "plan"], ["action", "autopilot / guard / hardware action"], ["outage", "guest outage"], ["planned", "planned outage"], ["temp", "temperature"], ["hot", "hottest series"]]
		.map(([k, t]) => h("li", {}, h("span", { class: `sw tl-sw-${k}` }), t)));
	const fig = h("figure", { class: "window rep-fig" },
		h("figcaption", { class: "window-bar" }, h("span", { text: "[>_] timeline" }), h("span", { text: "[ FIG. 1 ]" }), h("span", { text: Number.isFinite(spanMs) ? spanWords(spanMs) : "" })),
		h("div", { class: "window-body" }, timelineSvg(d, f, { now: Date.now(), label: `timeline of incident report ${clip(d.id, 40)}` }), legend));

	// Facts: built in code by the agent; text cells are data (set as text).
	const factsEls = [];
	if (!f) factsEls.push(h("div", { class: "hint", text: "Facts are built when the report closes (and refreshed while it is open)." }));
	else if (!f.complete) factsEls.push(h("div", { class: "hint err", text: `facts incomplete: ${(Array.isArray(f.missing) ? f.missing : []).map((m) => clip(m, 30)).join(", ") || "?"} could not be read` }));
	const tm = (v) => fmtDate(v).slice(11) || "—";
	factsEls.push(factTable("alerts and recoveries", ["time", "duty", "level", "vm", "text"], items.map((i) => [tm(i.at), clip(i.duty, 20), h("span", { class: `status ${i.level === "alert" ? "fail" : i.level === "recovered" ? "ok" : "info"}`, text: clip(i.level, 12) }), clip(i.scope ?? "", 40), clip(i.text, 300)])));
	if (d.itemsDropped > 0) factsEls.push(h("div", { class: "hint", text: `${d.itemsDropped} more alert${d.itemsDropped === 1 ? "" : "s"} counted, not kept (a storm)` }));
	if (f) {
		factsEls.push(
			factTable("plans", ["time", "plan", "verb", "vm", "status"], (f.plans ?? []).map((p) => [tm(p.at), clip(p.id, 40), clip(p.verb, 30), clip(p.vm ?? "", 40), clip(p.status, 20)])),
			factTable("actions", ["time", "source", "text"], (f.actions ?? []).map((a) => [tm(a.at), clip(a.source, 12), clip(a.text, 300)])),
			factTable("iLO log", ["time", "log", "text"], (f.iloLines ?? []).map((a) => [tm(a.at), clip(a.log, 4), clip(a.text, 300)])),
			factTable("guest outages", ["from", "vm", "to", "min", "class", "cause"], (f.outages ?? []).map((o) => [tm(o.from), clip(o.vm, 40), o.to ? tm(o.to) : "still down", String(o.minutes ?? ""), clip(o.cls, 20), clip(o.cause, 200)]), [3]),
			factTable("temperatures", ["series", "min C", "max C"], (f.temps ?? []).map((t) => [clip(t.series, 40), String(t.min), String(t.max)]), [1, 2]));
		const gd = (f.guestsDown ?? []).filter((g) => g.minutes > 0);
		factsEls.push(h("div", { class: "hint", text: f.complete ? (gd.length ? `guests down: ${gd.map((g) => `${clip(g.vm, 40)} ${g.minutes} min`).join(", ")}` : "no guest was down") : "guests down: unknown (facts incomplete)" }));
	}

	// The cause: the model's reading, checked in code against the facts; at most three lines, shown apart from the facts.
	const c = d.cause && typeof d.cause === "object" ? d.cause : { lines: [], dropped: 0, why: [] };
	const lines = Array.isArray(c.lines) ? c.lines : [];
	const dropped = Number(c.dropped) || 0;
	const cause = h("div", { id: "report-cause", class: "rep-cause" },
		lines.length ? lines.map((l) => h("div", { class: "rep-cause-line", text: clip(l, 200) })) : h("div", { class: "hint", text: d.status === "closed" ? "none (the model gave no cause, or none passed the check)" : "not yet: the cause is asked for when the report opens and closes" }),
		dropped ? h("div", { id: "report-cause-dropped", class: "hint", text: `${dropped} cause line${dropped === 1 ? "" : "s"} dropped${Array.isArray(c.why) && c.why.length ? `: ${c.why.map((w) => clip(w, 80)).join("; ")}` : ""}` }) : null,
		h("div", { class: "hint", text: "The model's reading, probably; a line naming a VM, plan, duty or time the facts cannot vouch for is dropped." }));

	const m = d.memory && typeof d.memory === "object" ? d.memory : null;
	const memory = h("div", { id: "report-memory", class: "rep-memory" },
		!m ? h("span", { class: "hint", text: "No memory yet: written when the report closes." })
			: [h("span", { text: m.seen ? `seen before ${m.seen} time${m.seen === 1 ? "" : "s"}${m.last ? `, last ${fmtDate(m.last.at)}, closed after ${m.last.minutes ?? "?"} min, resolved by ${clip(m.last.resolvedBy, 20)}` : ""}` : "not seen before" }),
				...(m.knownPattern ? [" ", h("span", { class: "tag muted", text: "known pattern" })] : []),
				m.last?.cause ? h("div", { class: "hint", text: `cause then (probably): ${clip(m.last.cause, 200)}` }) : null]);
	// Roadmap 3.3: the confirmed memory entries this report's triage answer cited ("matches memory m<id>" or "contradicts
	// memory m<id>"), each a link to its card in the Memory tab (hooks.openMemory). Ids and two fixed words only (the agent
	// re-checks their shape: reports-view.ts citationsOf); set as text.
	const cited = (Array.isArray(d.memoryCited) ? d.memoryCited : []).filter((c) => /^m[1-9]\d{0,5}$/.test(String(c?.id ?? "")) && (c.how === "matches" || c.how === "contradicts"));
	const citedEl = cited.length ? h("div", { id: "report-cited", class: "rep-cited" }, h("span", { class: "label muted", text: "memory cited" }),
		cited.map((c) => h("button", { type: "button", class: "btn ghost mem-cite", "data-id": c.id, title: `open ${c.id} in the Memory tab`, text: `${c.how} ${c.id}`, onclick: () => hooks.openMemory(c.id) }))) : null;

	const n = d.next && typeof d.next === "object" ? d.next : null;
	const names = Array.isArray(d.scope) && d.scope.length ? d.scope.map(String) : ["the host"];
	const propose = () => hooks.askAbout(names, `Propose ${n.verb} as the next step of incident report ${d.id}${Array.isArray(d.scope) && d.scope.length ? ` for ${d.scope.join(", ")}` : ""}${n.record ? ` (it worked ${n.record.ok} of ${n.record.of} times before)` : ""}. Prepare the plan for my Touch ID; run nothing else. `);
	const next = h("div", { id: "report-next", class: "rep-next" },
		// (h() flattens one level of children: the optional pair is spread, not nested.)
		n ? [h("span", { text: clip(n.line, 200) }), ...(n.verb ? [" ", h("button", { type: "button", class: "btn", id: "report-propose", title: "Pre-fill the message box with this request; nothing is sent or approved until you act", text: `propose ${clip(n.verb, 30)}`, onclick: propose })] : [])]
			: h("span", { class: "hint", text: "No next step suggested." }));

	return h("div", { id: "report-view", class: "rep-view", "data-id": String(d.id ?? "") },
		h("div", { class: "row tight" }, back),
		h("div", { class: "section-label", text: `report · ${clip(d.id, 40)}` }),
		h("div", { class: "rep-head" }, repStatus(d.status), h("span", { class: "tag muted", text: clip(d.kind, 20) }), d.knownPattern ? h("span", { class: "tag muted", text: "known pattern" }) : null, h("span", { class: "rep-scope", text: scopeText(d.scope) })),
		h("dl", { class: "rep-meta" }, meta.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		d.spoken ? h("p", { id: "report-spoken", class: "rep-spoken", text: clip(d.spoken, 300) }) : null,
		h("div", { class: "section-label", text: "timeline" }), fig,
		h("div", { class: "section-label", text: "facts" }), h("div", { class: "rep-facts" }, factsEls.filter(Boolean)),
		h("div", { class: "section-label", text: "cause (probably)" }), cause,
		h("div", { class: "section-label", text: "memory" }), memory, citedEl,
		h("div", { class: "section-label", text: "next step" }), next);
}

// Standing duties (phase 4b): each duty's latest status, then the incidents, the incident reports and the feed of alerts and
// recoveries, newest first. With a report open (reportState.open) the tab shows that report's view instead.
export async function renderWatch() {
	const w = await api("/api/watch?items=60");
	const names = Object.keys(w.status).sort();
	const bad = names.filter((n) => !w.status[n].ok).length;
	const tag = $("#watch-tag");
	if (bad) { const t = tag ?? h("button", { id: "watch-tag", class: "tag bad", onclick: () => hooks.showTab("watch") }); t.textContent = `watch · ${bad}`; if (!tag) $("#status-tags").prepend(t); }
	else tag?.remove();
	if (reportState.open) {
		const id = reportState.open;
		let d = null, why = "";
		try { d = await view(`report/${encodeURIComponent(id)}`); } catch (e) { why = e?.message ?? "no answer"; }
		if (reportState.open !== id) return; // "back" was pressed meanwhile
		if (d && !d.error) { $("#tab-watch").replaceChildren(reportView(d)); return; }
		$("#tab-watch").replaceChildren(h("div", { id: "report-view", class: "rep-view", "data-id": id },
			h("div", { class: "row tight" }, h("button", { type: "button", class: "btn ghost", id: "report-back", text: "← watch", onclick: () => { reportState.open = null; renderWatch(); } })),
			h("div", { class: "hint err", text: `The report ${clip(id, 40)} did not load: ${clip(d?.error ?? why, 160)}` })));
		return;
	}
	// An older agent (or a failed read) has no reports view: the section is left out, the rest of the tab still draws.
	const rl = await view("reports").catch(() => null);
	// Roadmap 3.6: each explainable row's key (computed here, as the agent does) and the kept answers (one list read): a row
	// with a kept answer shows its verdict tag, the others [?]. A failed list read leaves [?] everywhere.
	const [keys, kept] = await Promise.all([Promise.all(w.items.map((i) => (explainableRow(i) ? feedKey(i).catch(() => null) : null))), keptAnswers()]);
	if (reportState.open) return; // a report was opened while the keys were computed
	const feedRow = (i, n) => {
		const row = h("div", { class: "log-entry", "data-level": i.level, "data-duty": i.duty, ...(keys[n] ? { "data-ex-id": keys[n] } : {}) });
		// W0.6: a triage report keeps its lines (class feed-lines: pre-wrap); still set as text, never as HTML.
		row.append(h("span", { class: "label", text: `${fmtDate(i.at)} · ${i.duty}` }), h("div", {}, h("span", { class: `tag ${i.level === "alert" ? "bad" : "muted"}`, text: i.level }), " ",
			h("span", { class: i.duty === "triage" ? "feed-text feed-lines" : "feed-text", text: i.text }), keys[n] ? " " : null, keys[n] ? rowControl(row, i, keys[n], kept) : null));
		return row;
	};
	$("#tab-watch").replaceChildren(
		h("div", { class: "section-label", text: "standing duties" }),
		names.length ? h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "duty" }), h("th", { text: "state" }), h("th", { text: "last" }), h("th", { text: "next" }))),
			h("tbody", {}, names.map((n) => { const s = w.status[n]; return h("tr", { title: s.summary }, h("td", { text: n }),
				// W0.6: a duty with nothing to judge yet (pending) is neither ok nor a problem.
				h("td", {}, h("span", { class: `status ${s.pending ? "info" : s.ok ? "ok" : "fail"}`, text: s.pending ? "pending" : s.ok ? "ok" : "attention" }), " ", h("span", { class: "hint", text: s.summary })),
				h("td", { class: "mono", text: fmtDate(s.last).slice(11) }), h("td", { class: "mono", text: fmtDate(s.next) })); }))) : h("div", { class: "hint", text: "no duty has run yet" }),
		// An older agent sends no incidents field: incidentsBlock gives null, which replaceChildren would draw as "null".
		...[incidentsBlock(w.incidents), reportsBlock(rl)].filter(Boolean),
		// The feed (alerts, recoveries and triage reports), labelled "feed" since the incident reports took "reports" (Task 6).
		h("div", { class: "section-label", text: `feed · ${w.items.length}` }),
		w.items.length ? h("div", { class: "stack", "data-ex-root": "watch" }, w.items.map(feedRow)) :
			h("div", { class: "hint", text: "Nothing to report yet. Alerts and recoveries appear here and as macOS notifications." }));
	restorePanel($("#tab-watch"));
}
