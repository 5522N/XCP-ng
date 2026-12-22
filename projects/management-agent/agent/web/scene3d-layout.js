// scene3d-layout.js: the 3D tab's LAYOUT (phase 9), a pure function from the console's model to positions. No DOM, no
// three.js: the graphics module (scene3d-gfx.js) draws what this returns, and web-dev/scene3d-layout-test.mjs checks it
// in Node (5 to 60 VMs, no overlaps, gateway and Xen Orchestra only from the agent's role field, stable order). Since Atlas
// Task 17 it also holds the scene's pure flow rules (netFlows, jobFlows) and the stats cache prune, so Node can check them.
//
// The picture, seen from above (x to the right, z towards the viewer):
//
//     [Mac: agent · broker]          [HOST tower]     [SR] [backups]
//                                         |  spine (the host's virtual switch)
//     lane 1  management · lan  ==========+==========  uplink ▸ (physical interface)
//              vm  vm  vm  vm             |             vm  vm  vm
//     lane 2  storage           ==========+==========  uplink ▸
//     lane 3  private           ==========+==========
//                                                   [gateway]   (the gate row)
//     ┌ fence ───────────────────────────────── gate ┐
//     │ lane 4  sandbox (agents-…)  ====================  sbx  sbx │
//     └──────────────────────────────────────────────┘
//
// Rules (all derived from data, never from a VM's name; Atlas Task 17, Codex 003-03: a role only from evidence):
// - A network is a lane. Lanes are ordered: management first, then networks on a physical interface, private networks,
//   and sandbox networks (agents-<owner>, the rule netmap.js uses) last, behind a fence. The host's internal network
//   (bridge "xenapi") is not drawn, as in the network tab.
// - A VM sits on its PRIMARY lane (its lowest device number among drawn lanes) and links to every other lane it is on
//   (multi-homed VMs bridge lanes). VMs on no drawn network go to a "no network" lane.
// - Roles come ONLY from the row's `role` (model.js), which the agent's vms view sets when a guest's address equals the
//   site's Xen Orchestra address ("xo") or the sandbox gateway's ("gateway"), as the broker identifies XO. Never from an
//   inventory policy ("manual" also covers every Debian or Ubuntu guest), an OS, a name or network membership (a guest on a
//   sandbox network and another one is not thereby a gateway). A sandbox never takes a role (its address is guest-written).
// - The sandbox GATEWAY (role "gateway") is taken out of its lane and stands in the "gate row" just before the fence, at
//   the fence's gate, but ONLY while a sandbox network exists (Task 17 fix round 1): with none (agent-gw idle) there is no
//   fence and no gate, so it stays on its primary lane like any guest, still marked gateway (`gate: false`).
// - Xen Orchestra is the ONE guest with role "xo"; if none is (or more than one claims it, which proves nothing), the layout
//   says so (xo.derived = false) and the scene draws Xen Orchestra as its own component next to the host.
// - Lanes grow to as many rows as they need: at most MAX_PER_ROW VMs per row, split half to the left of the spine and
//   half to the right, alphabetical left to right. All lanes share one width so they stack neatly.
//
// Units are scene units (about a metre); y is up. Every position is the centre of the object's footprint on the floor.

import { guestId, nicId } from "./model.js";
import { TOWER } from "./scene3d-host.js";

/** The scene key of a VM: model.js's guestId, the ONE identity rule (Atlas Task 17, Task 16 review minor 5): its uuid (two VMs
 *  may share a NAME, never a uuid), or "name:<name>" when no string uuid is known. Being the same function, the stats cache
 *  (keyed by sceneId) and the fleet (keyed by guestId) can never disagree. */
export const sceneId = guestId;

/** Drop the cached figures of guests that left the fleet (Task 17): keep a key only when one of `rows` has it as its sceneId,
 *  so a current guest's figures are never deleted whatever its uuid looks like. Changes `cache` in place; returns it. */
export function pruneStats(cache, rows) {
	const keep = new Set(rows.map((r) => sceneId(r)));
	for (const k of [...cache.keys()]) if (!keep.has(k)) cache.delete(k);
	return cache;
}

// ---- the vm-stats read state, per guest (Atlas phase 3 fix wave re-review N5) ----------------------------------------------------
/**
 * A fresh read state. `fails`: each guest (scene identity) whose LAST vm-stats read failed, with the time its failure began (kept until
 * one of its reads works). `run`: the guests whose reads failed since the last read that worked (any guest's), and `runSince` the time
 * that run began: one guest in it is that guest's trouble; two different guests (or the only guest there is) mean the reads are failing.
 * @returns {{ fails: Map<string, number>, run: Set<string>, runSince: number|null }}
 */
export const statsReads = () => ({ fails: new Map(), run: new Set(), runSince: null });
/**
 * Record one guest's read. A read that worked clears that guest's failure AND the run (the route answers); a failed one records the
 * guest's failure (its first time kept) and adds it to the run. Changes `t` in place; returns it.
 * @param t    statsReads()
 * @param sid  the guest's scene identity
 * @param ok   whether the read worked (an empty answer counts: it is kept as a `none` sample)
 * @param now  ms
 */
export function noteStatsRead(t, sid, ok, now) {
	if (ok) { t.fails.delete(sid); t.run.clear(); t.runSince = null; return t; }
	if (!t.fails.has(sid)) t.fails.set(sid, now);
	t.run.add(sid); t.runSince ??= now;
	return t;
}
/** Are the vm-stats reads failing as such (not one guest's alone)? The reads of two different guests failed since the last read that
 *  worked, or of the only guest on screen (`onScreen`: the round robin's length). */
export const readsFailing = (t, onScreen) => t.run.size >= Math.min(2, Math.max(1, onScreen || 1));
/**
 * Does a guest with no sample in force say "not read" (blockState's opts.notRead, which applies only when no sample is in force)? Yes
 * when its own last read failed. Never when its last read SUCCEEDED with no figures (a `none` record: "no sample HH:MM"). Otherwise yes
 * while the reads are failing as such: the round cannot read a guest it has not reached again either.
 * @param t         statsReads()
 * @param sid       the guest's scene identity
 * @param sample    its cached sample (S.stats), or null
 * @param onScreen  the round robin's length
 */
export function statsNotRead(t, sid, sample, onScreen) {
	if (t.fails.has(sid)) return true;
	if (sample?.none) return false;
	return readsFailing(t, onScreen);
}
/** Drop the read state of guests that left the fleet (as pruneStats does for their figures). Changes `t` in place; returns it. */
export function pruneStatsReads(t, rows) {
	const keep = new Set(rows.map((r) => sceneId(r)));
	for (const k of [...t.fails.keys()]) if (!keep.has(k)) t.fails.delete(k);
	for (const k of [...t.run]) if (!keep.has(k)) t.run.delete(k);
	if (!t.run.size) t.runSince = null;
	return t;
}

// ---- flows (Atlas Task 17, Codex 003-03): only what the data establishes --------------------------------------------------
/** Below this rate (MiB/s) a direction counts as no traffic: nothing moves. */
export const NET_MIN_MIB = 0.02;
/** Particles per second for a measured rate: grows with the logarithm of the rate, capped at 9, with NO floor (a rate just over
 *  the threshold gives a sparse trickle, never a fixed minimum that would make a near-idle guest look busy). */
export const netRate = (mib) => Math.min(9, 2.2 * Math.log2(1 + mib * 4));
/**
 * A guest's measured traffic as flows: vm-stats net_tx / net_rx are ALL its virtual interfaces' traffic (to other guests, the
 * jump host, anywhere), so they are drawn as the guest's own send and receive on its link, never as "egress" to the outside.
 * Each direction stands on its OWN figure: a direction whose figure is missing (null: "no sample", the A2 rule), zero or under
 * NET_MIN_MIB gives no flow, so a receive-only guest shows receive alone.
 * @param st { tx, rx } in MiB/s (null = no sample), or null (no fresh figures)
 * @returns [{ dir: "send" | "receive", mib, rate }] (send first)
 */
export function netFlows(st) {
	const out = [];
	for (const [dir, mib] of [["send", st?.tx], ["receive", st?.rx]]) {
		if (typeof mib === "number" && Number.isFinite(mib) && mib > NET_MIN_MIB) out.push({ dir, mib, rate: netRate(mib) });
	}
	return out;
}
/**
 * The job-level flows: the data says THAT a backup, patch or inventory run is going (the backups read, patch-status or the ops
 * lock's patch-run flag, the inventory read's `running`), never which guests it touches, so each is ONE aggregate flow between
 * components and names no guest.
 *   backup:    host → backups (VM disks copied from the host's storage to the backup target; Codex 003-03 "host → vault")
 *   patch:     broker → host (the monthly run is driven from the Mac; the route stops at the host, guests unnamed)
 *   inventory: broker → "fleet" (Atlas Task 21, Codex 004 hypothesis 3: the broker reads the guests over SSH; `running` is one
 *              flag for a whole collection AND for a one-guest refresh, the run skips some guests and finishes others early, and
 *              no per-guest signal exists; so the flow ends at the guests as a whole, the middle of the host's virtual switch
 *              where the lanes meet, never at any one guest, and on a route of its own, not the patch flow's)
 * @param run { backup: boolean, patch: boolean, inventory: boolean }
 * @returns [{ key, kind, route }]
 */
export function jobFlows(run) {
	const out = [];
	if (run?.backup) out.push({ key: "flow:backup", kind: "backup", route: ["hostfront", "vault"] });
	if (run?.patch) out.push({ key: "flow:patch", kind: "patch", route: ["broker", "host"] });
	if (run?.inventory) out.push({ key: "flow:inventory", kind: "inventory", route: ["broker", "fleet"] });
	return out;
}

// ---- samples and their age (Atlas Task 21, Codex 004-04 and builder question 4) ---------------------------------------------
/** A finite number, else null ("no sample": never 0). */
const figure = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
/**
 * One vm-stats answer as the scene keeps it. A figure the answer does not carry (or carries as anything but a finite number)
 * is null, "no sample" (the A2 rule); a measured zero stays 0. An answer with NO usable CPU, send or receive figure (the
 * broker's `{ vm, power_state, note: "not running: no stats" }` for a guest that stopped before the fleet read shows it, or
 * anything else empty) is still a successful read: it is recorded as `none` at that time, REPLACING the guest's earlier figures,
 * so nothing keeps moving on a figure the broker no longer reports. (Before Task 21 such an answer was dropped and the old
 * figures went on driving motion until they aged out.) With `none` the memory figure is dropped too: it says nothing alone.
 * @param s   the answer (any value; a non-object is treated as empty)
 * @param at  the time of the read (ms)
 * @returns { at, cpu, tx, rx, free, none }
 */
export function statsSample(s, at) {
	const o = s && typeof s === "object" ? s : {};
	const cpu = figure(o.cpu_pct_all_vcpus?.last_min_avg), tx = figure(o.net_tx_mib_s?.last_min_avg), rx = figure(o.net_rx_mib_s?.last_min_avg);
	const none = cpu === null && tx === null && rx === null;
	// (Atlas phase 3 Task 2: the disk-write figure too, for the metric chooser; like free memory it says nothing alone, so the `none`
	// rule is unchanged and an empty answer drops it)
	return { at, cpu, tx, rx, free: none ? null : figure(o.memory_free_mib?.last_min_avg), diskw: none ? null : figure(o.disk_write_mib_s?.last_min_avg), none };
}
/** Past this age (ms) a sample's motion is drawn aged (the lead's ruling on question 4; the same 3 minutes as the age words). */
export const STATS_AGED_MS = 180_000;
/**
 * How a guest's measured traffic moves for a sample of this age (ms). Up to 3 minutes: as measured. Past 3 minutes (the vm-stats
 * round can be several minutes long, so the figures may still count): dimmed and slowed, so motion never looks current while its
 * age label may be hidden (labels off, auto by zoom, collisions). Whether it moves at all is the caller's rule (the adaptive
 * limit, and "no sample"); this only says how.
 * @returns { aged, rateK, speedK, fade } factors for the particle rate, their speed and their brightness
 */
export function netMotion(ageMs) {
	return ageMs > STATS_AGED_MS ? { aged: true, rateK: 0.5, speedK: 0.5, fade: 0.4 } : { aged: false, rateK: 1, speedK: 1, fade: 1 };
}

// ---- Atlas phase 3 Task 10 (design P3-7): rate bands, only on MEASURED flows ---------------------------------------------------------
// (R13-4, the owner's decision of 2026-12-22 on Codex 013's advice: the short trails Task 10 drew behind the heads are dropped; the bands
// keep their glyphs, words and speeds)
/**
 * The three rate bands of a measured flow (a guest's vm-stats send or receive figure, MiB/s). Each has its own glyph and word for the
 * legend (never colour alone) and the particles' speed along the path (world units a second). `upTo` is the band's inclusive upper bound; the last band is unbounded. The thresholds and speeds are the BUILDER's
 * values (no measured fleet figures exist to fit them to): a rate under 1 MiB/s is a trickle, up to 10 MiB/s steady work, more is a
 * busy link. A sample past 3 min (Task 21's aged window) gets NO band: it moves dimmed and slowed at Task 21's speed (ruling T10-Q1).
 */
export const RATE_BANDS = Object.freeze([
	Object.freeze({ key: "slow", glyph: "›", word: "slow", upTo: 1, speed: 1.8 }),
	Object.freeze({ key: "steady", glyph: "››", word: "steady", upTo: 10, speed: 3 }),
	Object.freeze({ key: "fast", glyph: "›››", word: "fast", upTo: Infinity, speed: 4.6 }),
]);
/** The band of a measured rate (MiB/s), or null: no band for a missing, non-numeric or non-finite figure, or one at or under the
 *  motion threshold (NET_MIN_MIB: nothing moves there at all). */
export function rateBand(mib) {
	if (typeof mib !== "number" || !Number.isFinite(mib) || mib <= NET_MIN_MIB) return null;
	return RATE_BANDS.find((b) => mib <= b.upTo) ?? null;
}
/**
 * A flow's rate band, or null. Only a MEASURED flow (kind "net") with a sample up to 3 minutes old has one: the job and control flows move
 * at fixed rates that measure nothing, and an aged sample is not current. (R13-4: was flowTrail, which also gave the trail's length.)
 * @param f { kind, mib, aged }
 * @returns {object|null}  a RATE_BANDS entry
 */
export function flowBand(f) {
	return f?.kind === "net" && !f.aged ? rateBand(f.mib) : null;
}

// ---- Atlas phase 3 Task 10: pulling a lane forward -----------------------------------------------------------------------------------
/** How far a pulled lane's tray rises (world units) and how long the rise takes (ms; at once under reduced motion). */
export const LANE_PULL = Object.freeze({ lift: 0.8, ms: 620 });
/**
 * The pulled lane: its key, how far it rises, and the guests STANDING on its tray (placed on it by the layout: their primary lane, or
 * never a gateway standing in the gate row before the fence, which is on no tray). A multi-homed guest whose primary tray is another stays where it is (the lane's
 * focus mode shows it; spatial memory holds). null for a lane the layout does not hold, or none.
 * @returns {{ key: string, lift: number, ms: number, guests: string[] } | null}
 */
export function pulledLane(layout, key) {
	if (typeof key !== "string" || !layout?.lanes?.some((l) => l.key === key)) return null;
	return { key, lift: LANE_PULL.lift, ms: LANE_PULL.ms, guests: (layout.vms ?? []).filter((p) => p.lane === key && !p.gate).map((p) => p.key) };
}
/**
 * The NIC note of a multi-NIC guest: "nic 0 · private / nic 1 · sandbox", one part per NIC in device order, each named by the device
 * number Xen Orchestra REPORTS (model.js nicId, the Inspector's own word: final fix wave item 7, Codex 010-02; it was device + 1), a NIC
 * with no number "nic ?" after the numbered ones (never its position, which could repeat another NIC's number), each with its network's
 * name from data (the NIC's own name, else the networks list's by uuid, else "unnamed network": never a guessed one). "" for a guest
 * with fewer than two NICs. Rendered as text only (textContent).
 * @param row       a fleet row (model.js buildRow): networks [{ device, network, network_uuid }]
 * @param networks  /api/view/networks entries ({ uuid, name })
 */
export function nicNote(row, networks = []) {
	const nics = (row?.networks ?? []).filter((n) => n && typeof n === "object");
	if (nics.length < 2) return "";
	const names = new Map((networks ?? []).filter((n) => n?.uuid).map((n) => [n.uuid, n.name]));
	const dev = (n) => ((typeof n.device === "number" || (typeof n.device === "string" && n.device.trim() !== "")) && Number.isInteger(Number(n.device)) && Number(n.device) >= 0 ? Number(n.device) : null);
	return nics.map((n, i) => [n, i]).sort(([a, i], [b, j]) => (dev(a) ?? 1e9) - (dev(b) ?? 1e9) || i - j).map(([n]) => {
		const name = (typeof n.network === "string" && n.network) || names.get(n.network_uuid) || "unnamed network";
		return `${nicId(n.device)} · ${name}`;
	}).join(" / ");
}

export const DIM = {
	SP: 1.75,            // VM pitch along a lane (block width is 1.1)
	GAP: 1.5,            // distance from the spine to the first VM on either side
	ROW: 1.75,           // pitch between rows of one lane
	MAX_PER_ROW: 14,     // VMs per row before a lane wraps to another row
	LANE_PAD: 1.1,       // space in front of a lane's bus before its first row
	LANE_TAIL: 0.9,      // space after a lane's last row
	// Atlas phase 3 Task 3 (R9-E): the host is a schematic TOWER (scene3d-host.js TOWER: narrow, tall, deep). Its centre sits so that
	// its front is where the old rack's front was (the spine and the lanes start there, unchanged). The components beside it keep the
	// old footprint's spacing (HOST_SLOT), so storage, backups, the Mac and Xen Orchestra stay where they were and the room either side
	// of the narrow tower is free floor (the host's DOM plate floats above it).
	HOST: { w: TOWER.w, h: TOWER.h + TOWER.foot, d: TOWER.d },
	HOST_Z: -1.9 - TOWER.d / 2, // host centre z (its front at z = -1.9, as before)
	HOST_SLOT: { w: 6.4, d: 2.6 },
	COMP_Z: -3.2,        // the neighbouring components' centre z (storage, backups, the Mac)
	VM: { w: 1.1, d: 1.1 },
	// Atlas phase 3 Task 2 (P3-1): each guest's label column, to the right of its block: it starts GAP past the block's right edge
	// and is W wide and D deep (scene units), so it fits between the block and the next one in its row (SP - VM.w = 0.65) and
	// never covers a block. The DOM label anchored there may be wider on screen: scene3d-look.js placeLabels folds any collision.
	LABEL: { gap: 0.06, w: 0.52, d: 0.5 },
	// The tray under each lane (P3-1: solid, subdued, membership not traffic): from TRAY.front before the lane's bus to TRAY.back
	// past its last row; the sandbox tray's dashed fence is drawn TRAY.inset inside its edge.
	TRAY: { front: 0.35, back: 0.95, inset: 0.22 },
};

/** What kind of lane a network is (same words as the network tab). */
export function laneKind(n) {
	if (n.pifs?.some((p) => p.management)) return "management";
	if (/^agents-/.test(n.name ?? "")) return "sandbox";
	if (n.pifs?.length) return "external";
	return n.private ? "private" : "internal";
}
const KIND_ORDER = { management: 0, external: 1, private: 2, internal: 3, none: 4, sandbox: 5 };

/**
 * Lay out the environment.
 * @param {object} input
 *   rows      fleet rows (model.js buildRow): name, uuid, networks [{device, network, network_uuid}], sandbox, role …
 *   networks  /api/view/networks entries: name, uuid, bridge, pifs, private
 * @returns {object} { lanes, vms, trays, host, sr, vault, mac, xo, gateways, fence, spine, halfW, bounds }
 *   lanes[]   { key, uuid, name, kind, bridge, pifs, z, rows, x0, x1, uplink: boolean, sandbox: boolean }
 *   vms[]     { key (= sceneId: the uuid), name, x, z, lane (key), row, gateway (role), gate (stands in the gate row), xo, links,
 *               label: { x, z, w } (Task 2: the label column's anchor, right of the block) }
 *   trays[]   { key (the lane's), kind, sandbox, x0, x1, z0, z1, fence: { inset } | null } (Task 2: one per lane)
 *   gateways  scene keys of the gateway VMs (gatewayNames: their names); xo.vm is a scene key too (xo.name its name)
 * Pure and deterministic: the same input gives the same output (the diffing in the graphics module relies on it).
 */
export function layoutScene({ rows = [], networks = [] }) {
	const nets = networks.filter((n) => n.bridge !== "xenapi");
	const laneByUuid = new Map();
	const lanes = nets.map((n) => ({ key: `net:${n.uuid}`, uuid: n.uuid, name: n.name, kind: laneKind(n), bridge: n.bridge ?? null, pifs: n.pifs ?? [], members: [] }))
		.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
	for (const l of lanes) laneByUuid.set(l.uuid, l);

	// Primary lane, other lanes, gateway and Xen Orchestra flags per VM. A gateway stands at the gate only when there is a sandbox
	// lane to guard (fix round 1); otherwise it is placed on its lane like any guest.
	const hasSandboxLane = lanes.some((l) => l.kind === "sandbox");
	const vmInfo = rows.map((r) => {
		const on = (r.networks ?? []).filter((x) => laneByUuid.has(x.network_uuid)).sort((a, b) => (a.device ?? 0) - (b.device ?? 0));
		const laneList = [...new Set(on.map((x) => x.network_uuid))].map((u) => laneByUuid.get(u));
		// Roles from the agent's evidence only (Task 17); a sandbox never takes one.
		const gateway = !r.sandbox && r.role === "gateway";
		// A gateway's primary lane is its first NON-sandbox lane (it belongs to the owner's side of the fence).
		const primary = gateway ? laneList.find((l) => l.kind !== "sandbox") : laneList[0] ?? null;
		return { r, laneList, primary, gateway, gate: gateway && hasSandboxLane, xo: !r.sandbox && r.role === "xo" };
	});
	let none = null;
	for (const v of vmInfo) {
		if (!v.primary) { none ??= { key: "net:none", uuid: null, name: "no network", kind: "none", bridge: null, pifs: [], members: [] }; v.primary = none; }
		if (!v.gate) v.primary.members.push(v);
	}
	if (none) { lanes.push(none); lanes.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name)); }

	// Common lane width: the widest lane decides.
	const rowsOf = (n) => Math.max(1, Math.ceil(n / DIM.MAX_PER_ROW));
	const perRowOf = (n) => Math.max(1, Math.ceil(n / rowsOf(n)));
	const widest = Math.max(1, ...lanes.map((l) => perRowOf(l.members.length)));
	const side = Math.ceil(widest / 2);
	const halfW = Math.max(DIM.HOST_SLOT.w / 2 + 3.5, DIM.GAP + (side - 0.5) * DIM.SP + 1.6);

	// Lanes front to back; the gate row sits between the last non-sandbox lane and the first sandbox lane.
	const gateways = vmInfo.filter((v) => v.gateway).sort((a, b) => a.r.name.localeCompare(b.r.name)); // every gateway (role)
	const atGate = gateways.filter((v) => v.gate); // those standing in the gate row (a sandbox lane exists)
	const hostFront = DIM.HOST_Z + DIM.HOST.d / 2;
	let z = hostFront + 2.4;
	let gateZ = null, fence = null, lastOwnerLaneZ = null;
	const out = { lanes: [], vms: [] };
	for (const l of lanes) {
		if (l.kind === "sandbox" && gateZ === null) {
			gateZ = z + 0.2; z += atGate.length ? 2.4 : 1.2;
			fence = { z0: z - 0.9, x0: -halfW - 0.6, x1: halfW + 0.6 };
		}
		const n = l.members.length, nRows = rowsOf(n), perRow = perRowOf(n);
		const lane = { key: l.key, uuid: l.uuid, name: l.name, kind: l.kind, bridge: l.bridge, pifs: l.pifs, sandbox: l.kind === "sandbox", z, rows: nRows, x0: -halfW, x1: halfW,
			uplink: l.kind === "management" || l.kind === "external", count: n,
			attached: vmInfo.filter((v) => v.laneList.includes(l) || (l === none && v.primary === none)).length }; // count: VMs placed on it; attached: every VM with a NIC on it
		out.lanes.push(lane);
		if (l.kind !== "sandbox") lastOwnerLaneZ = z;
		const members = l.members.slice().sort((a, b) => a.r.name.localeCompare(b.r.name));
		members.forEach((v, i) => {
			const row = Math.floor(i / perRow), j = i % perRow;
			const inRow = Math.min(perRow, n - row * perRow), left = Math.floor(inRow / 2);
			// Left half fills from the spine outwards so that alphabetical order reads left to right.
			const x = j < left ? -(DIM.GAP + (left - 1 - j) * DIM.SP) : DIM.GAP + (j - left) * DIM.SP;
			// Rows after the first are offset by half a pitch so their links to the bus pass between the blocks in front.
			out.vms.push({ key: sceneId(v.r), name: v.r.name, x: x + (row % 2 ? DIM.SP / 2 * Math.sign(x || 1) : 0), z: z + DIM.LANE_PAD + row * DIM.ROW, lane: l.key, row, gateway: v.gateway, gate: false, xo: v.xo, v });
		});
		z += DIM.LANE_PAD + nRows * DIM.ROW + DIM.LANE_TAIL;
	}
	if (fence) fence.z1 = z - DIM.LANE_TAIL + 0.3;
	// Gate row: gateways stand at the right-hand end, just before the fence (only when a sandbox lane exists: atGate is empty
	// otherwise, so nothing is placed after the last lane, outside the bounds).
	atGate.forEach((v, i) => out.vms.push({ key: sceneId(v.r), name: v.r.name, x: halfW - 1.4 - i * DIM.SP, z: gateZ + 0.6, lane: v.primary.key, row: 0, gateway: true, gate: true, xo: v.xo, v }));
	if (fence && atGate.length) fence.gates = atGate.map((_, i) => halfW - 1.4 - i * DIM.SP);

	// Links: every VM to each of its lanes' buses (primary first). A link is the point on the bus it joins.
	const laneZ = new Map(out.lanes.map((l) => [l.key, l.z]));
	for (const p of out.vms) {
		p.links = p.v.laneList.map((l) => ({ lane: l.key, x: p.x, z: laneZ.get(l.key) }));
		if (!p.links.length && none) p.links = [{ lane: none.key, x: p.x, z: laneZ.get(none.key) }];
		delete p.v;
	}

	// The label column (Task 2): the anchor of each guest's label, to the right of its block at its depth.
	for (const p of out.vms) p.label = { x: p.x + DIM.VM.w / 2 + DIM.LABEL.gap, z: p.z, w: DIM.LABEL.w };
	// The trays (Task 2): one per lane, holding its rows; the sandbox tray carries a dashed inset fence.
	const trays = out.lanes.map((l) => ({ key: l.key, kind: l.kind, sandbox: l.sandbox, x0: l.x0, x1: l.x1, z0: l.z - DIM.TRAY.front, z1: l.z + DIM.LANE_PAD + (l.rows - 1) * DIM.ROW + DIM.VM.d / 2 + DIM.TRAY.back,
		fence: l.sandbox ? { inset: DIM.TRAY.inset } : null }));

	const hostZ = DIM.HOST_Z, compZ = DIM.COMP_Z;
	// Exactly one guest marked "xo"; two claimants prove nothing (and neither is crowned).
	const xoMarked = out.vms.filter((p) => p.xo);
	if (xoMarked.length > 1) for (const p of xoMarked) p.xo = false;
	const xoVm = xoMarked.length === 1 ? xoMarked[0] : null;
	const sandboxLanes = out.lanes.filter((l) => l.sandbox);
	const result = {
		...out, trays, halfW, fence: fence && sandboxLanes.length ? fence : null, gateways: gateways.map((v) => sceneId(v.r)), gatewayNames: gateways.map((v) => v.r.name),
		host: { x: 0, z: hostZ, ...DIM.HOST },
		sr: { x: DIM.HOST_SLOT.w / 2 + 2.2, z: compZ },
		vault: { x: DIM.HOST_SLOT.w / 2 + 5.6, z: compZ },
		// The Mac's slab spans x = mac.x ± 3.1: local model, agent container and broker from left to right (the broker,
		// nearest the host, is where the control path leaves the Mac).
		mac: { x: -(DIM.HOST_SLOT.w / 2 + 6.2), z: compZ, llm: { x: -(DIM.HOST_SLOT.w / 2 + 8.4), z: compZ }, agent: { x: -(DIM.HOST_SLOT.w / 2 + 6.4), z: compZ }, broker: { x: -(DIM.HOST_SLOT.w / 2 + 4.2), z: compZ } },
		// Xen Orchestra: the guest the agent marks "xo", or a component of its own between the Mac and the host.
		xo: xoVm ? { derived: true, vm: xoVm.key, name: xoVm.name, x: xoVm.x, z: xoVm.z } : { derived: false, vm: null, x: -(DIM.HOST_SLOT.w / 2 + 1.6), z: compZ + 2.0 },
		// The spine (the host's virtual switch) runs from the host's front to the last lane on the owner's side.
		spine: { x: 0, z0: hostFront, z1: lastOwnerLaneZ ?? hostFront + 2.4 },
	};
	const xs = [result.mac.llm.x - 1.5, -halfW - 4 /* lane labels sit left of the lanes */, halfW + 3.2, result.vault.x + 1.5], zs = [Math.min(compZ - DIM.HOST_SLOT.d, hostZ - DIM.HOST.d / 2 - 1.3, hostZ - DIM.HOST.h * 1.25), z];
	// (Atlas phase 3 Task 3: the tower's height counts as depth at the back, about as the default view foreshortens it, so the framed
	// view keeps the tower's top and its label on the stage)
	result.bounds = { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
	return result;
}
