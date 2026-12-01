// scene3d-layout.js: the 3D tab's LAYOUT (phase 9), a pure function from the console's model to positions. No DOM, no
// three.js: the graphics module (scene3d-gfx.js) draws what this returns, and web-dev/scene3d-layout-test.mjs checks it
// in Node (5 to 60 VMs, no overlaps, gateway and Xen Orchestra found by structure, stable order).
//
// The picture, seen from above (x to the right, z towards the viewer):
//
//     [Mac: agent · broker]        [ HOST chassis ]   [SR] [backups]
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
// Rules (all derived from data, never from a VM's name):
// - A network is a lane. Lanes are ordered: management first, then networks on a physical interface, private networks,
//   and sandbox networks (agents-<owner>, the rule netmap.js uses) last, behind a fence. The host's internal network
//   (bridge "xenapi") is not drawn, as in the network tab.
// - A VM sits on its PRIMARY lane (its lowest device number among drawn lanes) and links to every other lane it is on
//   (multi-homed VMs bridge lanes). VMs on no drawn network go to a "no network" lane.
// - The sandbox GATEWAY is a non-sandbox VM that is on a sandbox network AND on another network: it is taken out of its
//   lane and stands in the "gate row" just before the fence, at the fence's gate.
// - Xen Orchestra is the VM whose inventory policy is "manual" (P9-CONTRACT.md: "xo = manual"); if none is, the layout
//   says so (xo.derived = false) and the scene draws Xen Orchestra as its own component next to the host.
// - Lanes grow to as many rows as they need: at most MAX_PER_ROW VMs per row, split half to the left of the spine and
//   half to the right, alphabetical left to right. All lanes share one width so they stack neatly.
//
// Units are scene units (about a metre); y is up. Every position is the centre of the object's footprint on the floor.

/** The scene key of a VM: its XO uuid (two VMs may share a NAME, never a uuid), or its name when no uuid is known. */
export const sceneId = (r) => (r.uuid ? String(r.uuid) : `name:${r.name}`);

export const DIM = {
	SP: 1.75,            // VM pitch along a lane (block width is 1.1)
	GAP: 1.5,            // distance from the spine to the first VM on either side
	ROW: 1.75,           // pitch between rows of one lane
	MAX_PER_ROW: 14,     // VMs per row before a lane wraps to another row
	LANE_PAD: 1.1,       // space in front of a lane's bus before its first row
	LANE_TAIL: 0.9,      // space after a lane's last row
	HOST: { w: 6.4, h: 1.15, d: 2.6 },
	HOST_Z: -3.2,        // host centre z
	VM: { w: 1.1, d: 1.1 },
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
 *   rows      fleet rows (model.js buildRow): name, uuid, networks [{device, network, network_uuid}], sandbox, policy …
 *   networks  /api/view/networks entries: name, uuid, bridge, pifs, private
 * @returns {object} { lanes, vms, host, sr, vault, mac, xo, gateways, fence, spine, halfW, bounds }
 *   lanes[]   { key, uuid, name, kind, bridge, pifs, z, rows, x0, x1, uplink: boolean, sandbox: boolean }
 *   vms[]     { key (= sceneId: the uuid), name, x, z, lane (key), row, gateway, xo, links: [{ lane, x, z }] }
 *   gateways  scene keys of the gateway VMs (gatewayNames: their names); xo.vm is a scene key too (xo.name its name)
 * Pure and deterministic: the same input gives the same output (the diffing in the graphics module relies on it).
 */
export function layoutScene({ rows = [], networks = [] }) {
	const nets = networks.filter((n) => n.bridge !== "xenapi");
	const laneByUuid = new Map();
	const lanes = nets.map((n) => ({ key: `net:${n.uuid}`, uuid: n.uuid, name: n.name, kind: laneKind(n), bridge: n.bridge ?? null, pifs: n.pifs ?? [], members: [] }))
		.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
	for (const l of lanes) laneByUuid.set(l.uuid, l);

	// Primary lane, other lanes, gateway and Xen Orchestra flags per VM.
	const vmInfo = rows.map((r) => {
		const on = (r.networks ?? []).filter((x) => laneByUuid.has(x.network_uuid)).sort((a, b) => (a.device ?? 0) - (b.device ?? 0));
		const laneList = [...new Set(on.map((x) => x.network_uuid))].map((u) => laneByUuid.get(u));
		const onSandbox = laneList.some((l) => l.kind === "sandbox");
		const onOther = laneList.some((l) => l.kind !== "sandbox");
		const gateway = !r.sandbox && onSandbox && onOther;
		// A gateway's primary lane is its first NON-sandbox lane (it belongs to the owner's side of the fence).
		const primary = gateway ? laneList.find((l) => l.kind !== "sandbox") : laneList[0] ?? null;
		return { r, laneList, primary, gateway, xo: r.policy === "manual" };
	});
	let none = null;
	for (const v of vmInfo) {
		if (!v.primary) { none ??= { key: "net:none", uuid: null, name: "no network", kind: "none", bridge: null, pifs: [], members: [] }; v.primary = none; }
		if (!v.gateway) v.primary.members.push(v);
	}
	if (none) { lanes.push(none); lanes.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name)); }

	// Common lane width: the widest lane decides.
	const rowsOf = (n) => Math.max(1, Math.ceil(n / DIM.MAX_PER_ROW));
	const perRowOf = (n) => Math.max(1, Math.ceil(n / rowsOf(n)));
	const widest = Math.max(1, ...lanes.map((l) => perRowOf(l.members.length)));
	const side = Math.ceil(widest / 2);
	const halfW = Math.max(DIM.HOST.w / 2 + 3.5, DIM.GAP + (side - 0.5) * DIM.SP + 1.6);

	// Lanes front to back; the gate row sits between the last non-sandbox lane and the first sandbox lane.
	const gateways = vmInfo.filter((v) => v.gateway).sort((a, b) => a.r.name.localeCompare(b.r.name));
	const hostFront = DIM.HOST_Z + DIM.HOST.d / 2;
	let z = hostFront + 2.4;
	let gateZ = null, fence = null, lastOwnerLaneZ = null;
	const out = { lanes: [], vms: [] };
	for (const l of lanes) {
		if (l.kind === "sandbox" && gateZ === null) {
			gateZ = z + 0.2; z += gateways.length ? 2.4 : 1.2;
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
			out.vms.push({ key: sceneId(v.r), name: v.r.name, x: x + (row % 2 ? DIM.SP / 2 * Math.sign(x || 1) : 0), z: z + DIM.LANE_PAD + row * DIM.ROW, lane: l.key, row, gateway: false, xo: v.xo, v });
		});
		z += DIM.LANE_PAD + nRows * DIM.ROW + DIM.LANE_TAIL;
	}
	if (fence) fence.z1 = z - DIM.LANE_TAIL + 0.3;
	// Gate row: gateways stand at the right-hand end, just before the fence (or after the last lane if no sandbox lane).
	if (gateZ === null) gateZ = z + 0.4;
	gateways.forEach((v, i) => out.vms.push({ key: sceneId(v.r), name: v.r.name, x: halfW - 1.4 - i * DIM.SP, z: gateZ + 0.6, lane: v.primary.key, row: 0, gateway: true, xo: v.xo, v }));
	if (fence && gateways.length) fence.gates = gateways.map((_, i) => halfW - 1.4 - i * DIM.SP);

	// Links: every VM to each of its lanes' buses (primary first). A link is the point on the bus it joins.
	const laneZ = new Map(out.lanes.map((l) => [l.key, l.z]));
	for (const p of out.vms) {
		p.links = p.v.laneList.map((l) => ({ lane: l.key, x: p.x, z: laneZ.get(l.key) }));
		if (!p.links.length && none) p.links = [{ lane: none.key, x: p.x, z: laneZ.get(none.key) }];
		delete p.v;
	}

	const hostZ = DIM.HOST_Z;
	const xoVm = out.vms.find((p) => p.xo) ?? null;
	const sandboxLanes = out.lanes.filter((l) => l.sandbox);
	const result = {
		...out, halfW, fence: fence && sandboxLanes.length ? fence : null, gateways: gateways.map((v) => sceneId(v.r)), gatewayNames: gateways.map((v) => v.r.name),
		host: { x: 0, z: hostZ, ...DIM.HOST },
		sr: { x: DIM.HOST.w / 2 + 2.2, z: hostZ },
		vault: { x: DIM.HOST.w / 2 + 5.6, z: hostZ },
		// The Mac's slab spans x = mac.x ± 3.1: local model, agent container and broker from left to right (the broker,
		// nearest the host, is where the control path leaves the Mac).
		mac: { x: -(DIM.HOST.w / 2 + 6.2), z: hostZ, llm: { x: -(DIM.HOST.w / 2 + 8.4), z: hostZ }, agent: { x: -(DIM.HOST.w / 2 + 6.4), z: hostZ }, broker: { x: -(DIM.HOST.w / 2 + 4.2), z: hostZ } },
		// Xen Orchestra: the VM found by policy, or a component of its own between the Mac and the host.
		xo: xoVm ? { derived: true, vm: xoVm.key, name: xoVm.name, x: xoVm.x, z: xoVm.z } : { derived: false, vm: null, x: -(DIM.HOST.w / 2 + 1.6), z: hostZ + 2.0 },
		// The spine (the host's virtual switch) runs from the host's front to the last lane on the owner's side.
		spine: { x: 0, z0: hostFront, z1: lastOwnerLaneZ ?? hostFront + 2.4 },
	};
	const xs = [result.mac.llm.x - 1.5, -halfW - 4 /* lane labels sit left of the lanes */, halfW + 3.2, result.vault.x + 1.5], zs = [hostZ - DIM.HOST.d, z];
	result.bounds = { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
	return result;
}
