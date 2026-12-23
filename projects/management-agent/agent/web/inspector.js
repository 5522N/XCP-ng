// inspector.js: the VM INSPECTOR (phase 9), since Atlas phase 1 Task 2 the Inspector pane of the right-hand dock (#insp-dock).
//
// It shows the workspace SELECTION (core.js selection): a row click or a 3D pick selects and the Inspector follows, in the
// background while the dock shows the Agent; an explicit open (Enter on a row, the 3D card's button, a network chip:
// hooks.openInspector) also switches the dock to it. With no selection it says "Select a guest". The dock's toggle names the
// guest ("Inspector · db-01", dock.js setDockLabel). Prev/next ([ ]) walk the fleet table's current order (filters and sort
// applied) by changing the selection; Esc clears the selection and gives focus back to the table row. Keys 1-8, [ and ] act
// on the selection whether or not the pane is on show (the selection is the one subject of the workspace).
//
// Tabs: overview · patch · processes · performance · snapshots · activity · safety · history.
//   overview, patch, processes  from the fleet model (inventory entry; the last good collection when the latest failed)
//   performance                 /api/view/vm-stats?name=  polled every 10 s, ONLY while this tab is on show
//   snapshots                   /api/view/vm?name=
//   activity                    /api/view/vm-activity?name=  plans, Watch-feed items and LOG.md entries as one timeline
//   history                     /api/view/outages?vm=  the VM's recorded outages, newest first (roadmap 2.5): class, cause kind and
//                               reference, and the owner's re-class when there is one. Last tab (key 8), so keys 1-7 keep their meaning.
//   safety                      the phase 8c emergency STOP / RELEASE panel; its logic is unchanged
// The 60 s console refresh calls refreshInspector(): the model-based tabs repaint in place (scroll kept); the safety tab
// is never repainted while its reason field holds text, so a refresh cannot wipe what the owner is typing.

import { $, $$, h, api, view, nameQ, fmtDate, fmtMonth, fmtDur, ago, gib, plural, bar, md, loadPref, savePref, oneOf, hooks, selection, READ_TIMEOUT_MS } from "./core.js";
// Task 16 carry (ST-5, ruling FR-C1): the sections' GET reads carry the opt-in read time limit; the "inspector-stats" job awaits
// the performance read every 10 s, so a hung read ends and the job is free for its next tick. (The STOP / RELEASE POSTs have none.)
const R = { timeoutMs: READ_TIMEOUT_MS };
import { fleet, guestId, resolveName, nicId, inventoryUnread, policyGuess } from "./model.js";
import { unreadParts } from "./scene3d-look.js";
import { every } from "./poll.js";
import { setDockLabel, clearNotice } from "./dock.js";
import { visibleOrder, setOpen, refreshInventory, focusCursorRow, availOf, classTone, tookRowFocus } from "./fleet.js";

const TABS = { overview: "overview", patch: "patch", processes: "processes", performance: "performance", snapshots: "snapshots", activity: "activity", safety: "safety", history: "history" };
const insp = { name: null, uuid: null, tab: loadPref("vmh-insp-tab", "overview", (v) => oneOf(TABS, v)), seq: 0 };

export const inspectorOpen = () => insp.name;
/** The fleet row of the guest on show: by uuid (a rename keeps it); by name only when no uuid is known, and then only while exactly
 *  one guest carries that name (model.js resolveName, Task 16). Null when the guest is gone (or its name became shared). */
const shownRow = () => (insp.uuid ? fleet.byUuid.get(insp.uuid) ?? null : resolveName(insp.name).row);
/** Task 16: the broker reads the snapshots, activity and performance sections and the inventory refresh BY NAME (?name=) and answers
 *  409 for a name two guests share. For such a guest those sections ask nothing and say why (the words, e.g. "2 guests named
 *  web-01"), rather than show what may be the other guest's figures; null when the name is the guest's alone. */
const sharedName = (r) => { const n = resolveName(r.name); return n.count > 1 ? n.why : null; };
const sharedHint = (why) => h("div", { class: "hint insp-shared", text: `${why}: the broker reads this section by name, so it cannot tell them apart and nothing is asked. Rename one in Xen Orchestra to see it here.` });
/** The guest on show was renamed in Xen Orchestra (same uuid, new name): carry the new name everywhere (inspector state, the
 *  selection, the dock's label, the table's open row) instead of treating it as gone. Returns the row, or null when gone. */
function followRename() {
	const r = shownRow();
	if (r && r.name !== insp.name) {
		insp.name = r.name;
		selection.set({ uuid: r.uuid, name: r.name }, "rename"); // follow() sees the same uuid and only relabels
		setOpen(guestId(r), "rename"); setDockLabel(r.name);
		$("#inspector")?.setAttribute("aria-label", `VM inspector: ${r.name}`);
		rebuildHeader(r);
	}
	return r;
}

// ---- small builders ----------------------------------------------------------------------------------------------
const meta = (rows) => h("dl", { class: "insp-dl" }, rows.filter(Boolean).map(([k, v, cls]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { class: cls, text: v === null || v === undefined || v === "" ? "—" : String(v) }))));
const section = (text) => h("div", { class: "section-label", text });
const hint = (text) => h("div", { class: "hint", text });
const table = (cols, rows, cls = "") => h("table", { class: `table compact-table ${cls}` }, h("thead", {}, h("tr", {}, cols.map((c) => h("th", { class: c.n ? "n" : null, text: c.label })))),
	h("tbody", {}, rows.map((r) => h("tr", {}, cols.map((c) => { const v = c.get(r); return v instanceof Node ? h("td", { class: c.n ? "n" : null }, v) : h("td", { class: c.n ? "n num" : c.mono ? "mono" : null, title: c.title ? String(v ?? "") : null, text: v ?? "—" }); })))));
const statusDot = (ok, text) => h("span", { class: `status ${ok === true ? "ok" : ok === false ? "fail" : "info"}`, text });

/** Why a VM has no inventory figures (no entry, skipped, or unreachable with nothing collected before). */
function noFigures(r) {
	const inv = r.inv;
	const text = !inv && r.unread ? `${inventoryUnread()?.why ?? "The inventory was not read"}: nothing is known of its updates, units or faults. The figures come back with the next good read.` // (R14-5)
		: !inv ? "No inventory for this VM yet: the broker collects every 6 h (sandboxes are left out)."
		: inv.status === "skipped" ? `Not collected: ${inv.skipped_why ?? "skipped"}.${r.sandbox && !/sandbox/i.test(inv.skipped_why ?? "") ? " Sandboxes trust only the sandbox key, so the inventory leaves them out." : ""}`
		: `The last collection ${inv.status === "failed" ? "failed" : "could not reach the VM"}${inv.detail ? ` (${inv.detail})` : ""}, and there is no earlier good collection.`;
	return h("div", { class: "callout note" }, h("span", { class: "label", text: inv?.status ?? r.unread ?? "no inventory" }), h("div", { text }));
}

/** Plain-language list of what is wrong with a row (the overview's "attention" callout). */
function issueLines(r) {
	const out = [];
	const inv = r.inv;
	if (!inv && r.unread) return [`${inventoryUnread()?.why ?? "The inventory was not read"}: its faults are unknown until the next good read.`]; // (R14-5)
	if (!inv) return ["No inventory for this VM yet (collected every 6 h; sandboxes are not collected)."];
	if (inv.status === "skipped" && !r.eff) return [`No inventory figures: ${inv.skipped_why ?? "skipped"}.`];
	if (inv.status === "skipped") out.push(`Not collected now (${inv.skipped_why ?? "skipped"}): the figures are from the last good collection, ${ago(r.eff?.collected_at)}.`);
	if (r.issues.includes("unreachable")) out.push(`The last inventory ${inv.status === "failed" ? "failed" : "could not reach the VM"}${inv.detail ? `: ${inv.detail}` : ""}${r.fromLastOk ? ". The figures below are from the last good collection." : "."}`);
	if (r.security > 0) out.push(`${plural(r.security, "security update")} waiting (${plural(r.pending ?? 0, "update")} in all).`);
	if (r.rebootNeeded) out.push("A reboot is pending to finish an update.");
	if (r.kernelBehind) out.push(`Running kernel ${r.eff.os.kernel_running ?? "?"}, but ${r.eff.os.kernel_installed ?? "?"} is installed.`);
	for (const u of r.watchedDown) out.push(`Watched unit ${u.unit} is ${u.active} (${u.sub}).`);
	if (r.watchedUnread.length) out.push(`Watched units not read: ${r.watchedUnread.map((u) => u.unit).join(", ")}.`);
	const un = unreadParts(r).filter((p) => p !== "watched units").join(", "); // (fw2 M4; the watched units are named above)
	if (un) out.push(`${un[0].toUpperCase()}${un.slice(1)} not read.`);
	if (r.failedUnits.length) out.push(`Failed units: ${r.failedUnits.join(", ")}.`);
	if (r.monthly?.result === "failed") out.push(`This month's patch run failed${r.monthly.detail ? `: ${r.monthly.detail}` : "."}`);
	if (r.issues.includes("stale")) out.push(`The inventory is stale: collected ${ago(r.eff?.collected_at)}.`);
	return out;
}

// ---- tabs --------------------------------------------------------------------------------------------------------
function tabOverview(r) {
	const e = r.eff, v = r.vm;
	const lines = issueLines(r);
	const mem = e?.memory;
	const memPct = mem && mem.total_mib ? ((mem.total_mib - mem.available_mib) / mem.total_mib) * 100 : null;
	const fullest = (e?.disks ?? []).slice().sort((a, b) => b.used_pct - a.used_pct)[0];
	return [
		lines.length ? h("div", { class: `callout ${r.issues.includes("attention") ? "error" : "note"}` }, h("span", { class: "label", text: r.issues.includes("attention") ? "needs attention" : "note" }), h("ul", { class: "issues" }, lines.map((t) => h("li", { text: t })))) : null,
		meta([
			["power", r.power], ["address", r.ip], ["networks", r.networks.map((n) => `${n.network} (${nicId(n.device)})`).join(", ")], // (final fix wave item 7: the one NIC word; "nic ?" when missing)
			["os", e?.os?.pretty ?? r.os], ["kernel", v.kernel ?? e?.os?.kernel_running], e?.os?.build ? ["build", e.os.build] : null,
			["guest agent", v.guest_agent === undefined ? null : v.guest_agent ? "reporting" : "not reporting"],
			["vcpus · memory", `${r.vcpus ?? "?"} · ${gib(r.memGib)}`], ["up", r.running ? `${fmtDur(r.upS)}${v.up_since ? ` (since ${fmtDate(v.up_since)})` : ""}` : "not running"],
			["load", e?.load ? e.load.map((x) => x.toFixed(2)).join("  ") : null],
			["patch policy", policyGuess(r) ? r.unread : r.policy], ["owner", r.owner], ["tags", r.tags.join(", ")], ["uuid", r.uuid, "mono"],
			["inventory", r.inv ? `${r.inv.status}${r.inv.skipped_why ? ` (${r.inv.skipped_why})` : ""} · collected ${ago(e?.collected_at)}` : r.unread ?? "not collected"],
		]),
		memPct !== null ? h("div", { class: "barline" }, h("span", { class: "label muted", text: "memory in use" }), h("span", { class: "num", text: `${Math.round(memPct)} % of ${(mem.total_mib / 1024).toFixed(1)} GiB` }), bar(memPct)) : null,
		fullest ? h("div", { class: "barline" }, h("span", { class: "label muted", text: `fullest disk ${fullest.mount}` }), h("span", { class: "num", text: `${fullest.used_pct} % of ${fullest.size_gib} GiB` }), bar(fullest.used_pct)) : null,
		hint("To change this VM, ask the agent (start, shut down, reboot, snapshot, patch). Each change waits for your Touch ID approval in the broker window (linked from its card in the reviews tray: the header's reviews button)."),
	];
}

const MONTHLY_TEXT = { ok: "patched", failed: "FAILED", retried_ok: "failed, then patched on retry", news_wait: "held: waiting on Arch news", not_targeted: "not in the patch targets" };
function tabPatch(r) {
	const e = r.eff;
	if (!e) return [noFigures(r)];
	const p = e.patch ?? {}, w = e.windows;
	const stat = (label, value, cls, sub) => h("div", { class: `stat mini-stat${cls ? ` ${cls}` : ""}` }, h("div", { class: "label muted", text: label }), h("div", { class: "value num", text: value }), sub ? h("div", { class: "delta", text: sub }) : null);
	const list = (p.pending_list ?? []).slice().sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
	const sourceAge = typeof p.source_age_h === "number" ? `${p.source_age_h} h old (${r.kind === "windows" ? "last Windows Update result file" : p.manager === "apt" ? "package lists: apt update is never run" : "package metadata"})` : null;
	return [
		r.issues.includes("stale") ? h("div", { class: "callout note" }, h("span", { class: "label", text: "stale" }), h("div", { text: `These figures were collected ${ago(e.collected_at)}${r.fromLastOk ? ", the last good collection; the latest attempt did not succeed" : ""}. Use "refresh inventory" above for a fresh look.` })) : null,
		h("div", { class: "stat-row" },
			stat("pending", p.pending === null || p.pending === undefined ? "?" : String(p.pending)),
			stat("security", p.security === null || p.security === undefined ? "?" : String(p.security), p.security > 0 ? "bad" : ""),
			stat("reboot", p.reboot_needed === null || p.reboot_needed === undefined ? "?" : p.reboot_needed ? "needed" : "no", p.reboot_needed ? "warn" : ""),
			r.kind === "windows" ? stat("build", e.os?.build ?? "?") // Windows has no separate kernel figure: show its build instead
				: stat("kernel", e.os?.kernel_current === null || e.os?.kernel_current === undefined ? "?" : e.os.kernel_current ? "current" : "behind", e.os?.kernel_current === false ? "warn" : "")),
		meta([
			["manager", p.manager], r.kind === "windows" ? null : ["kernel running", e.os?.kernel_running, "mono"], r.kind === "windows" ? null : ["kernel installed", e.os?.kernel_installed, "mono"],
			["last update", p.last_update ? `${fmtDate(p.last_update)} (${ago(p.last_update)})` : null],
			["monthly run", p.monthly?.month ? `${fmtMonth(p.monthly.month)} · ${MONTHLY_TEXT[p.monthly.result] ?? p.monthly.result ?? "no result"}${p.monthly.detail ? ` · ${p.monthly.detail}` : ""}` : "no run this month yet", p.monthly?.result === "failed" ? "bad-text" : null],
			["policy", { auto: "patched by the monthly run", "no-auto-patch": "no-auto-patch tag: left out of the monthly run", manual: "manual (patched by hand)", sandbox: "sandbox (not patched)" }[r.policy] ?? r.policy],
			["source age", sourceAge], ["collected", `${fmtDate(e.collected_at)} (${ago(e.collected_at)})`],
		]),
		w ? section("windows") : null,
		w ? meta([["build", e.os?.build], ["reboot pending", w.reboot_pending === null ? "?" : w.reboot_pending ? "yes" : "no", w.reboot_pending ? "bad-text" : null], ["defender signatures", w.defender_sig_age_days === null ? null : `${w.defender_sig_age_days} d old`, w.defender_sig_age_days > 3 ? "bad-text" : null], ["last hotfix", fmtDate(w.last_hotfix)]]) : null,
		section(`pending updates · ${list.length}${p.pending > list.length ? ` of ${p.pending} shown` : ""}`),
		list.length ? table([{ label: "package", get: (x) => x.name, mono: true }, { label: "version", get: (x) => x.version, mono: true, title: true }, { label: "", get: (x) => (x.security ? h("span", { class: "mk bad", text: "security" }) : "") }], list, "pending-table")
			: hint(p.pending === 0 ? "Nothing pending." : p.pending === null || p.pending === undefined ? "Could not tell (for Arch: checkupdates is not installed)." : "The guest gave a count but no list."),
	];
}

function tabProcesses(r) {
	const e = r.eff;
	if (!e) return [noFigures(r)];
	const procCols = [{ label: "pid", get: (p) => p.pid, n: true }, { label: "user", get: (p) => p.user, mono: true }, { label: "cpu %", get: (p) => p.cpu, n: true }, { label: "mem %", get: (p) => p.mem, n: true }, { label: "time", get: (p) => p.etime, mono: true }, { label: "command", get: (p) => p.command, mono: true, title: true }];
	const w = e.units?.watched ?? [];
	const mem = e.memory;
	return [
		section(`watched units · ${w.length}`),
		w.length ? table([
			{ label: "unit", get: (u) => u.unit, mono: true },
			{ label: "state", get: (u) => (u.active === "unknown" ? statusDot(null, "not read") : statusDot(u.active === "active", `${u.active} · ${u.sub}`)) },
			{ label: "enabled", get: (u) => u.enabled, mono: true },
			{ label: "since", get: (u) => (u.since ? fmtDate(u.since).slice(5) : "—"), mono: true },
			{ label: "", get: (u) => h("span", { class: `mk chip${u.restartable ? "" : " dim"}`, title: u.restartable ? "Listed under services: the autopilot may restart it" : "Listed under watch_units: watched only, never restarted", text: u.restartable ? "may restart" : "watch only" }) },
		], w) : h("div", { class: "callout note" }, h("span", { class: "label", text: "none watched" }), h("div", { text: "No units are watched on this VM. The owner lists them in remediation.json: services[<vm>] (watched, and the autopilot may restart them) or watch_units[<vm>] (watched only)." })),
		section(`failed units · ${unreadParts(r).includes("failed units") ? "?" : e.units?.failed?.length ?? 0}`),
		e.units?.failed?.length ? h("ul", { class: "plain-list bad-text" }, e.units.failed.map((u) => h("li", { class: "mono", text: u }))) : hint(unreadParts(r).includes("failed units") ? "not read" : "none"),
		e.windows?.stopped_auto_services?.length ? section(`stopped automatic services · ${e.windows.stopped_auto_services.length}`) : null,
		e.windows?.stopped_auto_services?.length ? h("ul", { class: "plain-list" }, e.windows.stopped_auto_services.map((u) => h("li", { class: "mono", text: u }))) : null,
		section("top by cpu"), e.processes?.top_cpu?.length ? table(procCols, e.processes.top_cpu) : hint("none reported"),
		section("top by memory"), e.processes?.top_mem?.length ? table(procCols, e.processes.top_mem) : hint("none reported"),
		section(`listening ports · ${e.ports?.length ?? 0}`),
		e.ports?.length ? table([{ label: "proto", get: (p) => p.proto, mono: true }, { label: "local", get: (p) => p.local, mono: true }, { label: "process", get: (p) => p.process, mono: true }], e.ports) : hint("none reported"),
		section("disks"),
		(e.disks ?? []).length ? h("div", { class: "stack disks" }, e.disks.map((d) => h("div", { class: "barline" }, h("span", { class: "mono", text: d.mount }), h("span", { class: "num", text: `${d.used_pct} % of ${d.size_gib} GiB` }), bar(d.used_pct)))) : hint("none reported"),
		mem ? section("memory") : null,
		mem ? h("div", { class: "barline" }, h("span", { class: "mono", text: "in use" }), h("span", { class: "num", text: `${((mem.total_mib - mem.available_mib) / 1024).toFixed(1)} of ${(mem.total_mib / 1024).toFixed(1)} GiB` }), bar(((mem.total_mib - mem.available_mib) / mem.total_mib) * 100)) : null,
	];
}

/** Performance: one row per metric, last-minute average as a solid bar and the 10-minute peak as a tick, on a scale
 *  that makes sense per metric (CPU: 100 % per vCPU; memory: the VM's size; rates: the larger of peak and a floor). */
async function tabPerformance(r) {
	if (!r.running) return [hint("Not running: no performance figures.")];
	const why = sharedName(r); if (why) return [sharedHint(why)];
	const s = await view("vm-stats", nameQ(r.name), R);
	if (s.note) return [hint(s.note)];
	const vmMiB = (r.memGib ?? 0) * 1024;
	const rows = [
		["cpu (all vcpus)", s.cpu_pct_all_vcpus, "%", Math.max(100, (r.vcpus ?? 1) * 100)],
		["memory free", s.memory_free_mib, "MiB", Math.max(vmMiB, s.memory_free_mib?.window_peak ?? 0, 1)],
		["disk read", s.disk_read_mib_s, "MiB/s", null], ["disk write", s.disk_write_mib_s, "MiB/s", null], ["iops", s.iops_total, "", null],
		["net in", s.net_rx_mib_s, "MiB/s", null], ["net out", s.net_tx_mib_s, "MiB/s", null],
	].filter(([, m]) => m);
	const perf = h("div", { class: "perf" }, rows.map(([label, m, unit, scale]) => {
		const max = scale ?? Math.max(m.window_peak, m.last_min_avg, unit === "" ? 50 : 1);
		const track = h("div", { class: "perf-track", role: "img", "aria-label": `${label}: average ${m.last_min_avg} ${unit}, peak ${m.window_peak} ${unit}` }, h("i", { class: "avg" }), h("b", { class: "peak" }));
		track.querySelector(".avg").style.width = `${Math.min(100, (m.last_min_avg / max) * 100)}%`;
		track.querySelector(".peak").style.left = `${Math.min(100, (m.window_peak / max) * 100)}%`;
		return h("div", { class: "perf-row" }, h("span", { class: "label muted", text: label }), h("span", { class: "num", text: `${m.last_min_avg} ${unit}` }), h("span", { class: "num muted", text: `peak ${m.window_peak}` }), track);
	}));
	return [h("div", { class: "hint", text: `Last minute's average (bar) and the ${s.window_min ?? 10}-minute peak (tick), from Xen Orchestra at ${s.interval_s ?? 5} s steps.` }), perf,
		h("div", { class: "updated", text: `updated ${new Date().toLocaleTimeString("en-GB")} · refreshes every 10 s while this tab is open` })];
}

async function tabSnapshots(r) {
	const why = sharedName(r); if (why) return [sharedHint(why)];
	const v = await view("vm", nameQ(r.name), R);
	const snaps = (v.snapshots ?? []).slice().sort((a, b) => String(b.taken).localeCompare(String(a.taken)));
	return [section(`snapshots · ${snaps.length}`),
		snaps.length ? table([{ label: "name", get: (s) => s.name, mono: true, title: true }, { label: "taken", get: (s) => fmtDate(s.taken), mono: true }, { label: "age", get: (s) => ago(s.taken), mono: true }], snaps) : hint("none"),
		hint("The agent's own snapshots are deleted after 14 days by the autopilot. Ask the agent to take one (it waits for your Touch ID).")];
}

const VERB = { vm_contain: "emergency stop", vm_release: "release", vm_start: "start", vm_clean_shutdown: "shut down", vm_clean_reboot: "reboot", snapshot_create: "snapshot", snapshot_delete: "delete snapshot", patch_vm: "patch", vm_build: "build", vm_build_iso: "build from ISO", sandbox_create: "create sandbox", sandbox_reset: "reset sandbox", sandbox_destroy: "destroy sandbox", sandbox_exec: "command in sandbox (owner-approved)", vm_setup: "set up", vm_exec: "command", vm_delegate: "delegated window" };
// Phase 10 stage 4: the activity log. `actions` are the broker's records (one per finished change, by VM uuid), `windows`
// the delegated windows that covered the VM; plans that finished are shown through their action record, not twice.
// Who approved, from FIELDS (never the text of `by`): a window id, else the via of the decision.
const WHO = { all: "everyone", owner: "owner (touch id)", window: "delegated window", policy: "policy / autopilot" };
let actFilter = "all";
const whoOf = (a) => (a.approval?.window ? "window" : a.approval?.via === "passkey" ? "owner" : "policy");
const whoText = (a) => (a.approval?.window ? `window ${a.approval.window}` : a.approval?.via === "passkey" ? "owner (touch id)" : a.approval?.via === "autopilot" ? "autopilot" : "policy");
function actionBody(a) {
	// Every field is set as TEXT: commands, results and output come from the agent and from inside the guest.
	const facts = [a.asked_by ? `asked by ${a.asked_by}` : "", a.route ? `route ${a.route}` : "",
		a.snapshot ? `snapshot ${a.snapshot === "window" ? "of the window" : a.snapshot}${a.snapshot_deleted === true ? " (deleted after success)" : a.snapshot_deleted === false ? " (kept)" : ""}` : "",
		...(a.payload_sha256 ?? []).map((x) => `payload sha256 ${x}`)].filter(Boolean);
	return h("div", { class: "act" },
		h("pre", { class: "code act-what", text: a.what ?? "" }),
		facts.length ? h("div", { class: "hint mono", text: facts.join(" · ") }) : null,
		a.result ? h("div", { class: "hint", text: a.result }) : null,
		a.output ? h("details", { class: "act-out" }, h("summary", { text: `output (last lines, scrubbed) · ${a.output.length} chars` }), h("pre", { class: "code", text: a.output })) : null);
}
async function tabActivity(r) {
	const why = sharedName(r); if (why) return [sharedHint(why)];
	const a = await view("vm-activity", nameQ(r.name), R);
	const acted = new Set((a.actions ?? []).map((x) => x.plan));
	// One timeline: actions (finished changes), windows, plans not yet finished (created), Watch-feed items (at), LOG.md entries.
	const items = [
		...(a.actions ?? []).map((x) => ({ at: x.at, kind: "action", who: whoOf(x), head: `${VERB[x.verb] ?? x.verb} · ${whoText(x)}${x.exit === null || x.exit === undefined ? "" : ` · exit ${x.exit}`}`,
			tag: [x.status, x.status === "done" ? "" : "bad"], body: actionBody(x) })),
		...(a.windows ?? []).map((w) => ({ at: w.start, kind: "window", who: "window", head: `window ${w.id} · conversation ${w.conversation}`,
			tag: [w.ended ? "ended" : "open", w.ended ? "muted" : ""], body: h("div", { text: `${fmtDate(w.start)} to ${fmtDate(w.ended?.at ?? w.end)}${w.ended ? ` (${w.ended.reason})` : ""}${w.snapshot ? ` · snapshot ${w.snapshot}` : ""}${w.note ? ` · ${w.note}` : ""}` }) })),
		...(a.plans ?? []).filter((p) => !acted.has(p.id)).map((p) => ({ at: p.created, kind: "plan", who: null, head: `plan · ${VERB[p.verb] ?? p.verb}`, tag: [p.status, p.status === "done" ? "" : p.status === "failed" || p.status === "interrupted" ? "bad" : "muted"], body: h("div", { text: `${p.summary}${p.finished ? ` (finished ${fmtDate(p.finished)})` : ""}` }) })),
		...(a.watch ?? []).map((w) => ({ at: w.at, kind: "watch", who: null, head: `watch · ${w.duty}`, tag: [w.level, w.level === "alert" ? "bad" : "muted"], body: h("div", { text: w.text }) })),
		...(a.log ?? []).map((l) => { const t = String(l.text).match(/^\*\*(\d\d:\d\d)/); return { at: `${l.day}T${t ? t[1] : "00:00"}`, kind: "log", who: null, head: "log", tag: null, body: h("div", { class: "md", html: md(l.text) }) }; }),
	].sort((x, y) => String(y.at).localeCompare(String(x.at)));
	if (!items.length) return [hint("No actions, plans, Watch-feed items or log entries name this VM yet.")];
	const list = h("ol", { class: "timeline" });
	const paint = () => {
		// The filter keeps only actions and windows approved that way; "everyone" shows the whole timeline.
		const shown = actFilter === "all" ? items : items.filter((i) => i.who === actFilter);
		list.replaceChildren(...(shown.length ? shown.map((i) => h("li", { class: `tl-item tl-${i.kind}` },
			h("div", { class: "tl-head" }, h("span", { class: "label", text: `${fmtDate(i.at)} · ${i.head}` }), i.tag ? h("span", { class: `tag ${i.tag[1]}`, text: i.tag[0] }) : null), i.body))
			: [h("li", { class: "hint", text: "nothing approved this way" })]));
	};
	const sel = h("select", { class: "input sel", "aria-label": "approved by", onchange: (ev) => { actFilter = ev.target.value; paint(); } },
		Object.entries(WHO).map(([k, text]) => h("option", { value: k, text })));
	sel.value = actFilter; paint();
	return [h("div", { class: "act-bar" }, h("span", { class: "section-label", text: `approved by` }), sel,
		h("span", { class: "hint", text: `${(a.actions ?? []).length} recorded action(s) · the guest's own journal holds the same payload sha256 (tag vmh-agent)` })), list];
}

// ---- emergency STOP / RELEASE (phase 8c; moved here from the old VM dialog, logic unchanged) ------------------------
// STOP pauses the VM (frozen, memory kept). A sandbox stops at once; any other VM waits for Touch ID in the broker window
// (its card in the approvals list links there). RELEASE always waits for Touch ID. The xo VM can be stopped only with Touch
// ID (the console itself depends on it).
function stopPanel(v) {
	const contained = v.tags.includes("contained");
	const reason = h("input", { type: "text", class: "input", placeholder: contained ? "why it is safe again" : "what is it doing? (required)", "aria-label": "reason" });
	const out = h("div", { class: "outcome" });
	const act = async (what) => {
		if (what === "contain" && reason.value.trim().length < 5) { out.className = "outcome error"; out.textContent = "Say what the VM is doing (5 characters or more)."; return; }
		out.className = "outcome"; out.textContent = "…";
		try {
			const r = await api(`/api/vms/${encodeURIComponent(v.name)}/${what}`, { method: "POST", body: JSON.stringify({ reason: reason.value.trim() }) });
			out.textContent = r.plan.status === "pending" ? "Waiting for your Touch ID: approve it in the broker window (its card in the reviews tray, the header's reviews button, links there)." : `${what === "contain" ? "Stopping" : "Releasing"}: plan ${r.plan.id} ${r.plan.status}.`;
			setTimeout(hooks.renderApprovals, 800);
		} catch (e) { out.className = "outcome error"; out.textContent = `Not done: ${e.message}`; }
	};
	return h("div", { class: "stop-panel" },
		h("div", { class: "section-label", text: contained ? "contained (emergency stop)" : "emergency stop" }),
		reason,
		contained ? h("button", { class: "btn", text: "release (touch id)", onclick: () => act("release") })
			: v.power_state === "Running" ? h("button", { class: "btn danger", text: "stop now (pause)", onclick: () => act("contain") }) : h("div", { class: "hint", text: "not running" }),
		out);
}
function tabSafety(r) {
	return [hint("Emergency stop pauses the VM at once (frozen, memory kept). A sandbox stops immediately; any other VM waits for your Touch ID. Releasing always waits for Touch ID."), stopPanel(r.vm)];
}

// ---- history (VM history and availability, roadmap 2.5) ---------------------------------------------------------------
// GET /api/view/outages?vm=<uuid> answers { outages: [...] } newest first (the broker's default range is 30 days, at most 500).
// Every field of a record (cause kind, ref, text, the owner's reason) is set as TEXT: refs and texts are built from plan ids,
// guest-adjacent names and the owner's own words, so nothing here goes through innerHTML.
const OUT_CLIP = 200;
const clipText = (v, n = OUT_CLIP) => { const t = String(v ?? ""); return t.length > n ? `${t.slice(0, n)}…` : t; };
const msIso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
/** The class an outage counts under: the owner's re-class when there is one, else the automatic one. */
const outageClass = (o) => o.mark?.cls ?? o.cause?.cls ?? "unexplained";
async function tabHistory(r) {
	const res = await view("outages", `?vm=${encodeURIComponent(r.uuid)}`, R);
	if (res?.error) return [hint(`History is not available: ${clipText(res.error, 120)}`)];
	const outs = Array.isArray(res?.outages) ? res.outages.slice().sort((a, b) => (b.start ?? 0) - (a.start ?? 0)) : [];
	const fig = availOf(r.uuid)?.figures;
	const head = fig && typeof fig.upPct === "number" ? `up ${fig.upPct.toFixed(2)} % over the last 7 days · ` : "";
	if (!outs.length) return [section("history"), hint(`${head}no outage recorded for this VM in the last 30 days.`)];
	const when = (ms, exact) => (ms === null || ms === undefined ? "open" : `${exact === false ? "~" : ""}${fmtDate(msIso(ms))}`);
	return [section(`history · ${outs.length} outage${outs.length === 1 ? "" : "s"} in the last 30 days`),
		hint(`${head}newest first. "~" marks a time the broker could only bound; "backfilled" rows were reconstructed from the metrics store, so they are probably, not certainly, right.`),
		h("table", { class: "table compact-table history-table" },
			h("thead", {}, h("tr", {}, ["from", "to", "min", "class", "cause", "note"].map((t) => h("th", { class: t === "min" ? "n" : null, text: t })))),
			h("tbody", {}, outs.map((o) => {
				const cls = outageClass(o), end = o.end === null || o.end === undefined ? null : o.end;
				const mins = Math.round(((end ?? Date.now()) - o.start) / 60_000);
				const cause = `${o.cause?.kind ?? "none"}${o.cause?.ref ? ` ${o.cause.ref}` : ""}`;
				return h("tr", { class: end === null ? "open" : null },
					h("td", { class: "mono", text: when(o.start, o.startExact) }),
					h("td", { class: "mono", text: end === null ? "open" : `${when(end, o.endExact)}${o.endKind === "removed" ? " (removed)" : ""}` }),
					h("td", { class: "n num", text: String(mins) }),
					h("td", {}, h("span", { class: `tag ${classTone(cls)}`.trim(), text: cls }), o.mark ? h("span", { class: "tag muted", title: "The owner changed the class of this outage", text: "re-classed" }) : null, o.source === "backfill" ? h("span", { class: "tag muted", text: "backfilled" }) : null),
					h("td", { class: "mono", title: clipText(o.cause?.text), text: clipText(cause, 80) }),
					h("td", { text: o.mark ? `re-classed by owner: ${clipText(o.mark.why)}` : clipText(o.cause?.text) }));
			})))];
}

const RENDER_TAB = { overview: tabOverview, patch: tabPatch, processes: tabProcesses, performance: tabPerformance, snapshots: tabSnapshots, activity: tabActivity, safety: tabSafety, history: tabHistory };

// ---- the pane ----------------------------------------------------------------------------------------------------
function header(r) {
	const order = visibleOrder(), i = order.indexOf(guestId(r)), why = sharedName(r);
	const out = h("span", { class: "hint", id: "insp-out", role: "status" });
	const facts = [r.ip ?? "no address", r.osShort, `${r.vcpus ?? "?"} vcpu`, gib(r.memGib), r.running ? `up ${fmtDur(r.upS)}` : r.power.toLowerCase(), policyGuess(r) ? `policy ${r.unread}` : r.policy];
	return h("div", { class: "insp-head" },
		h("div", { class: "row tight insp-nav" },
			h("button", { type: "button", class: "btn ghost icon", "aria-label": "Previous VM", title: "Previous VM in the table ([)", disabled: i <= 0 ? true : null, onclick: () => step(-1) }, "‹"),
			h("button", { type: "button", class: "btn ghost icon", "aria-label": "Next VM", title: "Next VM in the table (])", disabled: i < 0 || i >= order.length - 1 ? true : null, onclick: () => step(1) }, "›"),
			h("span", { class: "label muted", text: i >= 0 ? `${i + 1} / ${order.length}` : "not in the current filter" }),
			h("div", { class: "grow" }),
			h("button", { type: "button", class: "btn ghost", onclick: () => closeInspector(), title: "Clear the selection (Esc)" }, "clear ", h("span", { class: "kbd", text: "[esc]" }))),
		h("div", { class: "insp-title" }, h("span", { class: `pstate ${String(r.power).toLowerCase()}`, title: r.power }, h("span", { class: "sr-only", text: r.power })), h("h2", { class: "title-md", id: "insp-title", tabindex: "-1", text: r.name })),
		h("div", { class: "insp-facts mono", text: facts.join(" · ") }),
		h("div", { class: "row tight insp-actions" },
			h("button", { type: "button", class: "btn", text: "ask the agent", title: "Write a question about this VM in the chat", onclick: () => hooks.askAbout([{ uuid: r.uuid, name: r.name }]) }), // (Task 20: the chip is keyed by uuid)
			h("button", { type: "button", class: "btn ghost", text: "refresh inventory", disabled: r.sandbox || !r.running || why ? true : null,
				title: r.sandbox ? "Sandboxes are not inventoried (they trust only the sandbox key)" : !r.running ? "Not running: the inventory skips it" : why ? `${why}: the broker collects by name, so it cannot tell them apart` : "Collect this VM's inventory now (read-only)",
				onclick: (ev) => refreshInventory(r.name, ev.target, out) }),
			out));
}
function tabBar() {
	return h("div", { class: "insp-tabs", role: "tablist", "aria-label": "Inspector sections" }, Object.entries(TABS).map(([k, label]) =>
		h("button", { type: "button", role: "tab", id: `itab-${k}`, class: `nav-item${insp.tab === k ? " active" : ""}`, "aria-selected": insp.tab === k ? "true" : "false", "aria-controls": "insp-body", tabindex: insp.tab === k ? "0" : "-1", title: `${label} (${Object.keys(TABS).indexOf(k) + 1})`,
			onclick: () => showInspectorTab(k),
			onkeydown: (ev) => { const keys = Object.keys(TABS), i = keys.indexOf(k); if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") { ev.preventDefault(); const n = keys[(i + (ev.key === "ArrowRight" ? 1 : keys.length - 1)) % keys.length]; showInspectorTab(n); $(`#itab-${n}`)?.focus(); } } },
			// its key (1-8, in TABS order) as a bracketed hint, then the section's name: "[K] LABEL", like the panel tabs' [F] fleet
			h("span", { class: "kbd", "aria-hidden": "true", text: `[${Object.keys(TABS).indexOf(k) + 1}]` }), " ", label)));
}

/** Paint the current tab into the body. `keepScroll`: a refresh (keep the reader's place). */
async function paintTab(keepScroll) {
	const r = followRename();
	const body = $("#insp-body");
	if (!r) { vmGone(insp.name); return; }
	const seq = ++insp.seq, top = body.scrollTop;
	if (!keepScroll && (insp.tab === "performance" || insp.tab === "snapshots" || insp.tab === "activity" || insp.tab === "history")) body.replaceChildren(hint("loading…"));
	try {
		const kids = await RENDER_TAB[insp.tab](r);
		if (seq !== insp.seq) return; // a newer paint (another tab or VM) won
		// (R13-3) a repaint in place keeps the keyboard's place inside the body: the same focusable by its position (the body's children
		// are rebuilt, so the old element is gone); the body itself, or anything outside it, keeps the focus untouched
		const FOC = "button, a[href], input, select, textarea, summary, [tabindex]";
		const had = keepScroll && document.activeElement !== body && body.contains(document.activeElement) ? [...body.querySelectorAll(FOC)].indexOf(document.activeElement) : -1;
		body.replaceChildren(...kids.filter(Boolean));
		body.scrollTop = keepScroll ? top : 0;
		if (had >= 0) ([...body.querySelectorAll(FOC)][had] ?? body).focus({ preventScroll: true });
	} catch (e) {
		if (seq !== insp.seq) return;
		// 404: the VM was deleted (or renamed) while the drawer was open. The agent answers 404 for an unknown VM and
		// 400 for a malformed name since phase 9; neither can be fixed by retrying, so the drawer closes with a note.
		// Gone only when the uuid itself left the fleet model: a 404 for a name the guest no longer has (a rename) is shown as
		// an error until the next refresh brings the new name.
		if ((e.status === 404 || e.status === 400) && !(insp.uuid && fleet.byUuid.has(insp.uuid))) { vmGone(insp.name, e.message); return; }
		body.replaceChildren(h("div", { class: "callout error" }, h("span", { class: "label", text: "error" }), h("div", { text: `Could not load ${insp.tab}: ${e.message}` })));
	}
}
function showInspectorTab(k) {
	insp.tab = k; savePref("vmh-insp-tab", k);
	$$(".insp-tabs [role=tab]").forEach((b) => { const on = b.id === `itab-${k}`; b.classList.toggle("active", on); b.setAttribute("aria-selected", on ? "true" : "false"); b.tabIndex = on ? 0 : -1; });
	$("#insp-body").setAttribute("aria-labelledby", `itab-${k}`);
	paintTab(false);
	armStats();
}
/** Is the Inspector pane on show (the dock shows it, alone or in split, and focus mode has not hidden the dock)? */
const paneShown = () => Boolean($("#insp-dock")?.getClientRects().length);
/** Poll vm-stats every 10 s, only while the inspector is on the performance tab, its pane is on show and the page is visible
 *  (a guest selected while the dock shows the Agent costs no polling). */
// Atlas Task 4: a job of the console's one scheduler (poll.js), registered again (its 10 s restarted) whenever the guest or the
// section changes; its condition keeps it at 0 requests on any other section, with the pane hidden or the page hidden.
function armStats() {
	every("inspector-stats", 10_000, () => paintTab(true), { when: () => Boolean(insp.name) && insp.tab === "performance" && paneShown(), defer: true });
}

/** Draw the inspector on a fleet row (a uuid look-up, or a unique-name one, already done). It never moves the keyboard focus: an
 *  explicit open focuses the title itself. (Task 16: the old exported openInspector(name), which looked a guest up by name, is gone:
 *  nothing called it, and no path may open a guest by a name another guest may share.) */
function openRow(r, source = "") {
	if (!r) return;
	const name = r.name, box = $("#inspector");
	insp.name = name; insp.uuid = r.uuid ?? null;
	box.replaceChildren(header(r), tabBar(), h("div", { class: "insp-body", id: "insp-body", role: "tabpanel", "aria-labelledby": `itab-${insp.tab}`, tabindex: "0" }));
	box.setAttribute("aria-label", `VM inspector: ${name}`);
	box.dataset.uuid = insp.uuid ?? ""; // (the guest on show, by uuid: the UI test reads it; empty for a guest without one)
	setOpen(guestId(r), source); setDockLabel(name); // (the source: a choice on the map must not scroll the page)
	paintTab(false); armStats();
}
/** The empty state: no guest selected. `gone` (pre-004 R4b): the line that says the guest that WAS selected has left Xen
 *  Orchestra; focusable (tabindex -1) so the keyboard focus has somewhere to land when the pane's content goes with the guest. */
function paintEmpty(gone = null) {
	const box = $("#inspector");
	if (box) delete box.dataset.uuid;
	box?.replaceChildren(h("div", { class: "insp-empty" }, h("span", { class: "label muted", text: "inspector" }),
		gone ? h("p", { class: "insp-gone-title", id: "insp-gone", tabindex: "-1", text: gone }) : null,
		h("p", { class: "hint", text: "Select a guest" }),
		h("p", { class: "hint", text: "Click a row in the fleet or a guest in the 3D view; Enter or \"open in inspector\" also brings this pane forward." })));
	box?.setAttribute("aria-label", "VM inspector");
}
/** The selected guest's uuid is not in the fleet model (final review B1): the pane says "removed / not found" with the name it had,
 *  and shows nothing of any other guest that may carry that name now. The selection is left as it is (the owner clears it).
 *  Task 16: `why` (a selection that carries only a name, which resolveName could not resolve): the pane says that instead, e.g.
 *  "2 guests named web-01: nothing selected", and again shows no guest. */
function paintNotFound(vm, why = null) {
	insp.name = null; insp.uuid = null; insp.seq++; // (the stats job's condition ends with insp.name)
	const box = $("#inspector");
	if (box) delete box.dataset.uuid;
	box?.replaceChildren(h("div", { class: "insp-empty insp-gone" }, h("span", { class: "label muted", text: "inspector" }),
		h("p", { class: "insp-gone-title", text: why ? `${why}: nothing selected` : `${String(vm.name ?? "this guest")}: removed / not found` }),
		h("p", { class: "hint", text: why ? "A name selects a guest only when exactly one guest carries it: select the one you mean in the fleet or the scene." : "The guest selected here is no longer in the fleet model (its uuid is gone). A guest now carrying the same name is a different guest: select it in the fleet or the scene." })));
	box?.setAttribute("aria-label", why ? "VM inspector: no guest selected" : "VM inspector: selected guest not found");
	setOpen(null); setDockLabel("");
}
/** The selected VM no longer exists: clear the selection and say so in the header's notice line (#panel-notice) and in the pane.
 *  Pre-004 R5: the name alone does not identify the guest when another guest of that name is still listed (a destroyed guest
 *  rebuilt under its name, or a second guest sharing it), so the notice then says it was the selected one that went and that
 *  another of that name remains. The notice is cleared when the operator selects a guest (follow(); goneNotice).
 *  Pre-004 R4b: the focus never falls to <body>: when it was in the pane (now emptied) or on the guest's fleet row (gone with
 *  it; fleet.js handed it to the search), it moves to the pane's "no longer in Xen Orchestra" line while the Inspector is on show,
 *  else to the fleet search. Focus anywhere else (the composer, a menu) is left where it is. */
let goneNotice = null;
function vmGone(name, why) {
	const pane = $("#inspector"), had = document.activeElement;
	const fromPane = !!pane && !!had && pane.contains(had), fromRow = tookRowFocus();
	const twin = fleet.rows.some((r) => r.name === name && r.uuid !== insp.uuid);
	closeInspector(false);
	const line = twin ? `${name} (the one you had selected) is no longer in Xen Orchestra; another guest named ${name} is still listed` : `${name} is no longer in Xen Orchestra`;
	paintEmpty(line);
	goneNotice = twin ? `${line}.` : `${name} is no longer in Xen Orchestra${why ? ` (${why})` : ""}; the inspector was cleared.`;
	hooks.notify(goneNotice);
	if (fromPane || fromRow) {
		const lost = () => !document.activeElement || document.activeElement === document.body || document.activeElement === $("#fleet-q");
		// (the Inspector is on show when its pane has a box: the dock shows it, alone or in the split, and focus mode is off)
		const onShow = !!$("#insp-dock")?.getClientRects().length;
		if (lost()) (onShow ? $("#insp-gone") : $("#fleet-q"))?.focus({ preventScroll: true });
	}
}
/** Clear the selection (the inspector shows "Select a guest"). `refocus`: give the keyboard focus back to the fleet row. */
export function closeInspector(refocus = true) {
	if (!insp.name && !selection.get()) return;
	selection.set(null, refocus ? "esc" : "gone");
	if (refocus && hooks.fleetOnShow()) focusCursorRow(); // the table is on show (Fleet, or Environment: Atlas Task 3)
}
/** The selection's listener: follow it (draw the VM, or the empty state). */
function follow(vm, source) {
	// Pre-004 R5: a removal notice is stale once another guest is selected.
	if (vm && goneNotice) { clearNotice(goneNotice); goneNotice = null; }
	if (vm) {
		// The same guest under a new name: followRename() already relabelled it and rebuilt the header; the body is kept.
		if (source === "rename" && vm.uuid && vm.uuid === insp.uuid) return;
		// Final review B1 (Codex 003-02, the new part): a uuid that no longer resolves is NEVER looked up by name: another guest may
		// carry the name now (a destroyed guest rebuilt under the same name). Once the fleet model has been read, it says "removed /
		// not found" instead; before the first read nothing is known yet, and the next selection event decides.
		// Task 16: a selection without a uuid resolves by name only when exactly one guest carries it; otherwise the pane says why.
		const res = vm.uuid ? { row: fleet.byUuid.get(vm.uuid) ?? null, why: null } : resolveName(vm.name);
		const r = res.row;
		if (!r) { if (fleet.loadedAt) paintNotFound(vm, vm.uuid ? null : res.why); return; }
		if (r && (r.uuid !== insp.uuid || r.name !== insp.name || !$("#insp-title"))) openRow(r, source);
		return;
	}
	if (!insp.name) { if ($("#inspector .insp-gone")) paintEmpty(); return; } // (a cleared "not found" pane goes back to "Select a guest")
	insp.name = null; insp.uuid = null; insp.seq++; // (the stats job's condition ends with insp.name)
	paintEmpty(); setOpen(null); setDockLabel("");
}
/** Start following the workspace selection (app.js calls this once at start). */
export function initInspector() {
	selection.on(follow); if (!insp.name) paintEmpty();
	// (R13-3, Codex 013-03) Every fleet read that lands ("vmh:fleet": the scene's own re-read, the fleet job's, a table refresh) repaints
	// the parts drawn from the fleet model (the header and the model-based tabs: the overview's networks line among them), in place,
	// with the focus and the scroll kept. Before, only app.js refreshFleet (the 60 s job) did, so the map's NIC note and this pane could
	// disagree for up to a minute. It asks for nothing: refreshInspector draws from the model; the per-guest reads (stats, snapshots,
	// activity, outages) keep their own schedules.
	if (typeof document !== "undefined") document.addEventListener("vmh:fleet", () => { if (insp.name) refreshInspector(); });
}
function step(delta) {
	const cur = followRename();
	// Task 16: the table's order holds identities (uuids), so a guest sharing its name with another steps from ITS row.
	const order = visibleOrder(), i = cur ? order.indexOf(guestId(cur)) : -1;
	const r = i < 0 ? null : fleet.byId.get(order[i + delta]);
	if (r) selection.set({ uuid: r.uuid, name: r.name }, "step");
}
/** Keys while a guest is selected (app.js calls this first): Esc clears the selection, [ and ] step, 1-8 pick a section (history
 *  is the 8th). */
export function inspectorKey(ev) {
	if (!insp.name) return false;
	// Typing in a field (the stop reason, the search): Esc leaves the field first and never clears the selection, so typed
	// text is not lost; a second Esc (focus no longer in the field) clears it.
	if (ev.target.closest?.("input, textarea, select")) { if (ev.key === "Escape" && ev.target.closest("#inspector")) { ev.target.blur(); return true; } return false; }
	if (ev.key === "Escape") { closeInspector(); return true; }
	if (ev.key === "[") { step(-1); return true; }
	if (ev.key === "]") { step(1); return true; }
	const k = Object.keys(TABS)[Number(ev.key) - 1];
	if (/^[1-8]$/.test(ev.key) && k) { showInspectorTab(k); return true; }
	return false;
}
/** Rebuild the header (name, prev/next counts, facts) but keep the refresh outcome text and the keyboard focus. */
function rebuildHeader(r) {
	const box = $("#inspector"), old = box?.querySelector(".insp-head");
	if (!old) return;
	const fresh = header(r);
	const outOld = old.querySelector("#insp-out"), outNew = fresh.querySelector("#insp-out");
	outNew.className = outOld.className; outNew.textContent = outOld.textContent;
	const focusables = (el) => [...el.querySelectorAll("button, h2")];
	const fi = focusables(old).indexOf(document.activeElement);
	box.replaceChild(fresh, old);
	if (fi >= 0) focusables(fresh)[fi]?.focus({ preventScroll: true });
}
/** After a fleet refresh: repaint the header and the model-based tabs in place (scroll kept). The safety tab is left
 *  alone while its reason field holds text; the fetched tabs refresh on their own schedule or on tab change. */
export function refreshInspector() {
	if (!insp.name) return;
	const r = followRename();
	if (!r) { vmGone(insp.name); return; }
	rebuildHeader(r);
	const reason = $("#insp-body .stop-panel input");
	if (insp.tab === "safety" && reason && (reason.value || document.activeElement === reason)) return;
	if (["overview", "patch", "processes", "safety"].includes(insp.tab) || !r) paintTab(true);
}
