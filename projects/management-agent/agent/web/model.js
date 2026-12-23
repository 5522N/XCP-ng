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

import { view, ageS, hooks, READ_TIMEOUT_MS } from "./core.js";

// byUuid (Atlas Task 2 fix round 1): the workspace selection is keyed by uuid, so a guest renamed in Xen Orchestra is still
// found (and followed) by its uuid. byId (Atlas Task 16): every row by its identity, guestId() below (the fleet's row keys, ticks,
// cursor and open row, the inspector's prev/next). byName maps a name to ONE row (the last read with it, so a shared name hides a
// guest): it serves only names typed or shown (search, richtext's "find <name>", which select nothing: ruling 001-01). Anything
// that selects or opens from a bare name goes through resolveName(), which answers only for a name exactly one guest carries.
// vmsError (Atlas Task 24, ruling R5-B): the latest VM-list read FAILED (its message), null once one answers. `error` is the INVENTORY's
// error only; the composer needs to know whether its guest chips were judged against the latest answer, so a read that fails after
// a good one leaves the rows (the last good answer) but sets vmsError, and the "vmh:fleet-failed" event says so.
export const fleet = { rows: [], byName: new Map(), byUuid: new Map(), byId: new Map(), networks: [], inventory: null, loadedAt: 0, error: null, vmsError: null };

/** A guest's identity in the console (Atlas Task 16, Codex 003-02): its uuid. A row the model has no uuid for (Xen Orchestra gives
 *  every VM one; this is a guard, not a known case) is "name:<name>", as the scene's sceneId: two such rows sharing a name would
 *  share an identity, which is the accepted limit of that guard. Pure. */
/**
 * (Atlas phase 3 final fix wave item 7, Codex 010-02) A network interface's ONE identifier in the console: the device number Xen
 * Orchestra reports for the VIF, as "nic 0", "nic 3" (never device + 1, never a position), or "nic ?" when the number is missing or not
 * a whole number >= 0. The Inspector and the map's pulled-lane note both use it, so "nic 1" means the same interface in both.
 * @param {unknown} device  the VIF's device as answered (a number, or a numeric string)
 */
export function nicId(device) {
	const ok = (typeof device === "number" || (typeof device === "string" && device.trim() !== "")) && Number.isInteger(Number(device)) && Number(device) >= 0;
	return ok ? `nic ${Number(device)}` : "nic ?";
}
export const guestId = (r) => (typeof r?.uuid === "string" && r.uuid ? r.uuid : `name:${r?.name}`);

/**
 * Resolve a bare name to ONE guest (Atlas Task 16; spec §12 001-01 "find, not identity"). Used only where nothing but a name is
 * known (the mock-up's &vm=, a selection without a uuid); never where a uuid is known (a uuid that no longer resolves fails closed:
 * "removed / not found", final review B1). → { row, count, why }: the row when exactly one guest of `rows` carries the name (why
 * null); otherwise row null, count the number of guests carrying it, and why in words: "2 guests named web-01" or "no guest named
 * web-09", for the notice line or the inspector. Pure over its inputs (defaults to the fleet model's rows).
 */
export function resolveName(name, rows = fleet.rows) {
	const n = typeof name === "string" ? name : "";
	const hits = n ? rows.filter((r) => r?.name === n) : [];
	if (hits.length === 1) return { row: hits[0], count: 1, why: null };
	return { row: null, count: hits.length, why: hits.length ? `${hits.length} guests named ${n}` : `no guest named ${n || "(none)"}` };
}

/** Issue keys, in the order of the compliance strip. `label` is the strip's text, `hint` its tooltip. A VM counts
 *  once per issue, so the strip's figures are VM counts, worked out here so that they match the filter exactly. The
 *  broker's summary fields are VM counts too, but from CURRENT collections only (a last_ok copy is not counted), so
 *  they can be lower; they are shown in the tooltips. */
export const ISSUES = {
	attention: { label: "attention", hint: "VMs with at least one of the issues to the right, or a failed monthly patch" },
	security: { label: "security", hint: "VMs with security updates waiting" },
	reboot: { label: "reboot", hint: "VMs that need a reboot to finish an update" },
	kernel: { label: "kernel", hint: "VMs running an older kernel than the one installed" },
	watched: { label: "units down", hint: "VMs where a watched unit (remediation.json) is not active (a unit whose state was not read is not counted)" },
	unreachable: { label: "unreachable", hint: "VMs the last inventory could not reach or read" },
	stale: { label: "stale", hint: "VMs whose inventory is older than 7 h, or only an older good collection is left (skipped VMs are not counted)" },
};
/** Map an issue key to the inventory summary field whose total goes in the strip's tooltip. */
const SUMMARY_FIELD = { security: "security_updates", reboot: "reboot_pending", kernel: "kernel_behind", watched: "watched_down", unreachable: "unreachable" };
export const SUMMARY_NOTE = "broker summary, current collections only";
export const summaryTotal = (key) => (SUMMARY_FIELD[key] && fleet.inventory?.summary ? fleet.inventory.summary[SUMMARY_FIELD[key]] : null);

const tagVal = (tags, prefix) => tags.find((t) => t.startsWith(prefix))?.slice(prefix.length) ?? null;

/**
 * Why there are no inventory figures at all, or null when there are: the read failed ("not read"), or the broker has never collected ("not
 * collected yet"). The ONE rule for the whole console (R14 fix round 1, R14-5): the table, the map and the Inspector say these words
 * instead of a zero or "no issue", which would read as "all is well". Null before the first VM list has landed: nothing is drawn yet.
 * (A one-guest refresh before the first full collection leaves guests without a generated_at: those figures are real.)
 * Before its first collection the broker lists every guest as skipped, with nothing behind it (fw2 M3): that is "not collected yet" too.
 * @returns {{ words: string, why: string } | null}
 */
export const inventoryUnread = () => (fleet.loadedAt ? unreadOf(fleet.error, fleet.inventory) : null);
export function unreadOf(error, inventory) {
	if (error) return { words: "not read", why: `The inventory did not load (${error})` };
	if (!inventory || (!inventory.generated_at && (inventory.vms ?? []).every((e) => e.status === "skipped" && !e.last_ok))) return { words: "not collected yet", why: "Not collected yet: the broker's inventory runs every 6 h" };
	return null;
}
/** The statement every view makes of it, `u` being inventoryUnread's answer (the map and its panels, the collapsed strip, the network view). */
export const unreadStatement = (u) => `inventory ${u.words} · guest faults unknown`;
/** Is a row's policy only a guess? With no inventory at all buildRow works it out from the tags; a tag that names it is a fact, "auto" for
 *  want of one is not (the owner's list may say manual). */
export const policyGuess = (r) => Boolean(r.unread) && !r.sandbox && !r.tags.includes("no-auto-patch");

/** Build one row from an XO VM and its inventory entry (or undefined). Pure: easy to reason about and to test. `unread`: inventoryUnread's
 *  words when the whole inventory was not read, else null (a guest the inventory really has no entry for is not "unread"). */
export function buildRow(v, inv, unread = null) {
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
	// The broker's "unknown" (its unit listing was not read whole) is not a state: the unit is neither down nor well. It stays on the row
	// as not read, and every view says so (the broker's own watched_down leaves it out as well).
	const watchedUnread = watched.filter((u) => u.active === "unknown");
	const watchedDown = watched.filter((u) => u.active !== "active" && u.active !== "unknown");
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
		name: v.name, uuid: v.uuid, vm: v, inv: inv ?? null, eff, fromLastOk, unread: inv ? null : unread,
		// Atlas Task 17: the guest's role as the agent's vms view established it (its address equals the site's Xen Orchestra or
		// sandbox gateway address; the addresses themselves never reach web/). Only the two words pass; anything else is null.
		role: v.role === "xo" || v.role === "gateway" ? v.role : null,
		kind, policy, sandbox, running, power: v.power_state, ip: v.ip ?? null,
		networks: v.networks ?? [], owner: tagVal(tags, "owner:"), tags,
		os: osName, osShort: shortOs(osName, kind), vcpus: v.vcpus ?? null, memGib: v.memory_gib ?? null, upS,
		pending: p?.pending ?? null, security: p?.security ?? null, rebootNeeded, kernelBehind: eff?.os?.kernel_current === false,
		monthly: p?.monthly ?? null, watched, watchedDown, watchedUnread, failedUnits, issues,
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

/**
 * Which inventory entry is a guest's: a function from an XO VM to its entry, or undefined.
 * Task 16: an entry WITH a uuid joins only its own guest: a guest destroyed and rebuilt under the same name must not inherit the old guest's
 * entry by name. Only an entry without a uuid joins by name, and then only a name one guest carries.
 * (fw2 M1) After a rename the broker, which keeps its store by name, answers with two entries of one uuid for a time: the one under XO's
 * current name is the guest's now, and with none under it the one collected last.
 */
export function joinInventory(vms, inventory) {
	const byUuid = new Map(), byName = new Map(), names = new Map(), nameOf = new Map(vms.map((v) => [v.uuid, v.name]));
	for (const v of vms) names.set(v.name, (names.get(v.name) ?? 0) + 1);
	const rank = (e) => [e.vm === nameOf.get(e.uuid) ? 1 : 0, Date.parse(e.collected_at ?? "") || 0];
	for (const e of inventory?.vms ?? []) {
		if (!e.uuid) { byName.set(e.vm, e); continue; }
		const old = byUuid.get(e.uuid), [n, t] = rank(e), [n0, t0] = old ? rank(old) : [-1, 0];
		if (n > n0 || (n === n0 && t > t0)) byUuid.set(e.uuid, e);
	}
	return (v) => byUuid.get(v.uuid) ?? (names.get(v.name) === 1 ? byName.get(v.name) : undefined);
}

/** Load (or reload) the fleet. A failing inventory route leaves rows without inventory; a failing VM list throws.
 *  Atlas Task 4: callers that ask while a load is in flight share it (the table, the scene and the inspector often ask in the same
 *  moment): one set of reads, one answer. */
let inflight = null;
export function loadFleet() {
	// Task 24: a failed read is recorded (vmsError) and announced ("vmh:fleet-failed", never "vmh:fleet", which every listener takes
	// as a new answer), then still rejects for its callers, as before.
	inflight ??= readFleet().catch((e) => {
		fleet.vmsError = String(e?.message ?? e ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200) || "failed"; // (never empty: it is read as a flag)
		if (typeof document !== "undefined") document.dispatchEvent(new Event("vmh:fleet-failed"));
		throw e;
	}).finally(() => { inflight = null; });
	return inflight;
}
async function readFleet() {
	const R = { timeoutMs: READ_TIMEOUT_MS }; // (C1/ST-5: the fleet job's reads end if the agent hangs)
	const [vms, inventory, networks] = await Promise.all([view("vms", "", R), view("inventory", "", R).catch((e) => ({ error: e.message })), view("networks", "", R).catch(() => fleet.networks)]);
	fleet.inventory = inventory?.error ? null : inventory;
	fleet.error = inventory?.error ?? null;
	fleet.networks = networks;
	const unread = unreadOf(fleet.error, fleet.inventory)?.words ?? null;
	const entryOf = joinInventory(vms, fleet.inventory);
	const rows = vms.map((v) => buildRow(v, unread ? undefined : entryOf(v), unread)); // (never collected: the broker's empty entries say nothing of a guest)
	fleet.rows = rows;
	// (R16) the last read whose inventory was good, for "last known urgent" (scene3d-focus.js lastKnownUrgent), with the faults still known after
	// it (knownFaults, through hooks: that module comes after this one): this page's memory only
	if (!unread) fleet.lastGood = { rows, generated_at: inventory?.generated_at ?? null, faults: hooks.knownFaults?.(rows, fleet.lastGood?.faults) };
	fleet.byName = new Map(fleet.rows.map((r) => [r.name, r]));
	fleet.byUuid = new Map(fleet.rows.filter((r) => r.uuid).map((r) => [r.uuid, r]));
	fleet.byId = new Map(fleet.rows.map((r) => [guestId(r), r]));
	fleet.loadedAt = Date.now();
	fleet.vmsError = null; // (Task 24: the latest read answered)
	// Atlas Task 13: say that the names changed (chat.js removes "find <name>" buttons whose name has gone). Only here, when a
	// read lands: nothing at import (units tests import the console's pure modules in Node).
	if (typeof document !== "undefined") document.dispatchEvent(new Event("vmh:fleet"));
	return fleet;
}
