// scene3d-layout-test.mjs: DEV ONLY. Unit test of the 3D tab's pure layout (web/scene3d-layout.js) in Node, on the
// fixture fleet joined exactly as the console joins it (model.js buildRow), and on generated fleets of 5 to 60 VMs.
//
//   node projects/management-agent/agent/web-dev/scene3d-layout-test.mjs
//
// Checks: one position per VM; no two blocks overlap; every VM sits inside the lanes' width and on its own lane's rows;
// lanes are ordered (management first, sandbox last) and sandbox lanes are fenced; the gateway and Xen Orchestra are
// found by structure (never by name); multi-homed VMs link to each of their lanes; a VM on no network gets the
// "no network" lane; the layout is deterministic. Exit code = number of failures.

import { layoutScene, DIM } from "../web/scene3d-layout.js";
import { buildRow } from "../web/model.js";
import { MOCK_VMS, MOCK_INVENTORY, MOCK_NETWORKS } from "./fixtures.js";

let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
const rowsOf = (vms, inv) => vms.map((v) => buildRow(v, inv.find((e) => e.uuid === v.uuid)));

function invariants(label, L, rows) {
	check(`${label}: one position per VM`, L.vms.length === rows.length && new Set(L.vms.map((p) => p.key)).size === rows.length, `${L.vms.length}/${rows.length}`);
	let overlap = null;
	for (let i = 0; i < L.vms.length && !overlap; i++) for (let j = i + 1; j < L.vms.length; j++) {
		const a = L.vms[i], b = L.vms[j];
		if (Math.abs(a.x - b.x) < DIM.VM.w + 0.2 && Math.abs(a.z - b.z) < DIM.VM.d + 0.2) { overlap = `${a.key} / ${b.key}`; break; }
	}
	check(`${label}: no two blocks overlap`, !overlap, overlap ?? "");
	check(`${label}: every VM inside the lanes' width`, L.vms.every((p) => Math.abs(p.x) + DIM.VM.w / 2 <= L.halfW), "");
	const laneZ = new Map(L.lanes.map((l) => [l.key, l]));
	check(`${label}: every VM on its own lane's rows (gateways in the gate row)`, L.vms.every((p) => p.gateway || (p.z > laneZ.get(p.lane).z && p.z < laneZ.get(p.lane).z + DIM.LANE_PAD + laneZ.get(p.lane).rows * DIM.ROW)));
	const kinds = L.lanes.map((l) => l.kind);
	check(`${label}: sandbox lanes last, management first`, kinds.lastIndexOf("management") <= 0 && kinds.findIndex((k) => k === "sandbox") === -1 || kinds.slice(kinds.indexOf("sandbox")).every((k) => k === "sandbox"), kinds.join(","));
	check(`${label}: no VM on the host's footprint or the spine`, L.vms.every((p) => Math.abs(p.x) > 0.6 || p.z < L.spine.z0));
	check(`${label}: deterministic`, JSON.stringify(layoutScene({ rows, networks: MOCK_NETWORKS })) === JSON.stringify(L));
}

// ---- the fixture fleet (29 VMs, 5 networks + the host's internal one) ----
const rows = rowsOf(MOCK_VMS, MOCK_INVENTORY.vms);
const L = layoutScene({ rows, networks: MOCK_NETWORKS });
invariants("fixtures", L, rows);
check("fixtures: the internal network (xenapi) is not drawn", !L.lanes.some((l) => l.bridge === "xenapi") && L.lanes.length === 5);
check("fixtures: gateway found by structure", JSON.stringify(L.gatewayNames) === '["gw-01"]', L.gatewayNames.join(","));
check("fixtures: Xen Orchestra = the VM with policy manual", L.xo.derived && L.xo.name === "orch-01" && L.xo.vm === L.vms.find((p) => p.name === "orch-01").key, JSON.stringify(L.xo));
check("fixtures: sandbox lane fenced, with a gate at the gateway", Boolean(L.fence) && L.fence.gates?.length === 1 && Math.abs(L.fence.gates[0] - L.vms.find((p) => p.name === "gw-01").x) < 0.01);
const gw = L.vms.find((p) => p.name === "gw-01");
check("fixtures: the gateway links to all three of its lanes", gw.links.length === 3 && gw.gateway);
check("fixtures: a multi-homed VM links to each lane (db-01: backend + storage)", L.vms.find((p) => p.name === "db-01").links.length === 2);
check("fixtures: sandboxes sit inside the fence", L.vms.filter((p) => p.name.startsWith("sbx-")).every((p) => p.z > L.fence.z0 && p.z < L.fence.z1 && Math.abs(p.x) < L.fence.x1));

// ---- two sandbox networks, one gateway on both, and a VM named like a component ("host") ----
{
	const nets2 = [...MOCK_NETWORKS, { name: "agents-beta", uuid: "0000001e-0000-4000-8000-00000000001e", bridge: "xapi4", mtu: 1500, pifs: [], private: true }];
	const ref = (k, d) => { const x = nets2.find((y) => y.name === k); return { device: d, network: x.name, network_uuid: x.uuid }; };
	const vms = [
		{ name: "host", uuid: "u-h", power_state: "Running", tags: [], networks: [ref("lan", 0)] },
		{ name: "gw-02", uuid: "u-g", power_state: "Running", tags: [], networks: [ref("lan", 0), ref("agents-alpha", 1), ref("agents-beta", 2)] },
		...["alpha", "beta"].flatMap((o) => [1, 2, 3].map((i) => ({ name: `sbx-${o}-0${i}`, uuid: `u-${o}${i}`, power_state: "Running", tags: ["sandbox"], networks: [ref(`agents-${o}`, 0)] }))),
	];
	const r2 = vms.map((v) => buildRow(v, undefined));
	const L2 = layoutScene({ rows: r2, networks: nets2 });
	const sbxLanes = L2.lanes.filter((l) => l.sandbox);
	check("two sandbox networks: both lanes last, inside one fence", sbxLanes.length === 2 && L2.lanes.slice(-2).every((l) => l.sandbox) && sbxLanes.every((l) => l.z > L2.fence.z0 && l.z < L2.fence.z1));
	check("two sandbox networks: every sandbox inside the fence", L2.vms.filter((p) => p.name.startsWith("sbx-")).every((p) => p.z > L2.fence.z0 && p.z < L2.fence.z1));
	check("two sandbox networks: the gateway links to both and stands at the gate", L2.gatewayNames[0] === "gw-02" && L2.vms.find((p) => p.name === "gw-02").links.length === 3 && L2.vms.find((p) => p.name === "gw-02").z < L2.fence.z0);
	check("a VM named \"host\" is an ordinary VM in the layout", L2.vms.some((p) => p.name === "host" && !p.gateway));
}

// ---- duplicate names: two VMs called web-01 (different uuids) are two blocks, keyed by uuid ----
{
	const dupVms = [...MOCK_VMS, { ...MOCK_VMS.find((v) => v.name === "web-01"), uuid: "dup-web-01" }];
	const rd = rowsOf(dupVms, MOCK_INVENTORY.vms);
	const Ld = layoutScene({ rows: rd, networks: MOCK_NETWORKS });
	const twins = Ld.vms.filter((p) => p.name === "web-01");
	check("duplicate names: two blocks, two keys (uuids), two positions", twins.length === 2 && twins[0].key !== twins[1].key && (twins[0].x !== twins[1].x || twins[0].z !== twins[1].z), JSON.stringify(twins.map((t) => [t.key, t.x, t.z])));
	invariants("duplicate names", Ld, rd);
}

// ---- generated fleets: 5 to 60 VMs, one VM with no network ----
const nets = MOCK_NETWORKS;
for (const n of [5, 12, 29, 45, 60]) {
	const vms = Array.from({ length: n }, (_, i) => {
		const pick = [["lan"], ["backend"], ["dmz", "backend"], ["lan", "storage"], ["lan"], ["agents-alpha"]][i % 6];
		const sandbox = pick[0] === "agents-alpha";
		return { name: `vm-${String(i).padStart(2, "0")}`, uuid: `u-${i}`, power_state: i % 7 === 3 ? "Halted" : "Running", ip: null, tags: sandbox ? ["sandbox"] : [],
			networks: i === n - 1 ? [] : pick.map((k, d) => { const x = nets.find((y) => y.name === k); return { device: d, network: x.name, network_uuid: x.uuid }; }) };
	});
	const r = vms.map((v) => buildRow(v, undefined));
	const Ln = layoutScene({ rows: r, networks: nets });
	invariants(`${n} VMs`, Ln, r);
	check(`${n} VMs: the VM with no network has the "no network" lane`, Ln.vms.find((p) => p.name === vms[n - 1].name).lane === "net:none");
	check(`${n} VMs: no gateway and no Xen Orchestra invented`, Ln.gateways.length === 0 && !Ln.xo.derived);
	check(`${n} VMs: lanes stay at most ${DIM.MAX_PER_ROW} wide per row`, Ln.lanes.every((l) => Math.ceil(l.count / l.rows) <= DIM.MAX_PER_ROW));
}
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
