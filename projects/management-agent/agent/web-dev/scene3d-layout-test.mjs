// scene3d-layout-test.mjs: DEV ONLY. Unit test of the 3D tab's pure layout (web/scene3d-layout.js) in Node, on the
// fixture fleet joined exactly as the console joins it (model.js buildRow), and on generated fleets of 5 to 60 VMs.
//
//   node projects/management-agent/agent/web-dev/scene3d-layout-test.mjs
//
// Checks: one position per VM; no two blocks overlap; every VM sits inside the lanes' width and on its own lane's rows;
// lanes are ordered (management first, sandbox last) and sandbox lanes are fenced; the gateway and Xen Orchestra come ONLY
// from the agent's role field (Atlas Task 17: never from a name, an inventory policy or network membership); multi-homed VMs
// link to each of their lanes; a VM on no network gets the "no network" lane; the layout is deterministic. Also the scene's
// pure flow rules (Task 17: send and receive apart, nothing at zero, one aggregate flow per job) and its one identity rule
// (sceneId is model.js's guestId; the stats cache is pruned by it). Exit code = number of failures.

import { layoutScene, DIM } from "../web/scene3d-layout.js";
import * as LAY from "../web/scene3d-layout.js";
import { buildRow, guestId } from "../web/model.js";
import * as MODEL from "../web/model.js"; // (final fix wave item 7: nicId, the one NIC word)
import { MOCK_VMS, MOCK_INVENTORY, MOCK_NETWORKS } from "./fixtures.js";

let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
const rowsOf = (vms, inv) => vms.map((v) => buildRow(v, inv.find((e) => e.uuid === v.uuid)));

function invariants(label, L, rows, nets = MOCK_NETWORKS) {
	check(`${label}: one position per VM`, L.vms.length === rows.length && new Set(L.vms.map((p) => p.key)).size === rows.length, `${L.vms.length}/${rows.length}`);
	let overlap = null;
	for (let i = 0; i < L.vms.length && !overlap; i++) for (let j = i + 1; j < L.vms.length; j++) {
		const a = L.vms[i], b = L.vms[j];
		if (Math.abs(a.x - b.x) < DIM.VM.w + 0.2 && Math.abs(a.z - b.z) < DIM.VM.d + 0.2) { overlap = `${a.key} / ${b.key}`; break; }
	}
	check(`${label}: no two blocks overlap`, !overlap, overlap ?? "");
	check(`${label}: every VM inside the lanes' width`, L.vms.every((p) => Math.abs(p.x) + DIM.VM.w / 2 <= L.halfW), "");
	const laneZ = new Map(L.lanes.map((l) => [l.key, l]));
	check(`${label}: every VM on its own lane's rows (gateways in the gate row)`, L.vms.every((p) => p.gate || (p.z > laneZ.get(p.lane).z && p.z < laneZ.get(p.lane).z + DIM.LANE_PAD + laneZ.get(p.lane).rows * DIM.ROW)));
	const kinds = L.lanes.map((l) => l.kind);
	check(`${label}: sandbox lanes last, management first`, kinds.lastIndexOf("management") <= 0 && kinds.findIndex((k) => k === "sandbox") === -1 || kinds.slice(kinds.indexOf("sandbox")).every((k) => k === "sandbox"), kinds.join(","));
	check(`${label}: no VM on the host's footprint or the spine`, L.vms.every((p) => Math.abs(p.x) > 0.6 || p.z < L.spine.z0));
	check(`${label}: deterministic`, JSON.stringify(layoutScene({ rows, networks: nets })) === JSON.stringify(L));
	// Atlas phase 3 Task 2 (P3-1): the label column and the trays.
	// Each VM's label anchor sits to the right of its block, in the column before the next block; its footprint (the column's width
	// and depth, DIM.LABEL) never overlaps another block's footprint.
	const LB = DIM.LABEL ?? null;
	let labelBad = LB ? null : "DIM.LABEL missing";
	for (const p of LB ? L.vms : []) {
		const lb = p.label;
		if (!lb || !(lb.x >= p.x + DIM.VM.w / 2) || Math.abs(lb.z - p.z) > 1e-9 || !(lb.w > 0)) { labelBad = `${p.name}: ${JSON.stringify(lb)}`; break; }
		const r = { x0: lb.x, x1: lb.x + lb.w, z0: lb.z - LB.d / 2, z1: lb.z + LB.d / 2 };
		const hit = L.vms.find((q) => q !== p && r.x0 < q.x + DIM.VM.w / 2 && r.x1 > q.x - DIM.VM.w / 2 && r.z0 < q.z + DIM.VM.d / 2 && r.z1 > q.z - DIM.VM.d / 2);
		if (hit) { labelBad = `${p.name}'s label over ${hit.name}`; break; }
	}
	check(`${label}: labels sit right of their block, never overlapping another block`, !labelBad, labelBad ?? "");
	// Each lane is ONE tray whose rectangle holds its blocks (a gateway standing in the gate row is outside every tray by design).
	const trays = L.trays ?? [];
	const trayOf = new Map(trays.map((t) => [t.key, t]));
	const oneEach = trays.length === L.lanes.length && L.lanes.every((l) => trayOf.has(l.key)) && trayOf.size === trays.length;
	const outside = L.vms.filter((p) => !p.gate).find((p) => { const t = trayOf.get(p.lane); return !t || p.x - DIM.VM.w / 2 < t.x0 || p.x + DIM.VM.w / 2 > t.x1 || p.z - DIM.VM.d / 2 < t.z0 || p.z + DIM.VM.d / 2 > t.z1; });
	check(`${label}: each lane is one tray whose rectangle holds its blocks`, oneEach && !outside, outside ? `${outside.name} outside ${JSON.stringify(trayOf.get(outside.lane))}` : `${trays.length} trays / ${L.lanes.length} lanes`);
	const trayOverlap = trays.find((a, i) => trays.some((b, j) => j > i && a.z0 < b.z1 && a.z1 > b.z0));
	check(`${label}: trays do not overlap one another`, !trayOverlap, JSON.stringify(trayOverlap ?? ""));
	check(`${label}: the sandbox tray carries a fence (a dashed inset), and only a sandbox tray does`,
		trays.every((t) => (t.sandbox ? t.fence && t.fence.inset > 0 && t.fence.inset < (t.z1 - t.z0) / 2 : !t.fence)), JSON.stringify(trays.map((t) => [t.key, t.sandbox, t.fence])));
}

// ---- the fixture fleet (29 VMs, 5 networks + the host's internal one) ----
const rows = rowsOf(MOCK_VMS, MOCK_INVENTORY.vms);
const L = layoutScene({ rows, networks: MOCK_NETWORKS });
invariants("fixtures", L, rows);
check("fixtures: the internal network (xenapi) is not drawn", !L.lanes.some((l) => l.bridge === "xenapi") && L.lanes.length === 5);
check("fixtures: the gateway is the guest the agent marks role \"gateway\" (gw-01)", JSON.stringify(L.gatewayNames) === '["gw-01"]', L.gatewayNames.join(","));
check("fixtures: Xen Orchestra is the guest the agent marks role \"xo\" (orch-01)", L.xo.derived && L.xo.name === "orch-01" && L.xo.vm === L.vms.find((p) => p.name === "orch-01").key, JSON.stringify(L.xo));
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
		{ name: "gw-02", uuid: "u-g", power_state: "Running", tags: [], role: "gateway", networks: [ref("lan", 0), ref("agents-alpha", 1), ref("agents-beta", 2)] }, // (Task 17: the role the agent sets)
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

// ---- Atlas Task 17 (Codex 003-03): roles from evidence only ----
{
	const ref = (k, d) => { const x = MOCK_NETWORKS.find((y) => y.name === k); return { device: d, network: x.name, network_uuid: x.uuid }; };
	const vm = (name, uuid, nets, extra = {}) => ({ name, uuid, power_state: "Running", ip: null, tags: [], networks: nets.map((k, d) => ref(k, d)), ...extra });
	// A dual-homed guest on a sandbox network AND another network, with no role: an ordinary guest, never the gateway.
	{
		const rs = [vm("aa-dual-01", "u-d", ["lan", "agents-alpha"]), vm("sbx-a-01", "u-s", ["agents-alpha"], { tags: ["sandbox"] })].map((v) => buildRow(v, undefined));
		const Lx = layoutScene({ rows: rs, networks: MOCK_NETWORKS });
		const p = Lx.vms.find((x) => x.name === "aa-dual-01");
		check("Task 17: a dual-homed guest on a sandbox network with no role is not the gateway (no gate, stays on its lane)", Lx.gateways.length === 0 && p && !p.gateway && !Lx.fence?.gates, JSON.stringify({ gw: Lx.gateways, p }));
	}
	// An ordinary guest whose inventory policy is "manual" (every Debian or Ubuntu guest has it) is not Xen Orchestra.
	{
		const inv = { vm: "aa-debian-01", uuid: "u-m", status: "ok", policy: "manual" };
		const rs = [buildRow(vm("aa-debian-01", "u-m", ["lan"]), inv)];
		const Lx = layoutScene({ rows: rs, networks: MOCK_NETWORKS });
		check("Task 17: a guest with policy \"manual\" and no role is not crowned Xen Orchestra", rs[0].policy === "manual" && !Lx.xo.derived && !Lx.vms.some((p) => p.xo), JSON.stringify(Lx.xo));
		const rs2 = [...rs, buildRow(vm("zz-orch-01", "u-x", ["lan"], { role: "xo" }), undefined)];
		const Ly = layoutScene({ rows: rs2, networks: MOCK_NETWORKS });
		check("Task 17: with a manual guest sorting first, Xen Orchestra is still the role \"xo\" guest", Ly.xo.derived && Ly.xo.name === "zz-orch-01" && Ly.vms.filter((p) => p.xo).map((p) => p.name).join() === "zz-orch-01", JSON.stringify(Ly.xo));
		const rs3 = [buildRow(vm("x1", "u-1", ["lan"], { role: "xo" }), undefined), buildRow(vm("x2", "u-2", ["lan"], { role: "xo" }), undefined)];
		check("Task 17: two guests marked \"xo\" prove nothing: Xen Orchestra is drawn as its own component", !layoutScene({ rows: rs3, networks: MOCK_NETWORKS }).xo.derived);
		const rs4 = [buildRow(vm("sbx-x", "u-3", ["agents-alpha"], { role: "xo", tags: ["sandbox"] }), undefined), buildRow(vm("sbx-g", "u-4", ["agents-alpha", "lan"], { role: "gateway", tags: ["sandbox"] }), undefined)];
		const Lz = layoutScene({ rows: rs4, networks: MOCK_NETWORKS });
		check("Task 17: a sandbox never takes a role (its address is guest-written)", !Lz.xo.derived && Lz.gateways.length === 0);
		check("Task 17: model.js carries only the two role words", buildRow(vm("r", "u-5", ["lan"], { role: "admin" }), undefined).role === null && buildRow(vm("r", "u-6", ["lan"], { role: "gateway" }), undefined).role === "gateway");
	}
}

// ---- Task 17 fix round 1: a gateway when NO sandbox network exists (agent-gw idle) stays on its primary lane ----
{
	const nets = MOCK_NETWORKS.filter((n) => !/^agents-/.test(n.name));
	const ref = (k, d) => { const x = nets.find((y) => y.name === k); return { device: d, network: x.name, network_uuid: x.uuid }; };
	const rs = [{ name: "gw-01", uuid: "u-g", power_state: "Running", tags: [], role: "gateway", networks: [ref("lan", 0)] }, { name: "web-01", uuid: "u-w", power_state: "Running", tags: [], networks: [ref("lan", 0)] }].map((v) => buildRow(v, undefined));
	const Lg = layoutScene({ rows: rs, networks: nets });
	const g = Lg.vms.find((p) => p.name === "gw-01"), lan = Lg.lanes.find((l) => l.name === "lan");
	check("Task 17 fix: a gateway with no sandbox network stays on its primary lane (still the gateway), with no gate and inside bounds",
		Boolean(g) && Lg.gatewayNames.join() === "gw-01" && !Lg.fence && g.lane === lan.key && g.z > lan.z && g.z < lan.z + DIM.LANE_PAD + lan.rows * DIM.ROW && g.z <= Lg.bounds.z1 && g.z >= Lg.bounds.z0,
		JSON.stringify({ g, lane: lan && [lan.key, lan.z, lan.rows], bounds: Lg.bounds, fence: Lg.fence }));
	invariants("gateway without sandbox network", Lg, rs, nets);
}

// ---- Atlas Task 17: the flow rules (pure) ----
{
	const nf = typeof LAY.netFlows === "function" ? LAY.netFlows : () => null;
	const dirs = (x) => JSON.stringify((x ?? null) && x.map((f) => f.dir));
	check("Task 17: send only (receive measured 0): one send flow, no receive", dirs(nf({ tx: 0.8, rx: 0 })) === '["send"]', dirs(nf({ tx: 0.8, rx: 0 })));
	check("Task 17: receive only: one receive flow, no send", dirs(nf({ tx: 0, rx: 1.2 })) === '["receive"]', dirs(nf({ tx: 0, rx: 1.2 })));
	check("Task 17: both: a send and a receive flow, each with its own rate", (() => { const f = nf({ tx: 0.1, rx: 4 }); return dirs(f) === '["send","receive"]' && f[0].mib === 0.1 && f[1].mib === 4 && f[1].rate > f[0].rate; })(), dirs(nf({ tx: 0.1, rx: 4 })));
	check("Task 17: zero rates draw nothing", dirs(nf({ tx: 0, rx: 0 })) === "[]", dirs(nf({ tx: 0, rx: 0 })));
	check("Task 17: missing readings (no sample) draw nothing", dirs(nf({ tx: null, rx: null })) === "[]" && dirs(nf(null)) === "[]", dirs(nf({ tx: null, rx: null })));
	check("Task 17: below the 0.02 MiB/s threshold nothing moves", dirs(nf({ tx: 0.01, rx: 0.015 })) === "[]");
	check("Task 17: no floor: a small rate gives a small particle rate (under 0.6)", (() => { const f = nf({ tx: 0.03, rx: null }); return f?.length === 1 && f[0].rate > 0 && f[0].rate < 0.6; })(), JSON.stringify(nf({ tx: 0.03, rx: null })));
	const jf = typeof LAY.jobFlows === "function" ? LAY.jobFlows : () => null;
	const both = jf({ backup: true, patch: true });
	const guestStop = (f) => f.route.some((s) => /^(vm|vmtop|bus|spine|sbxbus):/.test(s));
	check("Task 17: a backup run is ONE aggregate flow at the job level, naming no guest", (() => { const b = jf({ backup: true, patch: false }); return b?.length === 1 && b[0].key === "flow:backup" && !guestStop(b[0]); })(), JSON.stringify(jf({ backup: true, patch: false })));
	check("Task 17: a patch run is ONE aggregate flow, naming no guest", both?.length === 2 && both.filter((f) => f.kind === "patch").length === 1 && both.every((f) => !guestStop(f)), JSON.stringify(both));
	check("Task 17: no run, no job flow", JSON.stringify(jf({ backup: false, patch: false })) === "[]");
}

// ---- Atlas Task 21 (Codex 004-04, Q4, hypothesis 3): samples, aged motion, the inventory job ----
{
	const ss = typeof LAY.statsSample === "function" ? LAY.statsSample : () => null;
	const fig = (avg) => ({ last_min_avg: avg, window_peak: avg });
	const empty = ss({ vm: "web-01", power_state: "Halted", note: "not running: no stats" }, 1000);
	check("Task 21: an empty successful answer is 'no sample' at that time: every figure null, marked none, so nothing moves",
		empty?.none === true && empty.at === 1000 && empty.cpu === null && empty.tx === null && empty.rx === null && empty.free === null && LAY.netFlows(empty).length === 0, JSON.stringify(empty));
	check("Task 21: a null or non-object answer is 'no sample' too", ss(null, 5)?.none === true && ss("x", 5)?.none === true, JSON.stringify([ss(null, 5), ss("x", 5)]));
	const cpu = ss({ cpu_pct_all_vcpus: fig(12.5) }, 2000);
	check("Task 21: CPU only: a sample (not none) with the CPU figure and no send or receive; no motion",
		cpu?.none === false && cpu.cpu === 12.5 && cpu.tx === null && cpu.rx === null && LAY.netFlows(cpu).length === 0, JSON.stringify(cpu));
	const rx = ss({ net_rx_mib_s: fig(1.2) }, 3000);
	check("Task 21: RX only: a sample with the receive figure alone; one receive flow", rx?.none === false && rx.cpu === null && rx.tx === null && rx.rx === 1.2 && JSON.stringify(LAY.netFlows(rx).map((f) => f.dir)) === '["receive"]', JSON.stringify(rx));
	const zero = ss({ cpu_pct_all_vcpus: fig(0), net_tx_mib_s: fig(0), net_rx_mib_s: fig(0) }, 4000);
	check("Task 21: a figure of zero stays a measured zero (not none), and moves nothing", zero?.none === false && zero.cpu === 0 && zero.tx === 0 && zero.rx === 0 && LAY.netFlows(zero).length === 0, JSON.stringify(zero));
	check("Task 21: non-finite figures are no sample, never a number", ss({ cpu_pct_all_vcpus: fig(NaN), net_tx_mib_s: fig("3"), net_rx_mib_s: { last_min_avg: Infinity } }, 1)?.none === true);
	const nm = typeof LAY.netMotion === "function" ? LAY.netMotion : () => null;
	const young = nm(60_000), old = nm(LAY.STATS_AGED_MS + 20_000), edge = nm(LAY.STATS_AGED_MS);
	check("Task 21: motion of a sample up to 3 min old is plain; past 3 min it is aged, dimmed and slowed (factors under 1)",
		LAY.STATS_AGED_MS === 180_000 && young?.aged === false && young.rateK === 1 && young.speedK === 1 && young.fade === 1 && edge?.aged === false
		&& old?.aged === true && old.rateK < 1 && old.speedK < 1 && old.fade < 1 && old.fade > 0, JSON.stringify({ young, edge, old }));
	const jf = typeof LAY.jobFlows === "function" ? LAY.jobFlows : () => null;
	const inv = (jf({ inventory: true }) ?? []).filter((f) => f.kind === "inventory");
	const patch = (jf({ patch: true }) ?? []).find((f) => f.kind === "patch");
	check("Task 21: an inventory collection is ONE aggregate flow from the broker, naming no guest, on a route of its own (not the patch flow's)",
		inv.length === 1 && inv[0].key === "flow:inventory" && inv[0].route[0] === "broker" && !inv[0].route.some((s) => /^(vm|vmtop|bus|spine|sbxbus):/.test(s)) && JSON.stringify(inv[0].route) !== JSON.stringify(patch?.route), JSON.stringify(inv));
	check("Task 21: no collection, no inventory flow", (jf({ inventory: false, backup: true }) ?? []).every((f) => f.kind !== "inventory"));
}

// ---- Atlas Task 17 (Task 16 review, minor 5): one identity rule for the scene and the model ----
{
	const odd = { uuid: 42, name: "odd-01" }, plain = { uuid: "u-plain", name: "plain-01" }, none = { name: "bare-01" };
	check("Task 17: sceneId is model.js's guestId (a non-string uuid included)", [odd, plain, none].every((r) => LAY.sceneId(r) === guestId(r)), JSON.stringify([odd, plain, none].map((r) => [LAY.sceneId(r), guestId(r)])));
	const prune = typeof LAY.pruneStats === "function" ? LAY.pruneStats : null;
	const cache = new Map([[LAY.sceneId(odd), { at: 1 }], [LAY.sceneId(plain), { at: 2 }], ["u-gone", { at: 3 }]]);
	prune?.(cache, [odd, plain]);
	check("Task 17: the stats prune keeps every current guest (a non-string uuid too) and drops only guests that left", Boolean(prune) && cache.size === 2 && cache.has(LAY.sceneId(odd)) && cache.has(LAY.sceneId(plain)) && !cache.has("u-gone"), JSON.stringify([...cache.keys()]));
}

// ---- Atlas phase 3 fix wave re-review N5: the vm-stats read state is kept per guest ----
// A guest says "not read" when ITS last read failed, or, during a failure that is not one guest's alone (the reads of two different
// guests failed in a row, or of the only guest there is), when it has no sample in force; never when its last read SUCCEEDED with no
// figures (a `none` record). One guest's failing read alone relabels no other guest. A success clears that guest's failure and the run
// of failures; the guests that left the fleet are pruned. Each guest keeps the time its failure began.
{
	const fnOk = ["statsReads", "noteStatsRead", "readsFailing", "statsNotRead", "pruneStatsReads"].every((k) => typeof LAY[k] === "function");
	check("N5: statsReads, noteStatsRead, readsFailing, statsNotRead and pruneStatsReads exist", fnOk, Object.keys(LAY).join(","));
	if (fnOk) {
		const none = { at: 1, none: true }, old = { at: 1, none: false, cpu: 5 };
		const t = LAY.statsReads();
		LAY.noteStatsRead(t, "a", false, 100);
		check("N5: one guest's failed read: that guest says 'not read'; another guest with no sample in force does not (3 guests on screen)",
			LAY.statsNotRead(t, "a", null, 3) === true && LAY.statsNotRead(t, "b", null, 3) === false && LAY.statsNotRead(t, "c", old, 3) === false && LAY.readsFailing(t, 3) === false,
			JSON.stringify({ a: LAY.statsNotRead(t, "a", null, 3), b: LAY.statsNotRead(t, "b", null, 3), failing: LAY.readsFailing(t, 3) }));
		check("N5: with the only guest on screen failing, the reads count as failing", LAY.readsFailing(t, 1) === true);
		LAY.noteStatsRead(t, "a", false, 150);
		check("N5: a second failure of the same guest is not a failure of the reads (still one guest), and its failure keeps its first time",
			LAY.readsFailing(t, 3) === false && t.fails.get("a") === 100, JSON.stringify([...t.fails]));
		LAY.noteStatsRead(t, "b", false, 200);
		check("N5: two different guests failed in a row: the reads are failing; a guest not yet read again says 'not read' (no sample in force)",
			LAY.readsFailing(t, 3) === true && LAY.statsNotRead(t, "c", old, 3) === true && LAY.statsNotRead(t, "c", null, 3) === true && t.fails.get("b") === 200);
		check("N5: a guest whose last read succeeded with no figures (none) never says 'not read', even while the reads are failing",
			LAY.statsNotRead(t, "d", none, 3) === false);
		LAY.noteStatsRead(t, "c", true, 300);
		check("N5: a success clears that guest's failure and the run of failures; another guest's own failure stays",
			LAY.readsFailing(t, 3) === false && LAY.statsNotRead(t, "c", null, 3) === false && LAY.statsNotRead(t, "a", null, 3) === true && LAY.statsNotRead(t, "e", null, 3) === false,
			JSON.stringify({ fails: [...t.fails], run: [...t.run] }));
		LAY.noteStatsRead(t, "a", true, 400);
		check("N5: a guest's own read that works clears its 'not read'", LAY.statsNotRead(t, "a", null, 3) === false && !t.fails.has("a"));
		const v = LAY.statsReads(); LAY.noteStatsRead(v, "a", false, 10); const s1 = v.runSince; LAY.noteStatsRead(v, "b", false, 20); const s2 = v.runSince; LAY.noteStatsRead(v, "a", true, 30);
		check("N5: the run's start (the figures' aging: the drawing limit, 'flow data stale') is set by the first failed read after one that worked, kept by later failures and cleared by a read that works",
			s1 === 10 && s2 === 10 && v.runSince === null, JSON.stringify([s1, s2, v.runSince]));
		const u = LAY.statsReads(); LAY.noteStatsRead(u, "gone", false, 1); LAY.noteStatsRead(u, "x", false, 2);
		LAY.pruneStatsReads(u, [{ uuid: "x", name: "x-01" }]);
		check("N5: a guest that left the fleet is pruned from the failures and from the run", !u.fails.has("gone") && u.fails.has("x") && !u.run.has("gone") && u.run.has("x"),
			JSON.stringify({ fails: [...u.fails], run: [...u.run] }));
	}
}

// ---- Atlas phase 3 Task 10 (design P3-7 and "pull a lane forward"): rate bands, the pulled lane and the NIC note ----
// Rulings: bands only on MEASURED flows (kind "net", the vm-stats send and receive figures), never on the job flows (their rates are
// fixed, not measured); a sample past 3 min (Task 21's aged window) has no band (ruling T10-Q1: it still moves, dimmed and slowed, as
// Task 21 ruled, and stops at the adaptive limit); three bands, each with a glyph and a word (never colour alone).
// (R13-4, the owner's decision of 2026-12-22 on Codex 013's advice: the trails are dropped. flowTrail became flowBand, which gives the band
// only, and a band carries no trail length: the three checks below changed accordingly.)
{
	const fnOk = ["rateBand", "flowBand", "pulledLane", "nicNote"].every((k) => typeof LAY[k] === "function");
	check("T10: rateBand, flowBand, pulledLane, nicNote and RATE_BANDS exist (R13-4: no flowTrail)", fnOk && Array.isArray(LAY.RATE_BANDS) && !("flowTrail" in LAY), Object.keys(LAY).join(","));
	const B = Array.isArray(LAY.RATE_BANDS) ? LAY.RATE_BANDS : [];
	const band = fnOk ? LAY.rateBand : () => undefined, flowBand = fnOk ? LAY.flowBand : () => undefined;
	check("T10: exactly three rate bands, each with its own glyph and word, rising in speed, the last unbounded; no band carries a trail length (R13-4)",
		B.length === 3 && new Set(B.map((b) => b.glyph)).size === 3 && new Set(B.map((b) => b.word)).size === 3 && B.every((b) => typeof b.glyph === "string" && b.glyph && typeof b.word === "string" && b.word)
		&& B[0].speed < B[1].speed && B[1].speed < B[2].speed && B.every((b) => !("trail" in b)) && B[0].upTo < B[1].upTo && B[2].upTo === Infinity, JSON.stringify(B));
	const keyOf = (m) => band(m)?.key ?? null;
	check("T10: a measured rate falls in exactly one band at its boundaries (upTo inclusive); nothing at or under the motion threshold, nothing for no sample",
		B.length === 3 && keyOf(LAY.NET_MIN_MIB) === null && keyOf(0) === null && keyOf(null) === null && keyOf(NaN) === null && keyOf("3") === null
		&& keyOf(LAY.NET_MIN_MIB + 0.001) === B[0].key && keyOf(B[0].upTo) === B[0].key && keyOf(B[0].upTo + 0.001) === B[1].key && keyOf(B[1].upTo) === B[1].key && keyOf(B[1].upTo + 0.001) === B[2].key && keyOf(1e6) === B[2].key,
		JSON.stringify([LAY.NET_MIN_MIB, B[0]?.upTo, B[1]?.upTo].map((m) => [m, keyOf(m), keyOf(m + 0.001)])));
	const fresh = flowBand({ kind: "net", mib: 5, aged: false }), aged = flowBand({ kind: "net", mib: 5, aged: true }), job = flowBand({ kind: "backup", mib: null, aged: false }),
		ctl = flowBand({ kind: "control", aged: false }), still = flowBand({ kind: "net", mib: 0.01, aged: false });
	check("T10: a band only on a measured flow (kind net) with a sample up to 3 min old; never on a job or control flow, an aged sample, or a rate under the threshold",
		fresh?.key === keyOf(5) && fresh !== null && aged === null && job === null && ctl === null && still === null,
		JSON.stringify({ fresh, aged, job, ctl, still }));

	// The pulled lane: the guests STANDING on its tray (placed on it) rise with it; a multi-homed guest on another tray stays where it is
	const ref = (k, d) => { const x = MOCK_NETWORKS.find((y) => y.name === k); return { device: d, network: x.name, network_uuid: x.uuid }; };
	const vmsP = [
		{ name: "p-a", uuid: "u-pa", power_state: "Running", tags: [], networks: [ref("backend", 0)] },
		{ name: "p-b", uuid: "u-pb", power_state: "Running", tags: [], networks: [ref("lan", 0), ref("backend", 1)] },
		{ name: "p-c", uuid: "u-pc", power_state: "Running", tags: [], networks: [ref("backend", 0), ref("dmz", 1)] },
		{ name: "p-d", uuid: "u-pd", power_state: "Running", tags: [], networks: [ref("lan", 0)] },
	];
	const rP = vmsP.map((v) => buildRow(v, undefined)), LP = layoutScene({ rows: rP, networks: MOCK_NETWORKS });
	const bk = `net:${MOCK_NETWORKS.find((y) => y.name === "backend").uuid}`;
	const pl = fnOk ? LAY.pulledLane(LP, bk) : null;
	check("T10: pulledLane raises ONE tray by 0.8 over 620 ms, with exactly the guests placed on it (a guest whose primary tray is another stays put)",
		pl?.key === bk && pl.lift === 0.8 && pl.ms === 620 && JSON.stringify([...(pl.guests ?? [])].sort()) === JSON.stringify(["u-pa", "u-pc"]) && LAY.LANE_PULL?.lift === 0.8,
		JSON.stringify(pl));
	check("T10: pulledLane of a lane the layout does not hold (or none) is null: nothing rises", fnOk && LAY.pulledLane(LP, "net:gone") === null && LAY.pulledLane(LP, null) === null);
	const note = (r) => (fnOk ? LAY.nicNote(r, MOCK_NETWORKS) : undefined);
	// (final fix wave item 7, Codex 010-02: changed on purpose) the note names each NIC by the device number Xen Orchestra REPORTS, as the
	// Inspector does ("nic 0"), never device + 1: an operator following "nic 1" from one view to the other must land on the same network
	check("T10: the NIC note of a multi-NIC guest: 'nic <device> · <network name>' per NIC in device order (the reported device, as the Inspector names it), joined by ' / '; a one-NIC guest has none",
		note(rP[1]) === "nic 0 · lan / nic 1 · backend" && note(rP[2]) === "nic 0 · backend / nic 1 · dmz" && note(rP[0]) === "" && note(buildRow({ name: "x", uuid: "u-x", power_state: "Running", tags: [], networks: [] }, undefined)) === "",
		JSON.stringify(rP.map(note)));
	const odd = buildRow({ name: "y", uuid: "u-y", power_state: "Running", tags: [], networks: [{ device: 3, network: "", network_uuid: MOCK_NETWORKS.find((y) => y.name === "dmz").uuid }, { device: 1, network_uuid: "u-unknown" }] }, undefined);
	check("T10: the NIC note takes the device number and the network's name from data (the networks list when the NIC carries none), never invents one",
		note(odd) === "nic 1 · unnamed network / nic 3 · dmz", JSON.stringify(note(odd)));
	// (final fix wave item 7, Codex 010-02, final review M4) non-contiguous, reordered and missing device numbers: a missing number is
	// "nic ?" (after the numbered ones), never a position that could repeat another NIC's number; the shared word is model.js nicId
	const dmzU = MOCK_NETWORKS.find((y) => y.name === "dmz").uuid, lanU = MOCK_NETWORKS.find((y) => y.name === "lan").uuid;
	const gaps = buildRow({ name: "z", uuid: "u-z", power_state: "Running", tags: [], networks: [{ device: 3, network: "lan", network_uuid: lanU }, { network: "dmz", network_uuid: dmzU }, { device: 0, network: "backend", network_uuid: "u-b" }, { device: "", network: "x", network_uuid: "u-x" }] }, undefined);
	check("final fix wave item 7: the NIC note keeps the reported numbers when they are non-contiguous and the input reordered (device order), and a NIC with no number reads 'nic ?', never a position (no number repeats)",
		note(gaps) === "nic 0 · backend / nic 3 · lan / nic ? · dmz / nic ? · x" && typeof MODEL.nicId === "function" && MODEL.nicId(0) === "nic 0" && MODEL.nicId("2") === "nic 2" && MODEL.nicId(undefined) === "nic ?" && MODEL.nicId(-1) === "nic ?" && MODEL.nicId(1.5) === "nic ?",
		JSON.stringify(note(gaps)));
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
