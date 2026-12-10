// panels.js: the smaller panels of the console, moved out of app.js in phase 9 with their behaviour unchanged:
// the status tags in the top bar, the host summary in the rail (the ONE compact place the host is shown outside the
// host tab), and the host, backups, log and watch tabs.

import { $, h, api, view, fmtDate, kv, bar, md, hooks } from "./core.js";
import { renderApprovals } from "./approvals.js";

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
	const [host, srs, health, patch, hw, fw] = await Promise.all([view("host"), view("srs"), panelCache.health ? Promise.resolve(panelCache.health) : view("health"), view("patch-status"), view("hardware").catch(() => null), view("firmware").catch(() => null)]);
	const sr = srs.find((s) => s.name === "Local storage") ?? srs[0];
	const stat = (label, value, delta, accent) => h("div", { class: `stat${accent ? " accent-rule" : ""}` }, h("div", { class: "label muted", text: label }), h("div", { class: "value num", text: value }), h("div", { class: "delta", text: delta }));
	const checks = health.checks;
	$("#tab-host").replaceChildren(
		h("div", { class: "section-label", text: "host" }),
		h("div", { class: "stats4" },
			stat("memory used", `${host.memory_gib.used} GiB`, `of ${host.memory_gib.total} GiB`),
			stat("disk physically used", `${sr.physical_used_pct} %`, `${sr.physical_used_gib} of ${sr.size_gib} GiB · ${sr.allocated_gib} GiB allocated`),
			stat("health checks", `${checks.filter((c) => c.result === "PASS").length}/${checks.filter((c) => c.result !== "INFO").length}`, `checked ${fmtDate(health.checked_at)}`, true),
			stat("next patch day", fmtDate(patch.next_run_day).slice(0, 10), patch.overdue ? "overdue" : `last done ${patch.last_month_done ?? "never"}`)),
		hw && typeof hw === "object" && !hw.error ? renderHardware(hw) : null,
		fw && typeof fw === "object" && !fw.error ? renderFirmware(fw) : null,
		h("div", { class: "section-label", text: "health checks" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "check" }), h("th", { text: "detail" }))),
			h("tbody", {}, checks.map((c) => h("tr", {}, h("td", {}, h("span", { class: `status ${c.result === "PASS" ? "ok" : c.result === "FAIL" ? "fail" : "info"}`, text: c.result })), h("td", { text: c.check }), h("td", { class: "mono", text: c.detail.trim() }))))),
		h("div", { class: "section-label", text: "patching" }),
		h("dl", {}, [["schedule", patch.schedule], ["launch agent", patch.launch_agent_loaded ? "loaded" : "NOT loaded"], ["in progress", patch.patch_run_in_progress ? "yes" : "no"], ["latest log", patch.latest_log ?? "—"]]
			.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		h("pre", { class: "code", text: patch.latest_log_summary.join("\n") || "no runs yet" }));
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
	const fanEls = fans.map((f) => h("span", { class: `hw-fan${f.missing ? " missing" : ""}${!f.missing && !hwOk(f.health) ? " bad" : ""}`, text: `${f.name} · ${f.missing ? "missing" : `${f.pct} %${hwOk(f.health) ? "" : ` · ${clip(f.health, 20) || "unknown"}`}`}` }));

	// Temperatures: the five with the highest share of their own critical limit (a sensor with no reading or no limit is skipped).
	const alertPct = cfg.pct?.alert ?? 85;
	const sensors = (Array.isArray(r.sensors) ? r.sensors : []).filter((s) => typeof s.c === "number" && typeof s.critical === "number" && s.critical > 0)
		.map((s) => ({ ...s, pct: (s.c / s.critical) * 100 })).sort((a, b) => b.pct - a.pct).slice(0, 5);
	const sensorEls = sensors.map((s) => h("div", { class: "barline hw-sensor" }, h("span", { text: clip(s.name, 40) }), h("span", { class: "mono", text: `${s.c} / ${s.critical} C` }), bar(s.pct, alertPct)));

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
		h("div", { class: "section-label", text: "iLO integrated management log · newest 5" }),
		iml.length ? h("ul", { class: "hw-iml" }, iml.map((e) => h("li", { text: `${fmtDate(e.created)} · ${clip(e.severity, 12)} · ${clip(e.message)}` }))) : h("div", { class: "hint", text: "no entries" }));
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

export async function renderBackups() {
	const b = await view("backups");
	$("#tab-backups").replaceChildren(
		h("div", { class: "section-label", text: "jobs" }),
		h("dl", {}, b.jobs.map((j) => h("div", { class: "meta-row" }, h("dt", { text: j.kind }), h("dd", { text: `${j.name}${j.mode ? ` · ${j.mode}` : ""}` })))),
		h("div", { class: "section-label", text: "recent runs" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "job" }), h("th", { text: "started" }), h("th", { class: "n", text: "min" }))),
			h("tbody", {}, b.recent_runs.map((r) => h("tr", {}, h("td", {}, h("span", { class: `status ${r.status === "success" ? "ok" : "fail"}`, text: r.status })), h("td", { text: r.job }), h("td", { class: "mono", text: fmtDate(r.started) }), h("td", { class: "n", text: r.minutes ?? "—" }))))));
}

export async function renderLog() {
	const l = await view("log", "?entries=15");
	$("#tab-log").replaceChildren(h("div", { class: "section-label", text: `operations log · ${l.file}` }),
		...l.entries.slice().reverse().map((e) => h("div", { class: "log-entry" }, h("span", { class: "label", text: e.day ? e.day.replace(/-/g, ".") : "" }), h("div", { html: md(e.text) }))));
}

// Standing duties (phase 4b): each duty's latest status, then the feed of alerts and recoveries, newest first.
export async function renderWatch() {
	const w = await api("/api/watch?items=60");
	const names = Object.keys(w.status).sort();
	$("#tab-watch").replaceChildren(
		h("div", { class: "section-label", text: "standing duties" }),
		names.length ? h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "duty" }), h("th", { text: "state" }), h("th", { text: "last" }), h("th", { text: "next" }))),
			h("tbody", {}, names.map((n) => { const s = w.status[n]; return h("tr", { title: s.summary }, h("td", { text: n }),
				// W0.6: a duty with nothing to judge yet (pending) is neither ok nor a problem.
				h("td", {}, h("span", { class: `status ${s.pending ? "info" : s.ok ? "ok" : "fail"}`, text: s.pending ? "pending" : s.ok ? "ok" : "attention" }), " ", h("span", { class: "hint", text: s.summary })),
				h("td", { class: "mono", text: fmtDate(s.last).slice(11) }), h("td", { class: "mono", text: fmtDate(s.next) })); }))) : h("div", { class: "hint", text: "no duty has run yet" }),
		h("div", { class: "section-label", text: `reports · ${w.items.length}` }),
		w.items.length ? h("div", { class: "stack" }, w.items.map((i) => h("div", { class: "log-entry" },
			// W0.6: a triage report keeps its lines (class feed-lines: pre-wrap); still set as text, never as HTML.
			h("span", { class: "label", text: `${fmtDate(i.at)} · ${i.duty}` }), h("div", {}, h("span", { class: `tag ${i.level === "alert" ? "bad" : "muted"}`, text: i.level }), " ", h("span", { ...(i.duty === "triage" ? { class: "feed-lines" } : {}), text: i.text }))))) :
			h("div", { class: "hint", text: "Nothing to report yet. Alerts and recoveries appear here and as macOS notifications." }));
	const bad = names.filter((n) => !w.status[n].ok).length;
	const tag = $("#watch-tag");
	if (bad) { const t = tag ?? h("button", { id: "watch-tag", class: "tag bad", onclick: () => hooks.showTab("watch") }); t.textContent = `watch · ${bad}`; if (!tag) $("#status-tags").prepend(t); }
	else tag?.remove();
}
