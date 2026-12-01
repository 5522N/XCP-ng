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
check("fixtures: gateway found by structure", JSON.stringify(L.gateways) === '["gw-01"]', L.gateways.join(","));
check("fixtures: Xen Orchestra = the VM with policy manual", L.xo.derived && L.xo.vm === "orch-01", JSON.stringify(L.xo));
check("fixtures: sandbox lane fenced, with a gate at the gateway", Boolean(L.fence) && L.fence.gates?.length === 1 && Math.abs(L.fence.gates[0] - L.vms.find((p) => p.key === "gw-01").x) < 0.01);
const gw = L.vms.find((p) => p.key === "gw-01");
check("fixtures: the gateway links to all three of its lanes", gw.links.length === 3 && gw.gateway);
check("fixtures: a multi-homed VM links to each lane (db-01: backend + storage)", L.vms.find((p) => p.key === "db-01").links.length === 2);
check("fixtures: sandboxes sit inside the fence", L.vms.filter((p) => p.key.startsWith("sbx-")).every((p) => p.z > L.fence.z0 && p.z < L.fence.z1 && Math.abs(p.x) < L.fence.x1));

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
	check(`${n} VMs: the VM with no network has the "no network" lane`, Ln.vms.find((p) => p.key === vms[n - 1].name).lane === "net:none");
	check(`${n} VMs: no gateway and no Xen Orchestra invented`, Ln.gateways.length === 0 && !Ln.xo.derived);
	check(`${n} VMs: lanes stay at most ${DIM.MAX_PER_ROW} wide per row`, Ln.lanes.every((l) => Math.ceil(l.count / l.rows) <= DIM.MAX_PER_ROW));
}
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures);
