// fleet.js: the FLEET tab (phase 9), the console's default view of every VM on vmh000 in one dense table.
//
// Layout, top to bottom: the compliance strip (VM counts per issue; each counter is a filter), the tool row (search,
// filter chips, group-by), the selection bar (shown while rows are ticked: "ask the agent about these"), the table, and
// a footer with the inventory's age and a "collect now" button (POST /api/inventory/refresh; 409/429 explained).
//
// Behaviour that matters:
// - A VM is ONE row, however many networks it is on (grouping by network files it under its first NIC's network and
//   marks the others).
// - Refresh (every 60 s, and on demand) updates rows IN PLACE: rows are keyed by the guest's identity (its uuid, model.js
//   guestId; Atlas Task 16, Codex 003-02) and only a row whose shown data changed is rebuilt, so the filter, sort, selection,
//   the keyboard cursor, the open inspector and the scroll position all survive.
// - Identity (Atlas Task 16): the row keys (v:<uuid>), the ticks, the keyboard cursor, Enter and the open row are all keyed by
//   uuid; the name is a label only (data-vm on the row, for reading). Two guests sharing a name are two rows, each ticked, selected
//   and opened as itself; a renamed guest keeps its tick and cursor; a guest destroyed and rebuilt under the same name is a new
//   uuid and inherits none of them. Ticks, cursor and open row are kept in memory only (no stored preference holds a guest). View state (filters, sort, group-by, search) is kept in localStorage and validated on load.
// - Columns drop progressively as the panel narrows (CSS container queries on .fleet, app.css), never the name.
// - Availability (VM history, roadmap 2.5): the "7 d" column shows each VM's up percentage over the last 7 days and, beside
//   the name, a badge while it is down or just came back ("down 12 min, unplanned"), both from GET /api/view/availability.
//   They are fetched beside the VM list on every refresh; when that route fails or is off the column shows "—" and the
//   table works as before. Every value is set as text (the badge text is the broker's, built from record fields).
// - Keys (when no text field has focus and the tab is on show): j/k or ↓/↑ move the cursor, Enter opens the
//   inspector, x or Space ticks the row, / focuses the search, Esc in the search clears it.

import { $, $$, h, api, view, fmtDate, fmtDur, ago, plural, loadPref, savePref, oneOf, hooks, selection, READ_TIMEOUT_MS } from "./core.js";
import { fleet, loadFleet, ISSUES, summaryTotal, SUMMARY_NOTE, guestId, inventoryUnread, policyGuess } from "./model.js";
import { unreadParts } from "./scene3d-look.js";

// ---- availability (7 days) ---------------------------------------------------------------------------------------------
/** uuid → the broker's entry { figures: { upPct, downMs, notWatchedMs, haltedSince }, open, last, badge } for the 7-day window. */
const avail = new Map();
/** Why the figures are missing, when the whole route failed or answered "availability unavailable" (null = fine). */
let availError = null;
/** The entry for a VM (by uuid), or undefined. Shared with the inspector. */
export const availOf = (uuid) => avail.get(uuid);
/** The cause class a badge or an outage ends in: "planned", "unplanned" or "unexplained" (the last word of the broker's badge text). */
export const badgeClass = (text) => /\b(unplanned|unexplained|planned)\s*$/.exec(String(text ?? ""))?.[1] ?? null;
/** Class → the marker tone the console already has: unplanned is bad, unexplained a warning, planned plain. */
export const classTone = (cls) => (cls === "unplanned" ? "bad" : cls === "unexplained" ? "warn" : "");
const isoOf = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const minOf = (ms) => `${Math.round((ms ?? 0) / 60_000)} min`;
/** When the availability figures were last read (0 = never). Atlas Task 4 and ruling T4-c: at most once every 5 minutes, by a fleet
 *  paint or the scheduler's "availability" job (app.js), whichever comes first (the figures move slowly). */
let availAt = 0;
const AVAIL_MS = 300_000;
/** Are the figures due (never read, or read 5 minutes ago or more)? A read that is a second early counts as due: the 5-minute job
 *  runs on a 1 s clock. */
const availDue = () => !availAt || Date.now() - availAt >= AVAIL_MS - 1000;
async function loadAvailability() {
	availAt = Date.now();
	try {
		const r = await view("availability", "?days=7", { timeoutMs: READ_TIMEOUT_MS }); // (C1/ST-5)
		if (r?.error) { avail.clear(); availError = String(r.error); return; }
		avail.clear(); availError = null;
		for (const e of r?.vms ?? []) if (e && typeof e.uuid === "string") avail.set(e.uuid, e);
	} catch (e) { avail.clear(); availError = e.message; }
}

// ---- view state --------------------------------------------------------------------------------------------------
const POWER = { all: "all", running: "running", halted: "off" };
const OSK = { all: "all", linux: "linux", windows: "windows" };
const ROLE = { all: "all", infra: "infra", sandbox: "sandbox" };
const POLICY = { all: "any policy", auto: "auto", "no-auto-patch": "no auto-patch", manual: "manual", sandbox: "sandbox" };
const GROUP = { none: "no grouping", network: "by network", owner: "by owner", os: "by os", policy: "by policy" };
// Sort keys; each maps a row to a comparable value (numbers ascending, strings by locale).
const SORT = {
	state: (r) => (r.running ? 0 : 1), name: (r) => r.name, os: (r) => r.osShort,
	ip: (r) => (r.ip ? r.ip.split(".").reduce((n, x) => n * 256 + Number(x || 0), 0) : Infinity),
	res: (r) => (r.vcpus ?? 0) * 1e4 + (r.memGib ?? 0), uptime: (r) => r.upS ?? -1,
	patch: (r) => (r.security ?? 0) * 1e4 + (r.pending ?? -1) + (r.rebootNeeded ? 0.5 : 0), units: (r) => r.watchedDown.length * 100 + r.failedUnits.length,
	avail: (r) => avail.get(r.uuid)?.figures?.upPct ?? Infinity,
	flags: (r) => r.tags.filter((t) => !TAG_HIDDEN(t)).join(" "),
};
const DEFAULT_VIEW = { q: "", issue: null, power: "all", os: "all", role: "all", policy: "all", group: "none", sort: "name", dir: 1 };
const validView = (v) => v && typeof v === "object" && typeof v.q === "string" && v.q.length < 200 && (v.issue === null || oneOf(ISSUES, v.issue))
	&& oneOf(POWER, v.power) && oneOf(OSK, v.os) && oneOf(ROLE, v.role) && oneOf(POLICY, v.policy) && oneOf(GROUP, v.group) && oneOf(SORT, v.sort) && (v.dir === 1 || v.dir === -1);
export const fv = { ...DEFAULT_VIEW, ...loadPref("vmh-fleet", DEFAULT_VIEW, validView) };
// selected (the ticks), cursor and open hold guest identities (model.js guestId: the uuid), never names (Atlas Task 16).
const ui = { selected: new Set(), cursor: null, open: null, collapsed: new Set(), rowEls: new Map(), built: false, order: [], lostRowFocusAt: null, stale: false /* (R14-3) a fleet read landed that the table has not painted */ };
/** The ticked guests, in tick order, for the composer's context chips: { uuid, name } each (Task 20, Codex 004-03: the chips are
 *  keyed by uuid end to end, so two ticked guests sharing a name are two chips, and the About line names each with its uuid). */
const tickedGuests = () => [...ui.selected].map((id) => fleet.byId.get(id)).filter((r) => r && typeof r.name === "string" && r.name).map((r) => ({ uuid: r.uuid, name: r.name }));
const saveView = () => savePref("vmh-fleet", fv);

// ---- columns -----------------------------------------------------------------------------------------------------
// `col` is the data-col attribute app.css uses to drop columns at narrow widths (uptime first, then cpu·ram, ip, flags,
// os); the name, state, patch and units columns always stay.
const COLS = [
	{ col: "sel", label: "", title: "Tick rows to ask the agent about several VMs" },
	{ col: "state", label: "st", sort: "state", title: "Power state" },
	{ col: "name", label: "name", sort: "name" },
	{ col: "os", label: "os", sort: "os" },
	{ col: "ip", label: "ip", sort: "ip" },
	{ col: "res", label: "cpu·ram", sort: "res", title: "vCPUs · memory (GiB)" },
	{ col: "uptime", label: "up", sort: "uptime", title: "Time since the VM started" },
	{ col: "avail", label: "7 d", sort: "avail", title: "Up percentage over the last 7 days (the broker's outage history); hover for the minutes down by class. A badge beside the name shows a VM that is down or just came back" },
	{ col: "patch", label: "patch", sort: "patch", title: "Updates pending · security · reboot ↻ · kernel behind K · this month's patch run" },
	{ col: "units", label: "units", sort: "units", title: "Watched units active / watched · failed units" },
	{ col: "flags", label: "flags", sort: "flags", title: "XO tags, short" },
];

// ---- filtering, sorting, grouping --------------------------------------------------------------------------------
const NO_SKIP = { issue: false, policy: false };
/**
 * (R14-5 fix round 1) Which parts of the filter on now need the inventory while it is not read (model.js inventoryUnread): every issue, and
 * the policies only the broker's own list names. A sandbox and a guest tagged no-auto-patch are known from their tags, so those two still work.
 * @returns {{ issue: boolean, policy: boolean } | null}  null when every part can be judged
 */
export function filterBlind() {
	if (!inventoryUnread()) return null;
	const issue = fv.issue !== null, policy = fv.policy === "auto" || fv.policy === "manual";
	return issue || policy ? { issue, policy } : null;
}
/** Does a guest pass the filter? `skip`: the parts to leave out (the map, when they cannot be judged; the table never leaves one out). */
function matches(r, skip = NO_SKIP) {
	if (fv.issue && !skip.issue && !r.issues.includes(fv.issue)) return false;
	if (fv.power === "running" && !r.running) return false;
	if (fv.power === "halted" && r.running) return false;
	if (fv.os !== "all" && r.kind !== fv.os) return false;
	if (fv.role === "sandbox" && !r.sandbox) return false;
	if (fv.role === "infra" && r.sandbox) return false;
	if (fv.policy !== "all" && !skip.policy && (r.policy !== fv.policy || policyGuess(r))) return false;
	const terms = fv.q.toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length) {
		const hay = [r.name, r.ip, r.os, r.osShort, r.owner, policyGuess(r) ? null : r.policy /* (never match a guess) */, r.power, ...r.tags, ...r.networks.map((n) => n.network)].filter(Boolean).join(" ").toLowerCase();
		if (!terms.every((t) => hay.includes(t))) return false;
	}
	return true;
}
function groupOf(r) {
	switch (fv.group) {
		case "network": return [...r.networks].sort((a, b) => a.device - b.device)[0]?.network ?? "no network";
		case "owner": return r.owner ? `owner ${r.owner}` : r.sandbox ? "sandbox, no owner" : "infrastructure";
		case "os": return r.kind === "windows" ? "windows" : (r.osShort.split(" ")[0] || "unknown");
		case "policy": return policyGuess(r) ? `policy ${inventoryUnread().words}` : r.policy;
		default: return "";
	}
}
function compareRows(a, b) {
	const f = SORT[fv.sort]; const x = f(a), y = f(b);
	const c = typeof x === "string" || typeof y === "string" ? String(x ?? "").localeCompare(String(y ?? "")) : x === y ? 0 : x < y ? -1 : 1;
	// (then by identity, so two guests sharing a name keep one order across reads: Task 16)
	return c * fv.dir || a.name.localeCompare(b.name) || guestId(a).localeCompare(guestId(b));
}
/** The visible rows in display order, as [{group, rows}]; group "" when not grouping. */
function arrange() {
	const rows = fleet.rows.filter((r) => matches(r)).sort(compareRows);
	if (fv.group === "none") return [{ group: "", rows }];
	const groups = new Map();
	for (const r of rows) { const g = groupOf(r); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }
	return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([group, rows]) => ({ group, rows }));
}
/** Guest identities (model.js guestId) in display order, skipping collapsed groups: the inspector's prev/next walks this list. */
export function visibleOrder() { return ui.order; }
/**
 * The table's current filter as the set of guest identities it lets through (model.js guestId: the uuid), or null when no filter is
 * applied (the search empty and every chip "all"). Read only (Atlas phase 3 Task 5: the map's filter-dim, scene3d-focus.js focusSet):
 * built from the same `matches` rule as the table, over every row, so a guest in a COLLAPSED group still counts as passing the filter
 * (ui.order skips collapsed groups). Sorting and grouping are not filters.
 * (R14-5 fix round 1) A part of the filter that cannot be judged (filterBlind) is left out: dimming a guest by it would say "does not
 * match", which nobody knows. The other parts apply as ever; null when no other part is on.
 * @returns {Set<string> | null}
 */
export function currentFilterUuids() {
	const skip = filterBlind() ?? NO_SKIP;
	const on = fv.q.trim() !== "" || (fv.issue !== null && !skip.issue) || fv.power !== "all" || fv.os !== "all" || fv.role !== "all" || (fv.policy !== "all" && !skip.policy);
	return on ? new Set(fleet.rows.filter((r) => matches(r, skip)).map(guestId)) : null;
}

// ---- cells -------------------------------------------------------------------------------------------------------
const mk = (text, cls, title) => h("span", { class: `mk${cls ? ` ${cls}` : ""}`, title, text });
const TAG_SHORT = { sandbox: ["sbx", ""], maintenance: ["maint", "warn"], contained: ["STOP", "bad"], "no-auto-patch": ["no-patch", ""] };
// Tags left out of the flags column (shown in the inspector's overview): os:/owner: have their own columns or groups,
// and "agent-built" is on most VMs, so it would only add noise.
const TAG_HIDDEN = (t) => t.startsWith("os:") || t.startsWith("owner:") || t === "agent-built";
// This month's patch run: only the results worth a look get a marker ("ok" and "not targeted" would be noise on most
// rows); the inspector's patch tab always says the result.
const MONTHLY = { failed: ["m fail", "bad"], retried_ok: ["m retry", ""], news_wait: ["m news", "warn"] };

function patchCell(r) {
	if (!r.inv) return [mk("—", "dim", inventoryUnread()?.why ?? "Not collected yet: the broker's inventory runs every 6 h")];
	if (r.inv.status === "skipped" && !r.eff) return [mk("skipped", "dim", r.inv.skipped_why ?? "skipped")];
	if (!r.eff) return [mk("unreach", "bad", `Last inventory: ${r.inv.status}${r.inv.detail ? ` (${r.inv.detail})` : ""}; nothing collected before`)];
	const out = [];
	if (r.issues.includes("unreachable")) out.push(mk("unreach", "bad", `Last inventory: ${r.inv.status}${r.inv.detail ? ` (${r.inv.detail})` : ""}${r.fromLastOk ? "; showing the last good collection" : ""}`));
	out.push(r.pending === null ? mk("?", "dim", "Could not tell how many updates are pending") : h("span", { class: `num${r.pending ? "" : " dim"}`, title: `${plural(r.pending, "update")} pending`, text: String(r.pending) }));
	if (r.security > 0) out.push(mk(`sec ${r.security}`, "bad", `${plural(r.security, "security update")} pending`));
	if (r.rebootNeeded) out.push(mk("↻", "warn", "Reboot pending to finish an update"));
	if (r.kernelBehind) out.push(mk("K", "warn", `Kernel behind: running ${r.eff?.os?.kernel_running ?? "?"}, installed ${r.eff?.os?.kernel_installed ?? "?"}`));
	const un = unreadParts(r).filter((p) => p !== "failed units" && p !== "watched units").join(", "); // (fw2 M4; the units column says the other two)
	if (un) out.push(mk(`${un} not read`, "dim", `The last inventory did not read: ${un}`));
	const m = r.monthly?.result && MONTHLY[r.monthly.result];
	if (m) out.push(mk(m[0], m[1], `Monthly patch run ${r.monthly.month ?? ""}: ${r.monthly.result}${r.monthly.detail ? ` (${r.monthly.detail})` : ""}`));
	// A skipped VM (not running) shows its last good figures marked "skipped", never "stale": nothing could be collected.
	if (r.inv.status === "skipped") out.push(mk("skipped", "dim", `${r.inv.skipped_why ?? "skipped"}; figures from the last good collection, ${ago(r.eff?.collected_at)}`));
	else if (r.issues.includes("stale")) out.push(mk("stale", "dim", `Collected ${ago(r.eff?.collected_at)}`));
	return out;
}
function unitsCell(r) {
	const out = [];
	if (r.watched.length) {
		const un = r.watchedUnread, ok = r.watched.length - r.watchedDown.length - un.length, notRead = un.length ? `State not read: ${un.map((u) => u.unit).join(", ")}` : "";
		if (un.length < r.watched.length) out.push(h("span", { class: `num${r.watchedDown.length ? " bad-text" : ""}`, title: r.watchedDown.length ? `Down: ${r.watchedDown.map((u) => `${u.unit} (${u.active}/${u.sub})`).join(", ")}` : un.length ? "The watched units that were read are active" : "All watched units active", text: `${ok}/${r.watched.length}` }));
		if (un.length) out.push(mk("not read", "dim", notRead));
	} else out.push(mk("—", "dim", !r.inv ? inventoryUnread()?.why ?? "Not collected yet" : !r.eff ? `No figures: ${r.inv.skipped_why ?? r.inv.status}` : "No watched units: the owner lists them in remediation.json (services / watch_units)"));
	if (unreadParts(r).includes("failed units")) out.push(mk("failed units not read", "dim", "The last inventory was cut short before the failed units")); // (fw2 M4)
	if (r.failedUnits.length) out.push(mk(`f ${r.failedUnits.length}`, "bad", `Failed units: ${r.failedUnits.join(", ")}`));
	return out;
}
function flagsCell(r) {
	const shown = r.tags.filter((t) => !TAG_HIDDEN(t));
	const chips = shown.slice(0, 3).map((t) => { const [s, c] = TAG_SHORT[t] ?? [t.length > 8 ? `${t.slice(0, 7)}…` : t, "dim"]; return mk(s, `chip ${c}`, t); });
	if (shown.length > 3) chips.push(mk(`+${shown.length - 3}`, "chip dim", shown.slice(3).join(", ")));
	return chips;
}
/** The 7-day cell: the up percentage (hover: minutes down by class and not watched), "halted" for a VM halted since it was
 *  first seen, "—" when the broker has no figure. */
function availCell(r) {
	const f = avail.get(r.uuid)?.figures;
	if (!f) return [mk("—", "dim", availError ? `Availability not available: ${availError}` : r.sandbox ? "Sandboxes keep no history" : "No availability figure for this VM yet")];
	if (typeof f.upPct !== "number") {
		return [f.haltedSince ? mk("halted", "dim", `Halted since ${fmtDate(isoOf(f.haltedSince.at))} (${f.haltedSince.cls})`) : mk("—", "dim", "No figure: the VM has not been watched long enough")];
	}
	const d = f.downMs ?? {};
	return [h("span", { class: `num${unplannedShare(f) > 1 ? " bad-text" : ""}`, title: `Down in 7 days: planned ${minOf(d.planned)}, unplanned ${minOf(d.unplanned)}, unexplained ${minOf(d.unexplained)}; not watched ${minOf(f.notWatchedMs)}`, text: `${f.upPct >= 99.995 ? "100" : f.upPct.toFixed(2)} %` })];
}
/** Final review M3: the share (%) of the watched time a VM was down WITHOUT a plan (unplanned + unexplained minutes; planned
 *  work never paints the cell). The broker gives upPct = up / watched and the minutes by class; watched = all down minutes /
 *  (1 - upPct/100) when upPct < 100 (at 100 % nothing was down, so the share is 0). Above 1 % the figure is shown in the
 *  error colour, as a whole-figure 99 % threshold was before, but counted on unplanned time only. */
export function unplannedShare(f) {
	const d = f?.downMs ?? {};
	const bad = (Number(d.unplanned) || 0) + (Number(d.unexplained) || 0);
	const all = bad + (Number(d.planned) || 0);
	if (!(typeof f?.upPct === "number") || f.upPct >= 100 || bad <= 0 || all <= 0) return 0;
	const watched = all / (1 - f.upPct / 100);
	return watched > 0 ? (100 * bad) / watched : 0;
}
/** The badge beside the name: only while the VM is down or came back recently (the broker decides and words it). */
function availBadge(r) {
	const b = avail.get(r.uuid)?.badge;
	if (!b) return null;
	const e = avail.get(r.uuid);
	return mk(String(b), `avbadge ${classTone(badgeClass(b))}`.trim(), e.open ? "Down now: open outage in the history" : "Came back recently: see the History tab of the inspector");
}
/** How many guests carry each name (counted by paint() before it builds rows). A row whose name is shared says its uuid's start in
 *  its checkbox's name and the name's tooltip, so the two can be told apart by ear and by pointer (Task 16). */
let nameCount = new Map();
const shared = (r) => (nameCount.get(r.name) ?? 0) > 1 && typeof r.uuid === "string" && r.uuid;
function rowData(r) {
	const others = r.networks.length > 1 ? r.networks.map((n) => n.network) : null;
	return { r, sig: JSON.stringify([Boolean(shared(r)), r.inv ? null : inventoryUnread()?.why ?? null, r.inv?.status, r.inv?.skipped_why, r.inv?.detail /* (fw2 M2) */, r.power, r.name, r.osShort, r.os, r.ip, r.vcpus, r.memGib, Math.floor((r.upS ?? -1) / 3600), r.pending, r.security, r.rebootNeeded, r.kernelBehind, r.monthly, r.issues, r.watched, r.failedUnits, r.tags, others, r.eff?.collected_at, avail.get(r.uuid)?.figures?.upPct ?? null, avail.get(r.uuid)?.figures?.haltedSince?.at ?? null,
		// M3: the minutes by class too, so an owner re-class (same upPct, other class) repaints the cell's colour.
		avail.get(r.uuid)?.figures?.downMs?.planned ?? null, avail.get(r.uuid)?.figures?.downMs?.unplanned ?? null, avail.get(r.uuid)?.figures?.downMs?.unexplained ?? null, avail.get(r.uuid)?.badge ?? null, availError]), others };
}
function buildRow({ r, sig, others }) {
	const td = (col, ...kids) => h("td", { "data-col": col }, ...kids);
	const id = guestId(r);
	const box = h("input", { type: "checkbox", "aria-label": `Select ${r.name}${shared(r) ? ` (uuid ${r.uuid.slice(0, 8)})` : ""}`, tabindex: "-1", onclick: (ev) => { ev.stopPropagation(); toggleSelect(id, ev.target.checked); } });
	box.checked = ui.selected.has(id);
	// data-id: the row's identity (paint() reads it); data-uuid: the uuid, or empty for a row without one; data-vm: the name (a label).
	const tr = h("tr", { class: `vrow${r.running ? "" : " off"}`, "data-vm": r.name, "data-id": id, "data-uuid": typeof r.uuid === "string" ? r.uuid : "", "data-sig": sig, tabindex: "-1", "aria-selected": ui.selected.has(id) ? "true" : "false" },
		td("sel", box),
		td("state", h("span", { class: `pstate ${String(r.power).toLowerCase()}`, title: r.power }, h("span", { class: "sr-only", text: r.power }))),
		td("name", h("span", { class: "vname", title: shared(r) ? `${r.name}: one of ${nameCount.get(r.name)} guests with this name; uuid ${r.uuid}` : null, text: r.name }), others ? h("span", { class: "mh", title: `On ${others.length} networks: ${others.join(", ")}`, text: `+${others.length - 1}` }) : null, availBadge(r)),
		td("os", h("span", { title: r.os ?? "", text: r.osShort })),
		td("ip", r.ip ?? "—"),
		td("res", h("span", { title: `${r.vcpus ?? "?"} vCPU · ${r.memGib ?? "?"} GiB`, text: `${r.vcpus ?? "?"}·${r.memGib ?? "?"}` })),
		td("uptime", r.running ? fmtDur(r.upS) : "—"),
		td("avail", ...availCell(r)),
		td("patch", ...patchCell(r)),
		td("units", ...unitsCell(r)),
		td("flags", ...flagsCell(r)));
	// Atlas Task 2: a click SELECTS (the Inspector follows in the dock's background; the dock never switches); a double-click
	// is an explicit open (as Enter): it also brings the Inspector forward.
	tr.addEventListener("click", (ev) => { if (ev.target.closest("input")) return; setCursor(id, true); selection.set({ uuid: r.uuid, name: r.name }, "fleet"); });
	tr.addEventListener("dblclick", (ev) => { if (ev.target.closest("input")) return; hooks.openInspector({ uuid: r.uuid, name: r.name }); });
	return tr;
}

// ---- the skeleton (built once) -----------------------------------------------------------------------------------
function seg(label, table, key) {
	return h("div", { class: "seg", role: "group", "aria-label": label }, Object.entries(table).map(([k, text]) =>
		h("button", { type: "button", class: `seg-opt${fv[key] === k ? " active" : ""}`, "data-k": k, "aria-pressed": fv[key] === k ? "true" : "false", text,
			onclick: (ev) => { fv[key] = k; saveView(); $$(".seg-opt", ev.target.parentNode).forEach((b) => { const on = b.dataset.k === k; b.classList.toggle("active", on); b.setAttribute("aria-pressed", on ? "true" : "false"); }); paint(); } })));
}
function select(label, table, key) {
	const s = h("select", { class: "input sel", "aria-label": label, onchange: (ev) => { fv[key] = ev.target.value; saveView(); paint(); } },
		Object.entries(table).map(([k, text]) => h("option", { value: k, text })));
	s.value = fv[key];
	return s;
}
function buildSkeleton(body) {
	const search = h("input", { type: "search", class: "input search", id: "fleet-q", placeholder: "search name, ip, os, tag, network", "aria-label": "Search VMs (/)", autocomplete: "off", spellcheck: "false" });
	search.value = fv.q;
	search.addEventListener("input", () => { fv.q = search.value; saveView(); paint(); });
	search.addEventListener("keydown", (ev) => {
		if (ev.key === "Escape") { ev.stopPropagation(); if (search.value) { search.value = ""; fv.q = ""; saveView(); paint(); } else search.blur(); }
		if (ev.key === "ArrowDown" || ev.key === "Enter") { ev.preventDefault(); search.blur(); moveCursor(0); }
	});
	const headRow = h("tr", {}, COLS.map((c) => h("th", { "data-col": c.col, scope: "col", title: c.title, "aria-sort": c.sort ? "none" : null },
		c.sort ? h("button", { type: "button", class: "th-btn", "data-sort": c.sort, onclick: () => { if (fv.sort === c.sort) fv.dir = -fv.dir; else { fv.sort = c.sort; fv.dir = 1; } saveView(); paint(); } }, c.label, h("span", { class: "arr", "aria-hidden": "true" }))
			: c.col === "sel" ? h("input", { type: "checkbox", id: "fleet-all", "aria-label": "Select all shown VMs", onclick: (ev) => selectAllShown(ev.target.checked) }) : c.label)));
	body.replaceChildren(
		// The tab opens with its pipe-prefixed section label, like every other panel tab (Intersect "| SECTION").
		h("div", { class: "section-label", id: "fleet-label", text: "fleet" }),
		h("div", { class: "strip", id: "fleet-strip", role: "group", "aria-label": "Compliance: click a counter to filter" }),
		h("div", { class: "fleet-tools" },
			h("div", { class: "search-wrap" }, search, h("span", { class: "kbd", "aria-hidden": "true", text: "[/]" })),
			seg("Power state", POWER, "power"), seg("Operating system", OSK, "os"), seg("Role", ROLE, "role"),
			select("Patch policy", POLICY, "policy"), select("Group by", GROUP, "group"),
			h("button", { type: "button", class: "btn ghost reset", id: "fleet-reset", text: "reset", title: "Clear the search and every filter", onclick: resetView })),
		h("div", { class: "selbar", id: "fleet-selbar", hidden: true, role: "region", "aria-label": "Selection" },
			h("span", { class: "label", id: "fleet-selcount" }),
			h("button", { type: "button", class: "btn", text: "ask the agent about these", onclick: () => hooks.askAbout(tickedGuests()) }),
			h("button", { type: "button", class: "btn ghost", text: "clear", onclick: () => { ui.selected.clear(); paint(); } })),
		h("div", { class: "callout note inv-note", id: "fleet-note", hidden: true }),
		h("div", { class: "fleet-scroll", id: "fleet-scroll" },
			h("table", { class: "fleet-table", "aria-label": "VMs", "aria-multiselectable": "true" }, h("thead", {}, headRow), h("tbody", { id: "fleet-body" }))),
		h("div", { class: "fleet-foot" },
			h("span", { class: "updated", id: "fleet-updated" }),
			h("div", { class: "grow" }),
			h("span", { class: "hint", id: "fleet-refresh-out", role: "status" }),
			h("button", { type: "button", class: "btn ghost", id: "fleet-collect", text: "collect inventory now", title: "Ask the broker to collect the inventory of every VM now (read-only, about a minute)", onclick: (ev) => refreshInventory(null, ev.target, $("#fleet-refresh-out")) })));
	$("#fleet-body").addEventListener("keydown", tableKeys);
	ui.built = true;
}
function resetView() {
	Object.assign(fv, DEFAULT_VIEW, { group: fv.group, sort: fv.sort, dir: fv.dir }); saveView();
	const body = $("#tab-fleet"), note = $("#fleet-note"); ui.built = false; buildSkeleton(body); ui.rowEls.clear();
	if (note && !fleet.loadedAt) $("#fleet-note").replaceWith(note); // (nothing read yet: a failed first read's error stays; paint sets it otherwise)
	paint(); $("#fleet-q").focus();
}

/** POST /api/inventory/refresh for one VM (name) or all (null); the outcome goes into `out` (409: one is running,
 *  429: the same scope ran under 2 minutes ago; the broker's own text is shown). Shared with the inspector. */
export async function refreshInventory(name, btn, out) {
	if (btn) btn.disabled = true;
	out.className = "hint"; out.textContent = "asking the broker…";
	try {
		const r = await api("/api/inventory/refresh", { method: "POST", body: JSON.stringify(name ? { vm: name } : {}) });
		out.textContent = `Collecting ${r.vms?.length === 1 ? r.vms[0] : plural(r.vms?.length ?? 0, "VM")}; the table updates when it is done (about a minute).`;
		setTimeout(() => { renderFleet().catch(() => {}); }, 30_000); setTimeout(() => { renderFleet().catch(() => {}); }, 90_000);
	} catch (e) {
		out.className = "hint err";
		out.textContent = e.status === 409 ? `Already collecting: ${e.message}` : e.status === 429 ? `Collected under 2 minutes ago: ${e.message}`
			: e.status === 404 ? `No such VM: ${e.message}` : e.status === 400 ? `Not accepted: ${e.message}` : `Not started: ${e.message}`;
	} finally { if (btn) setTimeout(() => { btn.disabled = false; }, 3000); }
}

// ---- painting (in place) -----------------------------------------------------------------------------------------
/** The compliance strip. Built once, then updated IN PLACE (text, classes, aria-pressed), so a counter that has
 *  keyboard focus keeps it across repaints and refreshes. */
function paintStrip() {
	const strip = $("#fleet-strip");
	if (!strip.childElementCount) {
		strip.append(...Object.entries(ISSUES).map(([k, d]) => h("button", { type: "button", class: "ctr", "data-issue": k, "aria-pressed": "false",
			onclick: () => { fv.issue = fv.issue === k ? null : k; saveView(); paint(); } }, h("span", { class: "v num" }), h("span", { class: "l", text: d.label }))),
		h("div", { class: "ctr-info" }, h("span", { class: "v num" }), h("span", { class: "l", text: "running" }), h("span", { class: "l sub" })));
	}
	const none = inventoryUnread();
	for (const b of strip.querySelectorAll(".ctr")) {
		const k = b.dataset.issue, d = ISSUES[k], n = none ? 0 : fleet.rows.filter((r) => r.issues.includes(k)).length, tot = summaryTotal(k), on = fv.issue === k;
		b.className = `ctr${n ? (k === "stale" ? " warn" : " bad") : ""}${on ? " on" : ""}`;
		b.setAttribute("aria-pressed", on ? "true" : "false");
		// (every counter here is worked out from the inventory; the name carries the reason, a dash alone says nothing to the ear)
		if (none) b.setAttribute("aria-label", `${d.label}: ${none.words}`); else b.removeAttribute("aria-label");
		b.title = none ? `${none.why}: how many ${d.hint} is not known. Click to ${on ? "clear the filter" : "filter by it all the same"}.` : `${d.hint}${tot !== null && tot !== undefined ? ` (${SUMMARY_NOTE}: ${tot} VMs)` : ""}. Click to ${on ? "clear the filter" : "show only these"}.`;
		b.firstChild.textContent = none ? "—" : String(n);
	}
	const s = none ? null : fleet.inventory?.summary, info = strip.querySelector(".ctr-info");
	info.firstChild.textContent = `${fleet.rows.filter((r) => r.running).length}/${fleet.rows.length}`;
	info.lastChild.textContent = s ? `${s.patched_this_month}/${s.vms} patched this month${s.patch_failed ? ` · ${s.patch_failed} failed` : ""}` : none ? `patched this month: ${none.words}` : "";
}
/** Paint the table from the model. Nothing at all before the first VM list has landed (fix round 1, finding 1): an unread list is not an
 *  empty one, so whoever asks (a view or band change, a filter, reset) leaves the skeleton, or the error above it, as it is. */
export function paint() {
	if (!ui.built || !fleet.loadedAt) return;
	ui.stale = false;
	paintStrip();
	nameCount = new Map(); for (const r of fleet.rows) nameCount.set(r.name, (nameCount.get(r.name) ?? 0) + 1);
	const groups = arrange(), none = inventoryUnread();
	const tbody = $("#fleet-body");
	const want = [];
	const order = [];
	const nCols = COLS.length;
	for (const g of groups) {
		if (g.group) {
			const key = `g:${g.group}`, collapsed = ui.collapsed.has(g.group);
			const attn = g.rows.filter((r) => r.issues.includes("attention")).length;
			const sig = JSON.stringify([g.rows.length, attn, collapsed, none?.words ?? null]);
			let el = ui.rowEls.get(key);
			if (!el || el.dataset.sig !== sig) {
				el = h("tr", { class: "grp", "data-sig": sig, "data-group": g.group }, // (data-group: the rebuilt row is found again to give its button back the focus)
					 h("th", { colspan: String(nCols), scope: "colgroup" },
					h("button", { type: "button", class: "grp-btn", "aria-expanded": collapsed ? "false" : "true", onclick: () => { if (ui.collapsed.has(g.group)) ui.collapsed.delete(g.group); else ui.collapsed.add(g.group); paint(); } },
						h("span", { class: "caret", "aria-hidden": "true", text: collapsed ? "▸" : "▾" }), h("span", { text: g.group }), h("span", { class: "muted", text: ` · ${plural(g.rows.length, "vm")}` }),
						none ? h("span", { class: "muted", text: ` · attention ${none.words}` }) : attn ? h("span", { class: "bad-text", text: ` · ${attn} need${attn === 1 ? "s" : ""} attention` }) : null)));
				ui.rowEls.set(key, el);
			}
			want.push(el);
			if (collapsed) continue;
		}
		for (const r of g.rows) {
			const d = rowData(r), id = guestId(r), key = `v:${id}`;
			let el = ui.rowEls.get(key);
			if (!el || el.dataset.sig !== d.sig) {
				const fresh = buildRow(d);
				// The rebuilt row takes the focus its old node had: on its checkbox when that had it (fix round 1: the cursor is not moved
				// by a focused checkbox), else on the row.
				if (el && el.contains(document.activeElement)) { const box = document.activeElement !== el && document.activeElement.matches?.("input"); queueMicrotask(() => (box ? fresh.querySelector("input") ?? fresh : fresh).focus({ preventScroll: true })); }
				el = fresh; ui.rowEls.set(key, el);
			}
			want.push(el); order.push(id);
		}
	}
	if (!groups.some((g) => g.rows.length)) {
		const any = fleet.rows.length;
		// (a filter that asks the inventory finds nothing when there is none: that is "cannot tell", not "no guest matches")
		const blind = filterBlind() ? `The inventory ${fleet.error ? "was" : "is"} ${none.words}, so this filter cannot tell which VMs match. `
			: none && fv.q.trim() ? `No VM matches. The inventory ${fleet.error ? "was" : "is"} ${none.words}, so patch policies could not be searched. ` : null;
		want.push(h("tr", { class: "empty" }, h("td", { colspan: String(nCols) }, any ? h("span", {}, blind ?? "No VM matches the search and filters. ", h("button", { type: "button", class: "btn ghost", text: "reset filters", onclick: resetView })) : h("span", { class: "hint", text: "No VMs: Xen Orchestra returned an empty list." }))));
	}
	// Reconcile: move or insert only what differs, so unchanged rows keep their DOM node (and focus).
	// The row that holds the focus (the row itself, its checkbox, or a group row's button: fix round 1, the rules below are for
	// guest rows only), its place among the guest rows, and whether it was the selected guest's open row: read before the
	// reconcile moves anything.
	const focusTr = tbody.contains(document.activeElement) ? document.activeElement.closest("tr") : null;
	const rowFocus = focusTr?.classList.contains("vrow") ? focusTr : null, grpFocus = focusTr?.classList.contains("grp") ? focusTr : null;
	const focusAt = rowFocus ? [...tbody.querySelectorAll("tr.vrow")].indexOf(rowFocus) : -1, focusWasOpen = !!rowFocus?.classList.contains("is-open");
	want.forEach((el, i) => { if (tbody.children[i] !== el) tbody.insertBefore(el, tbody.children[i] ?? null); });
	while (tbody.children.length > want.length) tbody.lastElementChild.remove();
	// Pre-004 R4b and its follow-up (lead's ruling: a keyboard user never lands in the search box by accident): a focused row that
	// left the table (its guest removed or replaced, or filtered out by a refresh) is gone with its node, and the browser drops
	// the focus to <body>. A rebuilt row of the same guest takes the focus itself (the microtask above); for a row with no
	// successor:
	//   - the SELECTED guest's row: the focus goes to the search, noted (lostRowFocusAt) so the inspector's removal handling
	//     (vmGone, which runs after this repaint) moves it on to its "no longer in Xen Orchestra" line while the Inspector shows;
	//   - any other row: the row now at the same position (the last row if the list got shorter) takes the focus and the cursor;
	//     the search only when no guest row is left.
	if (rowFocus && !rowFocus.isConnected && !want.some((el) => el.dataset.id && el.dataset.id === rowFocus.dataset.id)
		&& (!document.activeElement || document.activeElement === document.body)) {
		const rows = want.filter((el) => el.classList.contains("vrow"));
		const next = !focusWasOpen && rows.length ? rows[Math.min(Math.max(focusAt, 0), rows.length - 1)] : null;
		// (the per-row pass below gives it tabindex 0; review Minor 6: scrolled into view, the table may have moved under it)
		if (next) { ui.cursor = next.dataset.id; next.focus({ preventScroll: true }); next.scrollIntoView({ block: "nearest" }); }
		else { $("#fleet-q")?.focus({ preventScroll: true }); if (focusWasOpen) ui.lostRowFocusAt = performance.now(); }
	}
	// A group row rebuilt (collapsed or expanded, its counts changed) while its button had the focus: the rebuilt row's button takes
	// it back. Never the search, never a guest row, and the cursor is not moved (fix round 1, review Important 1).
	if (grpFocus && !grpFocus.isConnected && (!document.activeElement || document.activeElement === document.body)) {
		want.find((el) => el.classList.contains("grp") && el.dataset.group === grpFocus.dataset.group)?.querySelector(".grp-btn")?.focus({ preventScroll: true });
	}
	ui.order = order;
	// Per-row state that is not part of the signature.
	for (const el of tbody.querySelectorAll("tr.vrow")) {
		const n = el.dataset.id, sel = ui.selected.has(n);
		// (is-cursor / is-open, not "cursor": Intersect already has a .cursor class, the blinking caret of the chat)
		el.classList.toggle("is-cursor", ui.cursor === n); el.classList.toggle("is-open", ui.open === n);
		el.setAttribute("aria-selected", sel ? "true" : "false"); el.tabIndex = ui.cursor === n ? 0 : -1;
		const box = el.querySelector("input"); if (box.checked !== sel) box.checked = sel;
	}
	for (const th of $$("#tab-fleet thead th[aria-sort]")) {
		const k = th.querySelector(".th-btn").dataset.sort, on = fv.sort === k;
		th.setAttribute("aria-sort", on ? (fv.dir === 1 ? "ascending" : "descending") : "none");
		th.querySelector(".arr").textContent = on ? (fv.dir === 1 ? "↑" : "↓") : "";
	}
	const shown = order.length;
	const all = $("#fleet-all"); all.checked = shown > 0 && order.every((n) => ui.selected.has(n)); all.indeterminate = !all.checked && order.some((n) => ui.selected.has(n));
	$("#fleet-selbar").hidden = !ui.selected.size;
	$("#fleet-selcount").textContent = `${ui.selected.size} selected`;
	const filtered = shown !== fleet.rows.length;
	$("#fleet-reset").hidden = !(fv.q || fv.issue || fv.power !== "all" || fv.os !== "all" || fv.role !== "all" || fv.policy !== "all");
	const inv = fleet.inventory;
	$("#fleet-updated").textContent = `${filtered ? `${shown} of ` : ""}${plural(fleet.rows.length, "vm")} · inventory ${inv?.generated_at ? `${fmtDate(inv.generated_at).slice(5)} (${ago(inv.generated_at)})` : none?.words ?? "not collected yet"}${inv?.running ? " · collecting now" : inv?.next_run ? ` · next ${fmtDate(inv.next_run).slice(11)}` : ""} · xo ${new Date(fleet.loadedAt).toLocaleTimeString("en-GB")}`;
	paintNote();
	// (Atlas phase 3 Task 5) tell the map and the band's urgent chip that the table's filter or rows may have changed: a notice only
	// (no data in it); they read currentFilterUuids() themselves. Nothing in the table depends on it.
	document.dispatchEvent(new Event("vmh:fleet-view"));
}
/** The callout above the table: the VM list could not be read (model.js vmsError: it stays while that holds, whatever is repainted: fw2 M6),
 *  else why there are no inventory figures, else nothing. Before the first VM list has landed it is shell.js refreshView's. */
function paintNote() {
	const note = $("#fleet-note"), none = inventoryUnread();
	note.hidden = !none && !fleet.vmsError;
	if (note.hidden) return;
	note.className = `callout ${fleet.vmsError ? "error" : "note"} inv-note`;
	if (fleet.vmsError) note.replaceChildren(h("span", { class: "label", text: "error" }), h("div", { text: `Could not load the VM list: ${fleet.vmsError}` }));
	else note.replaceChildren(h("span", { class: "label", text: "inventory" }), h("div", { text: fleet.error ? `The inventory did not load (${fleet.error}). Power, address and tags still come from Xen Orchestra; the counters and the patch and unit columns show — until it does.` : "No inventory yet: the counters and the patch and unit columns show — until the broker's first collection (every 6 h)." }));
}

// ---- selection and cursor ----------------------------------------------------------------------------------------
/** Tick or untick one guest (by identity). */
function toggleSelect(id, on) { if (on ?? !ui.selected.has(id)) ui.selected.add(id); else ui.selected.delete(id); paint(); }
function selectAllShown(on) { for (const n of ui.order) { if (on) ui.selected.add(n); else ui.selected.delete(n); } paint(); }
/** Put the keyboard cursor on a guest (by identity), and the focus on its row when `focus`. */
function setCursor(id, focus) {
	ui.cursor = id; paint();
	const el = ui.rowEls.get(`v:${id}`);
	if (el && focus) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: "nearest" }); }
}
/** Move the keyboard cursor by `delta` rows (0: onto the current or first row). */
function moveCursor(delta) {
	if (!ui.order.length) return;
	const i = ui.order.indexOf(ui.cursor);
	const next = i < 0 ? 0 : Math.max(0, Math.min(ui.order.length - 1, i + delta));
	setCursor(ui.order[next], true);
}
function tableKeys(ev) { if (fleetKey(ev)) { ev.preventDefault(); ev.stopPropagation(); } }
/** Keyboard handling for the fleet tab; returns true when the key was used. Called by app.js for page-level keys and
 *  by the table itself. A key with ⌘, Ctrl or Alt is never the fleet's: it passes through untouched (not used, not stopped), so
 *  ⌘K / Ctrl-K on a focused row still reaches shell.js and opens the command palette (Atlas Task 6, fix round 1: "k" is cursor up). */
export function fleetKey(ev) {
	if (ev.metaKey || ev.ctrlKey || ev.altKey) return false;
	const inTable = Boolean(ev.target.closest?.("#fleet-body"));
	// Fix round 1: Enter and Space on a control inside the table (a group's collapse button, a row's checkbox) belong to that
	// control, not to the cursor row (Enter opened the cursor's guest and Space ticked it instead of collapsing the group).
	if ((ev.key === "Enter" || ev.key === " ") && inTable && ev.target.closest?.("button, input, select, a")) return false;
	switch (ev.key) {
		case "j": moveCursor(1); return true;
		case "k": moveCursor(-1); return true;
		case "ArrowDown": if (!inTable) return false; moveCursor(1); return true;
		case "ArrowUp": if (!inTable) return false; moveCursor(-1); return true;
		case "Home": if (!inTable) return false; setCursor(ui.order[0], true); return true;
		case "End": if (!inTable) return false; setCursor(ui.order.at(-1), true); return true;
		// Enter only from the table or the bare page: elsewhere it belongs to the focused element (a <summary>, a link).
		// Task 16: Enter opens the cursor row's OWN guest, by uuid ({ uuid, name }), never by its name (another guest may share it).
		case "Enter": {
			if (!ui.cursor || !(inTable || ev.target === document.body)) return false;
			const r = fleet.byId.get(ui.cursor);
			if (r) hooks.openInspector({ uuid: typeof r.uuid === "string" ? r.uuid : null, name: r.name });
			return true;
		}
		case "x": case " ": if (!ui.cursor || (ev.key === " " && !inTable)) return false; toggleSelect(ui.cursor); return true;
		case "/": $("#fleet-q")?.focus(); $("#fleet-q")?.select(); return true;
		default: return false;
	}
}
/** Type `q` into the fleet search (Atlas Task 13: an agent entry's "find <name>" button). The view state (kept like a typed
 *  search), the field and the table follow; nothing is selected, ticked or opened, and the cursor stays where it was. */
export function searchFleet(q) {
	fv.q = String(q ?? "").slice(0, 199); // (validView keeps a stored search under 200 characters)
	saveView();
	const f = $("#fleet-q"); if (f) f.value = fv.q;
	if (ui.built) paint();
}
/** The inspector tells the table which guest is open, by identity (model.js guestId; null: none): the row is highlighted and the
 *  cursor follows it. `source`: the selection's (core.js selection.set), which decides whether the page may scroll (showInTable).
 *  (final review E5, TRI-13: this comment had drifted above searchFleet.) */
export function setOpen(id, source = "") {
	ui.open = id; if (id) ui.cursor = id; paint();
	if (id) showInTable(ui.rowEls.get(`v:${id}`), source);
}
/**
 * (R14-1, Codex 014-01) Bring a row into view: inside the table's OWN scroller always, by scrolling the PAGE only when that takes no map
 * away. In a narrow window (200 % zoom) the table does not scroll by itself, the page does: selecting a guest on the map moved the map's
 * toolbar, the urgent chip and the top of the open card out of the window (by about 146 px). But a guest stepped to with [ and ] must stay
 * in the window too (fix round 1, finding 3). So the page never scrolls for a choice made ON the map or in its list, nor for any other
 * while the map's top edge is in the window (the row is marked as open, a scroll away); it does in the Fleet view, with the band
 * collapsed, and once the owner has scrolled down past the map's top to the table.
 * @param {HTMLElement | undefined} el  the row (nothing while it is filtered out or the table is hidden)
 * @param {string} source  where the selection came from ("scene" and "list": the map and its list; "rename": a read, not
 *   a choice, so it moves the page no more than they do)
 */
function showInTable(el, source) {
	const sc = $("#fleet-scroll");
	if (!el || !sc || !el.isConnected || !el.getClientRects().length) return;
	const map = $("#tab-3d"), m = map && !map.hidden ? map.getBoundingClientRect() : null, mapHere = Boolean(m && m.top >= 0 && m.top < window.innerHeight);
	if (!["scene", "list", "rename"].includes(source) && !mapHere) el.scrollIntoView({ block: "nearest" });
	if (sc.scrollHeight <= sc.clientHeight) return;
	const r = el.getBoundingClientRect(), v = sc.getBoundingClientRect(), head = sc.querySelector("thead")?.getBoundingClientRect().height ?? 0;
	const top = v.top + sc.clientTop + head, bottom = v.top + sc.clientTop + sc.clientHeight;
	if (r.top < top) sc.scrollTop -= top - r.top;
	else if (r.bottom > bottom) sc.scrollTop += Math.min(r.bottom - bottom, r.top - top);
}
/** Has the fleet table been built (skeleton and at least one paint)? */
export const fleetReady = () => ui.built && fleet.loadedAt > 0;
/** Pre-004 R4b: did a repaint just hand a vanished row's focus to the search (within the last 2 s)? Read once: it resets. */
export function tookRowFocus() { const t = ui.lostRowFocusAt ?? -Infinity; ui.lostRowFocusAt = null; return performance.now() - t < 2000; }
export function focusCursorRow() { if (ui.cursor) ui.rowEls.get(`v:${ui.cursor}`)?.focus({ preventScroll: true }); }

/** Load the data and paint. Keeps the scroll position of the table (the reconcile keeps nodes; this is a guard for
 *  the rare full rebuild). */
/** The scheduler's availability job (app.js, every 5 minutes while the fleet model is wanted): re-read the figures and repaint the
 *  table in place if it is built. */
export async function refreshAvailability() {
	if (!availDue()) return; // read by a paint within the last 5 minutes (ruling T4-c)
	await loadAvailability();
	if (ui.built && fleet.loadedAt) paint();
}
export async function renderFleet() {
	const body = $("#tab-fleet");
	if (!ui.built) { buildSkeleton(body); ui.stale = true; } // (nothing painted yet)
	// The availability figures come beside the VM list; a failure there never fails the fleet (the column shows "—"). Ruling T4-c:
	// read at most once every 5 minutes, however often the view switches (availDue); the scheduler's 5-minute job keeps them current.
	const figures = availDue();
	await Promise.all([loadFleet(), figures ? loadAvailability() : null]);
	// (R14-3) The read's own notice ("vmh:fleet", below) has painted a table on show already: paint again only for new availability figures,
	// or when that notice found the table hidden (the Inspector's prev and next walk the painted order) or not yet built.
	if (figures || ui.stale) repaint();
}
/** Paint from the fleet model as it stands: guests that have left are forgotten first, and the table's scroll is kept. No request. */
function repaint() {
	const sc = $("#fleet-scroll"), top = sc.scrollTop;
	// Forget ticks, the cursor and the open row of guests that no longer exist (by identity: a guest rebuilt under the same name is
	// a new uuid and inherits none of them; Task 16), and the row elements kept for them.
	for (const id of [...ui.selected]) if (!fleet.byId.has(id)) ui.selected.delete(id);
	if (ui.cursor && !fleet.byId.has(ui.cursor)) ui.cursor = null;
	if (ui.open && !fleet.byId.has(ui.open)) ui.open = null;
	for (const k of [...ui.rowEls.keys()]) if (k.startsWith("v:") && !fleet.byId.has(k.slice(2))) ui.rowEls.delete(k);
	paint();
	sc.scrollTop = top;
}
/**
 * (R14-3, Codex 014-03) The table follows EVERY fleet read that lands, whoever asked for it. The scene reads the model itself (its first
 * draw, "vmh:refresh", a model older than 150 s), and so do the network view and an opened guest; the strip and the rows used to wait for
 * the next fleet job (60 s), so the map named two unreachable guests under a strip that said one. On "vmh:fleet" (model.js, a good read
 * only) a table on show repaints from the model, in place; a hidden one (another view, the map at full height) paints nothing and is
 * marked stale, and shell.js calls fleetShown as it comes back, before any new read. No loop: the paint tells the map ("vmh:fleet-view"),
 * which re-applies its focus and reads nothing.
 */
if (typeof document !== "undefined") document.addEventListener("vmh:fleet", () => { ui.stale = true; fleetShown(); }); // (not in Node: the units import this module)
// (fw2 M6) a read by anyone that failed: the callout above the table says it at once (shell.js writes it only for the table's own draw)
if (typeof document !== "undefined") document.addEventListener("vmh:fleet-failed", () => { if (ui.built && fleet.loadedAt) paintNote(); });
/** The table may have come on show (shell.js applySections): paint it now if a read landed while it was hidden (never before the first). */
export function fleetShown() { if (ui.built && ui.stale && fleet.loadedAt && !$("#tab-fleet").hidden) repaint(); }
