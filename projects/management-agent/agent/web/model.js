// model.js: the console's one model of the VM fleet (phase 9), shared by the fleet table, the inspector and the
// network tab.
//
// Sources: /api/view/vms (XO: power, address, networks, tags, kernel, up_since, guest_agent), /api/view/inventory (the
// broker's 6-hourly inventory: patch level, units, processes, ports; P9-CONTRACT.md "InventoryVm") and
// /api/view/networks. They are joined per VM by uuid (then by name) into a "row": the XO facts, the inventory entry,
// the EFFECTIVE inventory (the entry itself, or its last good collection `last_ok` when the latest attempt failed) and
// the list of issues that drive the compliance strip, the filters and the row markers.
//
// The inventory can be missing entirely (broker not upgraded yet, first collection not run): every reader copes with
// row.inv === null and shows "not collected" rather than failing.

import { view, ageS, READ_TIMEOUT_MS } from "./core.js";

// byUuid (Atlas Task 2 fix round 1): the workspace selection is keyed by uuid, so a guest renamed in Xen Orchestra is still
// found (and followed) by its uuid; byName serves names typed or shown (search, chips, the mock-up's &vm=).
export const fleet = { rows: [], byName: new Map(), byUuid: new Map(), networks: [], inventory: null, loadedAt: 0, error: null };

/** Issue keys, in the order of the compliance strip. `label` is the strip's text, `hint` its tooltip. A VM counts
 *  once per issue, so the strip's figures are VM counts, worked out here so that they match the filter exactly. The
 *  broker's summary fields are VM counts too, but from CURRENT collections only (a last_ok copy is not counted), so
 *  they can be lower; they are shown in the tooltips. */
export const ISSUES = {
	attention: { label: "attention", hint: "VMs with at least one of the issues to the right, or a failed monthly patch" },
	security: { label: "security", hint: "VMs with security updates waiting" },
	reboot: { label: "reboot", hint: "VMs that need a reboot to finish an update" },
	kernel: { label: "kernel", hint: "VMs running an older kernel than the one installed" },
	watched: { label: "units down", hint: "VMs where a watched unit (remediation.json) is not active" },
	unreachable: { label: "unreachable", hint: "VMs the last inventory could not reach or read" },
	stale: { label: "stale", hint: "VMs whose inventory is older than 7 h, or only an older good collection is left (skipped VMs are not counted)" },
};
/** Map an issue key to the inventory summary field whose total goes in the strip's tooltip. */
const SUMMARY_FIELD = { security: "security_updates", reboot: "reboot_pending", kernel: "kernel_behind", watched: "watched_down", unreachable: "unreachable" };
export const SUMMARY_NOTE = "broker summary, current collections only";
export const summaryTotal = (key) => (SUMMARY_FIELD[key] && fleet.inventory?.summary ? fleet.inventory.summary[SUMMARY_FIELD[key]] : null);

const tagVal = (tags, prefix) => tags.find((t) => t.startsWith(prefix))?.slice(prefix.length) ?? null;

/** Build one row from an XO VM and its inventory entry (or undefined). Pure: easy to reason about and to test. */
export function buildRow(v, inv) {
	const tags = v.tags ?? [];
	const sandbox = tags.includes("sandbox");
	// The effective inventory: the latest entry when it holds data (ok, incomplete), else its last good collection, else
	// null (skipped, unreachable or failed with nothing collected before: there are no figures to show, and the readers
	// say why from inv.status / skipped_why / detail instead of showing "?" everywhere).
	const eff = !inv ? null : inv.status === "ok" || inv.status === "incomplete" ? inv : inv.last_ok ?? null;
	const fromLastOk = Boolean(inv && eff && eff !== inv);
	const kind = inv?.kind ?? (/windows/i.test(`${v.os ?? ""} ${tagVal(tags, "os:") ?? ""}`) ? "windows" : "linux");
	const policy = inv?.policy ?? (sandbox ? "sandbox" : tags.includes("no-auto-patch") ? "no-auto-patch" : "auto");
	const running = v.power_state === "Running";
	const p = eff?.patch ?? null;
	const watched = eff?.units?.watched ?? [];
	const watchedDown = watched.filter((u) => u.active !== "active");
	const failedUnits = eff?.units?.failed ?? [];
	const rebootNeeded = p?.reboot_needed === true || eff?.windows?.reboot_pending === true;
	const issues = [];
	if (inv && (p?.security ?? 0) > 0) issues.push("security");
	if (inv && rebootNeeded) issues.push("reboot");
	if (inv && eff?.os?.kernel_current === false) issues.push("kernel");
	if (inv && watchedDown.length) issues.push("watched");
	if (inv && (inv.status === "unreachable" || inv.status === "failed")) issues.push("unreachable");
	// Stale: old data for a VM that COULD be collected. A skipped VM (halted, sandbox) is never stale; its last good
	// figures are shown marked "skipped" instead, so the strip and the rows agree.
	if (inv && inv.status !== "skipped" && (inv.stale || fromLastOk)) issues.push("stale");
	const monthlyFailed = p?.monthly?.result === "failed";
	// "needs attention": any real problem; staleness alone is not one (it says the data is old, not that the VM is bad).
	if (issues.some((k) => k !== "stale") || monthlyFailed || failedUnits.length) issues.unshift("attention");
	// Uptime: XO's up_since (contract field, phase 9) first, else the inventory's uptime at collection time.
	const upS = v.up_since ? ageS(v.up_since) : running && typeof eff?.uptime_s === "number" ? eff.uptime_s + (ageS(eff.collected_at) ?? 0) : null;
	const osName = eff?.os?.pretty ?? (v.distro ? `${v.distro}` : null) ?? v.os ?? tagVal(tags, "os:");
	return {
		name: v.name, uuid: v.uuid, vm: v, inv: inv ?? null, eff, fromLastOk,
		kind, policy, sandbox, running, power: v.power_state, ip: v.ip ?? null,
		networks: v.networks ?? [], owner: tagVal(tags, "owner:"), tags,
		os: osName, osShort: shortOs(osName, kind), vcpus: v.vcpus ?? null, memGib: v.memory_gib ?? null, upS,
		pending: p?.pending ?? null, security: p?.security ?? null, rebootNeeded, kernelBehind: eff?.os?.kernel_current === false,
		monthly: p?.monthly ?? null, watched, watchedDown, failedUnits, issues,
	};
}

/** "Rocky Linux 10.1 (Red Quartz)" → "rocky 10.1"; "Microsoft Windows Server 2022 Standard" → "win 2022". */
export function shortOs(pretty, kind) {
	if (!pretty) return kind === "windows" ? "windows" : "—";
	const s = String(pretty);
	if (/windows/i.test(s)) { const y = s.match(/20\d\d|\b1[01]\b/); return `win ${y ? y[0] : ""}`.trim(); }
	if (/red hat/i.test(s)) { const v = s.match(/[0-9][0-9.]*/); return `rhel${v ? ` ${v[0]}` : ""}`; }
	const m = s.match(/^([A-Za-z]+)[^0-9]*([0-9][0-9.]*)?/);
	return m ? `${m[1].toLowerCase()}${m[2] ? ` ${m[2]}` : ""}` : s.slice(0, 14);
}

/** Load (or reload) the fleet. A failing inventory route leaves rows without inventory; a failing VM list throws.
 *  Atlas Task 4: callers that ask while a load is in flight share it (the table, the scene and the inspector often ask in the same
 *  moment): one set of reads, one answer. */
let inflight = null;
export function loadFleet() {
	inflight ??= readFleet().finally(() => { inflight = null; });
	return inflight;
}
async function readFleet() {
	const R = { timeoutMs: READ_TIMEOUT_MS }; // (C1/ST-5: the fleet job's reads end if the agent hangs)
	const [vms, inventory, networks] = await Promise.all([view("vms", "", R), view("inventory", "", R).catch((e) => ({ error: e.message })), view("networks", "", R).catch(() => fleet.networks)]);
	const invByUuid = new Map(), invByName = new Map();
	for (const e of inventory?.vms ?? []) { if (e.uuid) invByUuid.set(e.uuid, e); invByName.set(e.vm, e); }
	fleet.inventory = inventory?.error ? null : inventory;
	fleet.error = inventory?.error ?? null;
	fleet.networks = networks;
	fleet.rows = vms.map((v) => buildRow(v, invByUuid.get(v.uuid) ?? invByName.get(v.name)));
	fleet.byName = new Map(fleet.rows.map((r) => [r.name, r]));
	fleet.byUuid = new Map(fleet.rows.filter((r) => r.uuid).map((r) => [r.uuid, r]));
	fleet.loadedAt = Date.now();
	// Atlas Task 13: say that the names changed (chat.js removes "find <name>" buttons whose name has gone). Only here, when a
	// read lands: nothing at import (units tests import the console's pure modules in Node).
	if (typeof document !== "undefined") document.dispatchEvent(new Event("vmh:fleet"));
	return fleet;
}
