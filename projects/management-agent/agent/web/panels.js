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
	const [host, srs, health, patch] = await Promise.all([view("host"), view("srs"), panelCache.health ? Promise.resolve(panelCache.health) : view("health"), view("patch-status")]);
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
		h("div", { class: "section-label", text: "health checks" }),
		h("table", { class: "table" }, h("thead", {}, h("tr", {}, h("th", { text: "result" }), h("th", { text: "check" }), h("th", { text: "detail" }))),
			h("tbody", {}, checks.map((c) => h("tr", {}, h("td", {}, h("span", { class: `status ${c.result === "PASS" ? "ok" : c.result === "FAIL" ? "fail" : "info"}`, text: c.result })), h("td", { text: c.check }), h("td", { class: "mono", text: c.detail.trim() }))))),
		h("div", { class: "section-label", text: "patching" }),
		h("dl", {}, [["schedule", patch.schedule], ["launch agent", patch.launch_agent_loaded ? "loaded" : "NOT loaded"], ["in progress", patch.patch_run_in_progress ? "yes" : "no"], ["latest log", patch.latest_log ?? "—"]]
			.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		h("pre", { class: "code", text: patch.latest_log_summary.join("\n") || "no runs yet" }));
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
				h("td", {}, h("span", { class: `status ${s.ok ? "ok" : "fail"}`, text: s.ok ? "ok" : "attention" }), " ", h("span", { class: "hint", text: s.summary })),
				h("td", { class: "mono", text: fmtDate(s.last).slice(11) }), h("td", { class: "mono", text: fmtDate(s.next) })); }))) : h("div", { class: "hint", text: "no duty has run yet" }),
		h("div", { class: "section-label", text: `reports · ${w.items.length}` }),
		w.items.length ? h("div", { class: "stack" }, w.items.map((i) => h("div", { class: "log-entry" },
			h("span", { class: "label", text: `${fmtDate(i.at)} · ${i.duty}` }), h("div", {}, h("span", { class: `tag ${i.level === "alert" ? "bad" : "muted"}`, text: i.level }), " ", h("span", { text: i.text }))))) :
			h("div", { class: "hint", text: "Nothing to report yet. Alerts and recoveries appear here and as macOS notifications." }));
	const bad = names.filter((n) => !w.status[n].ok).length;
	const tag = $("#watch-tag");
	if (bad) { const t = tag ?? h("button", { id: "watch-tag", class: "tag bad", onclick: () => hooks.showTab("watch") }); t.textContent = `watch · ${bad}`; if (!tag) $("#status-tags").prepend(t); }
	else tag?.remove();
}
