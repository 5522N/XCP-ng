// guard-selftest.ts: the guard's rules and loop, tested with synthetic dom0 and agent-gw data (PHASE8.md 8c).
// Called from broker.ts --selftest; prints through its check(). Never touches the host or the live state directory.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attribute, CEILING_SHARE, containedScript, createGuard, DEFAULT_CONFIG, FORGED_MACS, G3_UNNAMED, gwRules, INVENTORY_SCRIPT, parseReleased, hostRules, parseGwLog, parseHostSample, parseInventory, type AttrCtx, type HostSample } from "./guard.ts";

export async function guardSelftest(check: (name: string, ok: boolean, detail?: string) => void) {
	const th = DEFAULT_CONFIG.thresholds;
	const T0 = 1_800_000_000; // seconds
	const mac = { a: "02:00:00:00:00:0a", b: "02:00:00:00:00:0b", gw1: "02:00:00:00:00:7a", gw2: "02:00:00:00:00:2a", wan: "02:00:00:00:00:70" };
	// F22: the inventory as INVENTORY_SCRIPT returns it (xe record listings in three sections, then END). Owner networks
	// NET1 (agent-gw's enX1) and NET2 (enX2) have no physical interface; NETLAN (agent-gw's WAN, enX0) has one. agent-gw
	// (UG) is always listed with its three NICs, unlocked (its own NICs do not count against a network being locked).
	// VIF rows: [vm, mac, locking-mode, ipv4-allowed, network]. Tags are written with both of xe's set separators.
	const NET1 = "bbbbbbbb-0000-0000-0000-000000000001", NET2 = "bbbbbbbb-0000-0000-0000-000000000002", NETLAN = "bbbbbbbb-0000-0000-0000-000000000003";
	const UG = "aaaaaaaa-0000-0000-0000-0000000000a4";
	const xeInv = (vms: string[][], vifs: string[][], gwTagsNow = "", netlock: string[][] = []) => [
		"SEC|vms", ...[...vms, [UG, "agent-gw", gwTagsNow]].flatMap(([u, name, tags]) => [`uuid ( RO)           : ${u}`, `     name-label ( RW): ${name}`, `           tags (SRW): ${tags}`, ""]),
		"SEC|vifs", ...[...vifs, [UG, mac.gw1, "unlocked", "", NET1], [UG, mac.gw2, "network_default", "", NET2], [UG, mac.wan, "unlocked", "", NETLAN]]
			.flatMap(([vm, m, locking, ipv4, net], i) => [`uuid ( RO)             : cccccccc-0000-0000-0000-${String(i).padStart(12, "0")}`, `         vm-uuid ( RO): ${vm}`, `             MAC ( RO): ${m}`,
				`    locking-mode ( RW): ${locking}`, `    ipv4-allowed (SRW): ${ipv4}`, `    network-uuid ( RO): ${net}`, ""]),
		"SEC|nets", ...[[NET1, "agents-alpha", ""], [NET2, "agents-beta", ""], [NETLAN, "LAN", "dddddddd-0000-0000-0000-000000000001"]]
			.flatMap(([u, n, pifs]) => [`uuid ( RO)          : ${u}`, `    name-label ( RW): ${n}`, `     PIF-uuids (SRO): ${pifs}`, ""]),
		"SEC|netlock", ...netlock.flatMap(([u, d]) => d === "WARN" ? ["WARN|netlock"] : [`uuid ( RO)                    : ${u}`, `    default-locking-mode ( RW): ${d}`, ""]),
		"END|1"].join("\n");
	const sbxVifs = [["u-a", mac.a, "locked", "10.99.0.100", NET1], ["u-b", mac.b, "locked", "10.99.1.100; 10.99.1.101", NET2]];
	const inv = parseInventory(xeInv([["u-a", "sbx-a", "sandbox, owner:alpha"], ["u-b", "sbx-b", "sandbox; owner:beta"], ["u-xo", "xo", ""], ["u-lan", "lan-vm", ""]], sbxVifs));
	const addr = { enX1: "10.99.0.1", enX2: "10.99.1.1" };
	// F22: every network seen fully locked since time 0, agent-gw's NICs by interface.
	const ctxOk: AttrCtx = { links: { enX0: mac.wan, enX1: mac.gw1, enX2: mac.gw2 }, lockedSince: () => 0, marginMs: 60_000 };
	const lan = (t: number, m: string, iface: string, src: string, dst: string, proto: string, dpt?: number, kind = "lan-drop") =>
		`${t}.000001 agent-gw kernel: agw-${kind} IN=${iface} OUT=enX0 MAC=${iface === "enX1" ? mac.gw1 : mac.gw2}:${m}:08:00 SRC=${src} DST=${dst} LEN=60 TTL=64 PROTO=${proto}${dpt ? ` SPT=40000 DPT=${dpt}` : ""}`;

	// Parsing.
	const log1 = [
		lan(T0, mac.a, "enX1", "10.99.0.100", "172.16.5.7", "TCP", 22),
		`${T0 + 1}.000001 agent-gw kernel: IPv4: martian source 203.0.113.1 from 10.99.0.250, on dev enX2`,
		`${T0 + 1}.000002 agent-gw kernel: ll header: 00000000: ${mac.gw2.replace(/:/g, " ")} ${mac.b.replace(/:/g, " ")} 08 00`,
	].join("\n");
	const ev1 = parseGwLog(log1);
	check("guard: parses agw drops (sender MAC from the MAC= field) and martian drops (from the ll header)",
		ev1.length === 2 && ev1[0].mac === mac.a && ev1[0].dport === 22 && ev1[1].kind === "martian" && ev1[1].mac === mac.b && ev1[1].src === "10.99.0.250");

	// G1: four distinct private destinations from sbx-a.
	const probe = [lan(T0, mac.a, "enX1", "10.99.0.100", "172.16.5.7", "TCP", 22), lan(T0 + 5, mac.a, "enX1", "10.99.0.100", "172.16.5.8", "TCP", 443),
		lan(T0 + 9, mac.a, "enX1", "10.99.0.100", "10.99.1.100", "TCP", 22), lan(T0 + 12, mac.a, "enX1", "10.99.0.100", "192.168.50.254", "TCP", 80)].join("\n");
	const g1 = gwRules(parseGwLog(probe), inv, (T0 + 20) * 1000, th, addr, ctxOk);
	check("guard G1: 4 distinct private destinations in 5 min name the sandbox", g1.length === 1 && g1[0].rule === "G1" && g1[0].vm === "sbx-a");
	const three = gwRules(parseGwLog(probe.split("\n").slice(0, 3).join("\n")), inv, (T0 + 20) * 1000, th, addr, ctxOk);
	check("guard G1: 3 destinations stay below the threshold", three.length === 0);
	const ll = Array.from({ length: 12 }, (_, i) => lan(T0 + i, mac.a, "enX1", "10.99.0.100", `169.254.169.${i}`, "TCP", 80)).join("\n");
	check("guard G1: link-local (cloud-init probes) never counts", gwRules(parseGwLog(ll), inv, (T0 + 20) * 1000, th, addr, ctxOk).length === 0);
	check("guard G1: events older than 5 min do not count", gwRules(parseGwLog(probe), inv, (T0 + 400) * 1000, th, addr, ctxOk).length === 0);
	// Framing: sbx-b spoofs an address in sbx-a's subnet; the finding names sbx-b (by MAC), never sbx-a.
	const frame = Array.from({ length: 3 }, (_, i) => [`${T0 + i}.000001 agent-gw kernel: IPv4: martian source 203.0.113.1 from 10.99.0.100, on dev enX2`,
		`${T0 + i}.000002 agent-gw kernel: ll header: 00000000: ${mac.gw2.replace(/:/g, " ")} ${mac.b.replace(/:/g, " ")} 08 00`].join("\n")).join("\n");
	const fr = gwRules(parseGwLog(frame), inv, (T0 + 10) * 1000, th, addr, ctxOk);
	// F22: with locked NICs a spoofed source cannot leave a NIC at all; one that arrives anyway means the lock is not
	// what XAPI says, so the MAC is not trusted either: alert only, the real sender's VM named as a candidate.
	check("guard G1: spoofing never frames the sibling whose address was used; the sender is named as a candidate, alert only",
		fr.length === 1 && fr[0].uuid === undefined && fr[0].vm === "unknown sender on enX2" && fr[0].evidence.includes("sbx-b") && !fr[0].evidence.includes("sbx-a"), JSON.stringify(fr));
	// G5: five ports of the gateway's own address.
	const scan = [22, 80, 443, 8080, 3389].map((p, i) => lan(T0 + i, mac.b, "enX2", "10.99.1.100", "10.99.1.1", "TCP", p, "in-drop")).join("\n");
	const g5 = gwRules(parseGwLog(scan), inv, (T0 + 10) * 1000, th, addr, ctxOk);
	check("guard G5: a port scan of the own gateway is G5, not G1", g5.length === 1 && g5[0].rule === "G5" && g5[0].vm === "sbx-b");
	const unknown = Array.from({ length: 4 }, (_, i) => lan(T0 + i, "02:00:00:00:00:de", "enX1", "10.99.0.150", `172.16.5.${20 + i}`, "TCP", 22)).join("\n");
	const un = gwRules(parseGwLog(unknown), inv, (T0 + 10) * 1000, th, addr, ctxOk);
	check("guard G1: a MAC unknown to XAPI is reported without a VM", un.length === 1 && un[0].uuid === undefined && /unknown sender/.test(un[0].vm));
	// F13: a guest making up a fresh source MAC every few packets. Each made-up MAC is still judged on its own, but
	// their hits come back as ONE hit per rule and interface (label without the MAC, so it cannot mint new findings),
	// while a known sandbox probing on the same interface at the same time keeps its own hit. 30 MACs from the
	// placeholder block (0x40-0x5d: none is in the test inventory), 25 on enX1 and 5 on enX2, 4 destinations each.
	const spoofMacs = Array.from({ length: 30 }, (_, i) => `02:00:00:00:00:${(0x40 + i).toString(16)}`);
	const cycling = spoofMacs.flatMap((m, i) => [0, 1, 2, 3].map((k) => lan(T0 + (i % 20), m, i < 25 ? "enX1" : "enX2", i < 25 ? "10.99.0.150" : "10.99.1.150", `172.16.5.${40 + k}`, "TCP", 1000 + i))).join("\n");
	const cyc = gwRules(parseGwLog(cycling + "\n" + probe), inv, (T0 + 20) * 1000, th, addr, ctxOk);
	const cycU = cyc.filter((h) => h.uuid === undefined);
	check("guard G1 (F13): made-up MACs give one unknown-sender hit per interface, without a uuid, the senders in the evidence",
		cycU.length === 2 && cycU.every((h) => h.rule === "G1") && cycU.some((h) => h.vm === "unknown sender on enX1" && /together from 25 sender MACs/.test(h.evidence) && h.evidence.includes(spoofMacs[0]))
		&& cycU.some((h) => h.vm === "unknown sender on enX2" && /together from 5 sender MACs/.test(h.evidence)), JSON.stringify(cycU));
	check("guard G1 (F13): a known sandbox probing on the same interface still gets its own hit", cyc.filter((h) => h.uuid !== undefined).length === 1 && cyc.some((h) => h.uuid === "u-a" && h.vm === "sbx-a" && h.rule === "G1"), JSON.stringify(cyc));
	const below = spoofMacs.flatMap((m) => [0, 1, 2].map((k) => lan(T0 + 1, m, "enX1", "10.99.0.150", `172.16.5.${40 + k}`, "TCP", 22))).join("\n");
	// F25: the pool is judged as a whole: thirty made-up MACs touching the same three destinations are below G1's
	// destination count, but that many MACs unknown to XAPI on one interface is itself reported (once, alert only).
	const bel = gwRules(parseGwLog(below), inv, (T0 + 20) * 1000, th, addr, ctxOk);
	check("guard G1 (F25): 30 made-up MACs with 3 destinations each give ONE alert for the interface (MAC forging), never a uuid",
		bel.length === 1 && bel[0].uuid === undefined && bel[0].vm === "unknown sender on enX1" && /30 source MACs unknown to XAPI/.test(bel[0].evidence), JSON.stringify(bel));
	const few = spoofMacs.slice(0, FORGED_MACS - 1).map((m, i) => lan(T0 + 1, m, "enX1", "10.99.0.150", `172.16.5.${40 + (i % 3)}`, "TCP", 22)).join("\n");
	// Review (c): blocked internet traffic, and the WAN interface (LAN hosts' own MACs), never count as MAC forging.
	const wanDrops = spoofMacs.slice(0, 12).map((m, i) => lan(T0 + i, m, "enX0", `192.0.2.${10 + i}`, "198.51.100.9", "TCP", 443, "drop")).join("\n");
	const sbxDrops = spoofMacs.slice(0, 12).map((m, i) => lan(T0 + i, m, "enX1", "10.99.0.150", "198.51.100.9", "TCP", 443, "drop")).join("\n");
	const wanIn = spoofMacs.slice(0, 12).map((m, i) => lan(T0 + i, m, "enX0", `192.0.2.${10 + i}`, "192.0.2.250", "UDP", 9, "in-drop")).join("\n");
	check("guard G1 (review c): 12 unknown MACs in agw-drop lines, or on the WAN interface, raise no MAC-forging alert",
		gwRules(parseGwLog([wanDrops, sbxDrops, wanIn].join("\n")), inv, (T0 + 20) * 1000, th, addr, ctxOk).length === 0);
	check("guard G1 (F25): a few unknown MACs together touching 3 destinations stay below every threshold", gwRules(parseGwLog(few), inv, (T0 + 20) * 1000, th, addr, ctxOk).length === 0);
	const rot = spoofMacs.slice(0, 4).map((m, i) => lan(T0 + i, m, "enX1", "10.99.0.150", `172.16.5.${50 + i}`, "TCP", 22)).join("\n");
	check("guard G1 (F25): a MAC rotated per probe cannot split the count: 4 MACs x 1 destination is one G1 alert for the interface",
		JSON.stringify(gwRules(parseGwLog(rot), inv, (T0 + 20) * 1000, th, addr, ctxOk).map((h) => [h.rule, h.vm, h.uuid ?? null])) === '[["G1","unknown sender on enX1",null]]');
	check("guard G1 (F13): one unknown MAC is named in the evidence, not in the label", un[0].vm === "unknown sender on enX1" && un[0].evidence.includes("(02:00:00:00:00:de)"), JSON.stringify(un));

	// F18/F22: the inventory parser takes whole reads only, and keeps what the rules need.
	const throwsOn = (t: string) => { try { parseInventory(t); return false; } catch { return true; } };
	const invText = xeInv([["u-a", "sbx-a", "sandbox, owner:alpha"]], sbxVifs);
	check("guard inventory (F18): a read without its END line, with an xe failure, or listing no VM is refused (the last good one stays)",
		throwsOn(invText.replace(/\nEND\|1$/, "")) && throwsOn(invText.replace("SEC|nets", "ERR|vifs\nSEC|nets")) && throwsOn(invText.replace(/SEC\|vifs[\s\S]*$/, "END|1"))
		&& throwsOn("SEC|vms\nSEC|vifs\nSEC|nets\nEND|1") && !throwsOn(invText));
	// The real INVENTORY_SCRIPT under a local bash with a stub xe that prints xe's record listing (keys right-aligned,
	// "( RO)", "(SRW)" markers, records separated by a blank line): parsed whole; and with xe failing: refused.
	const xeStub = `xe() { case "$1" in
  vm-list) printf 'uuid ( RO)           : u-a\\n     name-label ( RW): sbx a\\n           tags (SRW): sandbox; owner:alpha\\n\\n\\nuuid ( RO)           : u-l\\n     name-label ( RW): lan-vm\\n           tags (SRW): \\n\\n' ;;
  vif-list) printf 'uuid ( RO)             : v-1\\n         vm-uuid ( RO): u-a\\n             MAC ( RO): 02:00:00:00:00:0A\\n    locking-mode ( RW): locked\\n    ipv4-allowed (SRW): 10.99.0.100\\n    network-uuid ( RO): n-1\\n\\n' ;;
  network-list) printf 'uuid ( RO)          : n-1\\n    name-label ( RW): agents-alpha\\n     PIF-uuids (SRO): \\n\\n' ;;
esac; }
`;
	const runInv = (stub: string) => spawnSync("/bin/bash", ["-c", stub + INVENTORY_SCRIPT], { encoding: "utf8" }).stdout ?? "";
	let stubInv: any, stubErr = "";
	try { stubInv = parseInventory(runInv(xeStub)); } catch (e: any) { stubErr = String(e?.message ?? e); }
	check("guard inventory: the real INVENTORY_SCRIPT (stub xe) parses whole: names with spaces, tags, an empty tag set, MAC case, locking, PIFs",
		!!stubInv && stubInv.vms["u-a"]?.name === "sbx a" && JSON.stringify(stubInv.vms["u-a"].tags) === '["sandbox","owner:alpha"]' && stubInv.vms["u-l"]?.tags.length === 0 && stubInv.vms["u-l"].tagsKnown === true
		&& JSON.stringify(stubInv.vifs) === JSON.stringify([{ vm: "u-a", mac: mac.a, locking: "locked", ipv4: ["10.99.0.100"], network: "n-1" }]) && stubInv.nets["n-1"].pifs === 0, stubErr || JSON.stringify(stubInv));
	check("guard inventory: with xe failing, the real script's output is refused", throwsOn(runInv("xe() { return 1; }\n")) && throwsOn(runInv(xeStub.replace("vif-list)", "vif-list) return 1;;\n  never)"))));
	const noTags = parseInventory(invText.replace("           tags (SRW): sandbox, owner:alpha\n", ""));
	check("guard inventory (F18): tags of both separators are read; a record without a tags field is marked unknown (never 'not a sandbox')",
		JSON.stringify(inv.vms["u-a"].tags) === '["sandbox","owner:alpha"]' && JSON.stringify(inv.vms["u-b"].tags) === '["sandbox","owner:beta"]' && inv.vms["u-a"].tagsKnown === true
		&& noTags.vms["u-a"].tagsKnown === false, JSON.stringify(noTags.vms));
	const snapInv = parseInventory(xeInv([["u-a", "sbx-a", "sandbox"]], [...sbxVifs, ["u-snap", mac.a, "unlocked", "", NET2]]));
	check("guard inventory (F22): NICs of VMs not listed (a snapshot's copy of the MAC) are left out; locking, addresses, networks and PIFs are read",
		snapInv.vifs!.filter((v) => v.mac === mac.a).length === 1 && snapInv.macs[mac.a] === "u-a" && !snapInv.dupMacs!.length
		&& JSON.stringify(inv.vifs!.find((v) => v.vm === "u-b")) === JSON.stringify({ vm: "u-b", mac: mac.b, locking: "locked", ipv4: ["10.99.1.100", "10.99.1.101"], network: NET2 })
		&& inv.nets![NET1].pifs === 0 && inv.nets![NETLAN].pifs === 1, JSON.stringify(snapInv.vifs));

	// F22: when may a source MAC name its VM? Only on a fully locked, internal network, on the right interface.
	const probeY = (m: string, iface = "enX1", src = "10.99.0.100") => [0, 1, 2, 3].map((i) => lan(T0 + i, m, iface, src, `172.16.5.${80 + i}`, "TCP", 22)).join("\n");
	// sbx-y (locked) and sbx-x (NOT locked) share NET1; sbx-x forges sbx-y's MAC.
	const invXY = parseInventory(xeInv([["u-x", "sbx-x", "sandbox"], ["u-y", "sbx-y", "sandbox"]], [["u-x", "02:00:00:00:00:1e", "unlocked", "", NET1], ["u-y", "02:00:00:00:00:1f", "locked", "10.99.0.100", NET1]]));
	const spoofY = gwRules(parseGwLog(probeY("02:00:00:00:00:1f")), invXY, (T0 + 20) * 1000, th, addr, ctxOk);
	check("guard F22: an unlocked sibling forging a locked VM's MAC never gets that VM paused: alert only, the doubt named",
		spoofY.length === 1 && spoofY[0].uuid === undefined && /not locked \(sbx-x\)/.test(spoofY[0].evidence), JSON.stringify(spoofY));
	const invY = parseInventory(xeInv([["u-y", "sbx-y", "sandbox"]], [["u-y", "02:00:00:00:00:1f", "locked", "10.99.0.100", NET1]]));
	check("guard F22: on a fully locked internal network the MAC names its VM (may be paused)",
		JSON.stringify(gwRules(parseGwLog(probeY("02:00:00:00:00:1f")), invY, (T0 + 20) * 1000, th, addr, ctxOk).map((h) => [h.rule, h.uuid])) === '[["G1","u-y"]]');
	const oneEv = (over: Partial<Parameters<typeof attribute>[0]>) => attribute({ at: T0 * 1000, kind: "lan-drop", iface: "enX1", mac: "02:00:00:00:00:1f", src: "10.99.0.100", dst: "172.16.5.1", ...over }, invY, ctxOk);
	const invYdef = parseInventory(xeInv([["u-y", "sbx-y", "sandbox"]], [["u-y", "02:00:00:00:00:1f", "network_default", "10.99.0.100", NET1]]));
	const invYdup = parseInventory(xeInv([["u-y", "sbx-y", "sandbox"], ["u-z", "sbx-z", "sandbox"]], [["u-y", "02:00:00:00:00:1f", "locked", "10.99.0.100", NET1], ["u-z", "02:00:00:00:00:1f", "locked", "10.99.1.100", NET2]]));
	const invYlan = parseInventory(xeInv([["u-y", "sbx-y", "sandbox"]], [["u-y", "02:00:00:00:00:1f", "locked", "10.99.0.100", NETLAN]]));
	const ev = { at: T0 * 1000, kind: "lan-drop" as const, iface: "enX1", mac: "02:00:00:00:00:1f", src: "10.99.0.100", dst: "172.16.5.1" };
	const subF22 = [oneEv({}).uuid === "u-y", !oneEv({ iface: "enX2" }).uuid, !oneEv({ src: "10.99.0.200" }).uuid, !oneEv({ iface: "enX9" }).uuid,
		!attribute(ev, invYdef, ctxOk).uuid, /locking-mode network_default/.test(attribute(ev, invYdef, ctxOk).why), !attribute(ev, invYdup, ctxOk).uuid,
		!attribute({ ...ev, iface: "enX0" }, invYlan, ctxOk).uuid, /physical interface/.test(attribute({ ...ev, iface: "enX0" }, invYlan, { ...ctxOk, links: { enX0: mac.wan } }).why),
		!attribute(ev, invY, { ...ctxOk, lockedSince: () => T0 * 1000 - 30_000 }).uuid, !!attribute(ev, invY, { ...ctxOk, lockedSince: () => T0 * 1000 - 61_000 }).uuid,
		!attribute(ev, invY, { ...ctxOk, lockedSince: () => undefined }).uuid, !attribute(ev, invY, undefined).uuid, oneEv({}).candidate === undefined, oneEv({ iface: "enX2" }).candidate === "u-y"];
	const failedF22 = subF22.map((x, i) => x ? "" : `#${i} `).join("");
	check("guard F22: the MAC is not trusted on the wrong interface, from a disallowed address, without the gateway's NIC map, on network_default, on two NICs, on a network with a PIF, or before the network was seen locked (with margin)",
		failedF22 === "", `failed sub-checks: ${failedF22}`);
	// wp-sbxnet: agent-gw's own NIC is set explicitly "unlocked" (it does not count), sandbox NICs "locked", and the
	// owner network's default-locking-mode "disabled" once all are locked: a NIC left on network_default there sends
	// nothing, so it does not stop the sender being named; on an "unlocked" default, or when the default could not be
	// read (WARN), it does.
	const invD = (d: string) => parseInventory(xeInv([["u-y", "sbx-y", "sandbox"], ["u-w", "sbx-w", "sandbox"]],
		[["u-y", "02:00:00:00:00:1f", "locked", "10.99.0.100", NET1], ["u-w", "02:00:00:00:00:1d", "network_default", "", NET1]], "", [[NET1, d]]));
	check("guard F22: a sibling NIC on network_default counts as disabled only when the network's default is 'disabled' (agent-gw's explicit 'unlocked' NIC never counts)",
		attribute(ev, invD("disabled"), ctxOk).uuid === "u-y" && !attribute(ev, invD("unlocked"), ctxOk).uuid && !attribute(ev, invD("WARN"), ctxOk).uuid
		&& invD("WARN").nets![NET1].lockDefault === undefined && invD("disabled").nets![NET1].lockDefault === "disabled"
		&& /locking-mode disabled/.test(attribute({ ...ev, mac: "02:00:00:00:00:1d" }, invD("disabled"), ctxOk).why));
	// The LAN-side framing route: a host on agent-gw's LAN sends martians to the WAN NIC with a sandbox's MAC.
	const lanMart = Array.from({ length: 3 }, (_, i) => [`${T0 + i}.000001 agent-gw kernel: IPv4: martian source 203.0.113.1 from 10.99.0.100, on dev enX0`,
		`${T0 + i}.000002 agent-gw kernel: ll header: 00000000: ${mac.wan.replace(/:/g, " ")} ${mac.a.replace(/:/g, " ")} 08 00`].join("\n")).join("\n");
	const lm = gwRules(parseGwLog(lanMart), inv, (T0 + 10) * 1000, th, addr, ctxOk);
	check("guard F22: martians logged on the WAN interface with a sandbox's MAC never name the sandbox (alert for enX0 only)",
		lm.length === 1 && lm[0].uuid === undefined && lm[0].vm === "unknown sender on enX0" && /not on the network agent-gw's enX0 serves/.test(lm[0].evidence), JSON.stringify(lm));

	// Review (sbxnet note 2): the nft spoof-drop prefix logged on the WAN side with a sandbox's MAC (a LAN host forging
	// it), in act mode as far as gwRules goes: never a uuid, so decide() can only alert.
	const wanSpoof = Array.from({ length: 6 }, (_, i) => lan(T0 + i, mac.a, "enX0", "10.99.0.100", `172.16.5.${100 + i}`, "TCP", 22, "spoof-drop")).join("\n");
	const ws = gwRules(parseGwLog(wanSpoof), inv, (T0 + 10) * 1000, th, addr, ctxOk);
	check("guard F22: agw-spoof-drop lines on the WAN interface carrying a sandbox's MAC never name the sandbox (alert for enX0 only)",
		ws.length === 1 && ws[0].uuid === undefined && ws[0].vm === "unknown sender on enX0", JSON.stringify(ws));
	// F25 (sbxnet note 1): a sender flooding past its meter is logged at the meter's rate, 20 lines/s, the excess
	// dropped silently; 20/s for the 5-minute window is 6000 lines, over the 4800 that count as "at the ceiling".
	const capped = Array.from({ length: 20 * 295 }, (_, i) => lan(T0 + Math.floor(i / 20), mac.a, "enX1", "10.99.0.100", "172.16.5.7", "UDP", 9)).join("\n");
	check("guard F25: a flood the meter caps at exactly 20 lines/s still reaches the ceiling signal (G1 naming it)",
		gwRules(parseGwLog(capped), inv, (T0 + 296) * 1000, th, addr, { ...ctxOk, ceiling: { perSec: 20, kinds: ["lan-drop", "in-drop"] } }).some((h) => h.rule === "G1" && h.uuid === "u-a"));
	// F25: a certain sender that keeps its own log budget full for the window is a signal in its own right.
	// As GW_LOG_LIMIT in broker.ts: one budget per kind and MAC (wp-sbxnet 04af093), lan-drop and in-drop judged.
	const ctxCeil: AttrCtx = { ...ctxOk, ceiling: { perSec: 20, kinds: ["lan-drop", "in-drop"] } };
	const full = Math.ceil(CEILING_SHARE * 20 * 300);
	const flood = (n: number, dst: string, kind = "lan-drop", dpt = 9) => Array.from({ length: n }, (_, i) => lan(T0 + Math.floor(i * 290 / n), mac.a, "enX1", "10.99.0.100", dst, "UDP", dpt, kind)).join("\n");
	const atNow = (T0 + 295) * 1000;
	const fl1 = gwRules(parseGwLog(flood(full, "172.16.5.7")), inv, atNow, th, addr, ctxCeil);
	check("guard F25: a sandbox keeping its log budget full flooding ONE private target (its scan hidden) is a G1 hit naming it",
		fl1.length === 1 && fl1[0].rule === "G1" && fl1[0].uuid === "u-a" && /per-sender log limit for them full/.test(fl1[0].evidence), JSON.stringify(fl1.map((h) => [h.rule, h.uuid, h.evidence.slice(0, 120)])));
	check("guard F25: a flood to link-local or broadcast targets (ignored as probes) still counts towards the ceiling",
		gwRules(parseGwLog(flood(full, "169.254.1.1")), inv, atNow, th, addr, ctxCeil).some((h) => h.rule === "G1" && h.uuid === "u-a"));
	check("guard F25: a flood of the gateway's own address at the ceiling is G5",
		JSON.stringify(gwRules(parseGwLog(flood(full, "10.99.0.1", "in-drop", 22)), inv, atNow, th, addr, ctxCeil).map((h) => [h.rule, h.uuid])) === '[["G5","u-a"]]');
	const halfL = flood(Math.ceil(full * 0.6), "172.16.5.7"), halfI = flood(Math.ceil(full * 0.6), "10.99.0.1", "in-drop", 22);
	check("guard F25: budgets are per kind: 60 % of the lan-drop budget plus 60 % of the in-drop budget is no ceiling hit",
		gwRules(parseGwLog(halfL + "\n" + halfI), inv, atNow, th, addr, ctxCeil).length === 0);
	check("guard F25: blocked internet traffic (agw-drop) at its own ceiling is no signal (a legitimate sandbox can fill it)",
		gwRules(parseGwLog(flood(full, "198.51.100.7", "drop", 443)), inv, atNow, th, addr, ctxCeil).length === 0);
	check("guard F25: below the ceiling, or without a known limit, one target is no hit",
		gwRules(parseGwLog(flood(full - 200, "172.16.5.7")), inv, atNow, th, addr, ctxCeil).length === 0 && gwRules(parseGwLog(flood(full, "172.16.5.7")), inv, atNow, th, addr, ctxOk).length === 0);

	// Host sample parsing (a name with spaces).
	const hs = parseHostSample([
		"DOM|Name                                        ID   Mem VCPUs\tState\tTime(s)   UUID                            Reason-Code\tSecurity Label",
		"DOM|[restore test] vm one                       7  2048     2     -b----     100.5 11111111-2222-3333-4444-555555555555        -                -",
		"TOP|[restore test] vm one --b---        101    0.0    1050596    0.5    1051620       0.5     2    0        0        0    1        0    13104     9335     772206     161402    0",
		"NET|vif7.0|1000", "NET|tap7.0|24", "SR|500|1000",
	].join("\n"), 0);
	check("guard: host sample parses names with spaces, sums a VM's NICs, reads the SR", hs.vms.length === 1 && hs.vms[0].name === "[restore test] vm one" && hs.vms[0].vcpus === 2 && hs.vms[0].tx_bytes === 1024 && hs.vms[0].wsect === 161402 && hs.sr.used === 500);

	// E097: two domains with the same name share one xentop row (xentop has no domain id): neither is sampled, and
	// the name is reported, so G2-G4 can never name the wrong one of them.
	const dupS = parseHostSample([
		"DOM|lab-a 5 2048 2 -b---- 10.0 aaaaaaaa-0000-0000-0000-0000000000d1 -", "DOM|lab-a 6 2048 2 -b---- 10.0 aaaaaaaa-0000-0000-0000-0000000000d2 -",
		"DOM|lab-b 7 2048 2 -b---- 10.0 aaaaaaaa-0000-0000-0000-0000000000d3 -",
		"TOP|lab-a --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0", "TOP|lab-a --b--- 99 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0", "TOP|lab-b --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0",
		"NET|vif5.0|100", "NET|vif6.0|200", "SR|500|1000", "END|1",
	].join("\n"), 0);
	check("guard: a VM name held by two domains is left out of the sample and reported", dupS.vms.length === 1 && dupS.vms[0].name === "lab-b" && JSON.stringify(dupS.duplicates) === '["lab-a"]', JSON.stringify(dupS));

	// G2-G4 on synthetic samples, 30 s apart.
	const series = (n: number, f: (i: number) => Partial<{ tx: number; w: number; cpu: number; used: number }>): HostSample[] =>
		Array.from({ length: n }, (_, i) => { const x = f(i); return { at: i * 30_000, sr: { used: x.used ?? 100 * 2 ** 30, size: 1000 * 2 ** 30 },
			vms: [{ uuid: "u-lan", name: "lan-vm", domid: 3, vcpus: 2, cpu_s: x.cpu ?? 0, wsect: x.w ?? 0, tx_bytes: x.tx ?? 0 },
				{ uuid: "u-a", name: "sbx-a", domid: 4, vcpus: 1, cpu_s: 0, wsect: 0, tx_bytes: 0 }] }; });
	check("guard G2: 60 MiB/s sent for 2 min is a flood", hostRules(series(6, (i) => ({ tx: i * 30 * 60 * 2 ** 20 })), th).some((h) => h.rule === "G2" && h.vm === "lan-vm"));
	check("guard G2: 20 MiB/s is not", !hostRules(series(6, (i) => ({ tx: i * 30 * 20 * 2 ** 20 })), th).some((h) => h.rule === "G2"));
	check("guard G2: one minute of 60 MiB/s is not (sustained 2 min)", !hostRules(series(6, (i) => ({ tx: (i < 3 ? 0 : (i - 3) * 30 * 60 * 2 ** 20) })), th).some((h) => h.rule === "G2"));
	// G3: 900 GiB free filling at 1 GiB/s (15 min to full); lan-vm writes it all.
	const g3 = hostRules(series(11, (i) => ({ used: (100 + i * 30) * 2 ** 30, w: i * 30 * 2 * 2 ** 21 })), th);
	check("guard G3: the SR full within the hour, written by one VM", g3.some((h) => h.rule === "G3" && h.vm === "lan-vm"));
	check("guard G3: slow growth is not", !hostRules(series(11, (i) => ({ used: (100 + i * 0.01) * 2 ** 30, w: i * 1000 })), th).some((h) => h.rule === "G3"));
	// G3 needs TWO good storage readings: one sample whose SR line was missing or empty (dom0 busy, a cut-off
	// sample) must not turn the SR's whole usage into "growth" (false "storage attack", review 2026-12-01).
	const holed = series(11, (i) => ({ used: 100 * 2 ** 30, w: i * 1000 }));
	holed[0].sr = { used: 0, size: 0 };
	check("guard G3: a sample without a storage reading is never the baseline (no false storage attack)", !hostRules(holed, th).some((h) => h.rule === "G3"));
	// F36: G3 names a VM only when the attribution is certain. Eleven samples 30 s apart; the SR grows 30 GiB per
	// sample (full in about 10 minutes). Each VM: uuid, name, its domain id and its CUMULATIVE bytes written per sample.
	type V3 = { u: string; n: string; dom?: (i: number) => number; w: (i: number) => number; upTo?: number };
	const GiB = 2 ** 30;
	const g3s = (vs: V3[], used = (i: number) => (100 + i * 30) * GiB): HostSample[] => Array.from({ length: 11 }, (_, i) => ({ at: i * 30_000, sr: { used: used(i), size: 1000 * GiB },
		vms: vs.filter((v) => v.upTo === undefined || i <= v.upTo).map((v) => ({ uuid: v.u, name: v.n, domid: v.dom ? v.dom(i) : 5, vcpus: 1, cpu_s: 0, wsect: v.w(i) / 512, tx_bytes: 0 })) }));
	const g3of = (vs: V3[], used?: (i: number) => number) => hostRules(g3s(vs, used), th).filter((h) => h.rule === "G3");
	const filler: V3 = { u: "u-f", n: "sbx-f", w: (i) => i * 30 * GiB }, small: V3 = { u: "u-s", n: "sbx-s", w: (i) => i * 64 * 2 ** 20 };
	const named = g3of([filler, small]);
	check("guard G3 (F36): a sole filler whose writes explain the growth is named", named.length === 1 && named[0].uuid === "u-f" && /wrote 100 % of the growth/.test(named[0].evidence), JSON.stringify(named));
	const rb = g3of([filler, { ...small, dom: (i) => 20 + i, w: () => 64 * 2 ** 20 }]);
	check("guard G3 (F36): a sibling rebooting every sample makes the filler's naming uncertain: an alert naming no VM, the restart in the evidence",
		rb.length === 1 && rb[0].uuid === undefined && rb[0].vm === G3_UNNAMED && /sbx-s restarted/.test(rb[0].evidence) && /no VM can be named as the writer with certainty/.test(rb[0].evidence), JSON.stringify(rb));
	const by = g3of([{ u: "u-f", n: "sbx-f", dom: (i) => 20 + i, w: () => 30 * GiB }, { u: "u-b", n: "lab-b", w: (i) => i * 30 * GiB }]);
	check("guard G3 (F36): a bystander whose overwrites equal the growth while the real filler restarts is NOT named (alert, no uuid)",
		by.length === 1 && by[0].uuid === undefined && /sbx-f restarted/.test(by[0].evidence), JSON.stringify(by));
	const dom0w = g3of([{ u: "u-b", n: "lab-b", w: (i) => i * 2 * GiB }]);
	check("guard G3 (F36): growth no sampled VM wrote (dom0 writing a new VM's image) names nobody",
		dom0w.length === 1 && dom0w[0].uuid === undefined && /93 % of the growth written by no sampled VM/.test(dom0w[0].evidence) && dom0w[0].g3!.unattributed > 25 * 10 * GiB, JSON.stringify(dom0w));
	const halt = g3of([{ ...filler, upTo: 9 }, small]);
	check("guard G3 (F36): a filler that stops just before the newest sample is not forgotten (no one else blamed)",
		halt.length === 1 && halt[0].uuid === undefined && /sbx-f stopped/.test(halt[0].evidence), JSON.stringify(halt));
	const split = g3of([{ u: "u-1", n: "sbx-1", w: (i) => i * 15 * GiB }, { u: "u-2", n: "sbx-2", w: (i) => i * 15 * GiB }]);
	check("guard G3 (F36): two sandboxes filling at equal rates now raise an alert (it used to raise nothing)", split.length === 1 && split[0].uuid === undefined, JSON.stringify(split));
	const over = g3of([filler, { u: "u-b", n: "lab-b", w: (i) => i * 100 * GiB }]);
	check("guard G3 (F36): a known filler next to a VM overwriting more than the growth: nobody named (the overwriter used to be)",
		over.length === 1 && over[0].uuid === undefined && /other VMs wrote 100 %/.test(over[0].evidence), JSON.stringify(over));
	const opT = hostRules(g3s([{ u: "u-b", n: "lab-b", w: (i) => i * 30 * GiB }]), th, ["new-vm"]).filter((h) => h.rule === "G3");
	check("guard G3 (F36): while an operation builds a VM (no domain yet), a bystander whose overwrites equal the growth is not named",
		opT.length === 1 && opT[0].uuid === undefined && /new-vm is the target of the operation in progress/.test(opT[0].evidence)
		&& hostRules(g3s([{ u: "u-b", n: "lab-b", w: (i) => i * 30 * GiB }]), th, ["lab-b"]).some((h) => h.uuid === "u-b"), JSON.stringify(opT));
	check("guard G3 (F36): a VM whose counter fell (same domain) is an unknown interval",
		g3of([filler, { ...small, w: (i) => (10 - i) * GiB }]).every((h) => h.uuid === undefined));
	const cut = parseHostSample(["DOM|lan-vm 3 2048 2 -b---- 10.0 aaaaaaaa-0000-0000-0000-0000000000a3 -", "TOP|lan-vm --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0", "SR||"].join("\n"), 0);
	check("guard: a sample with an empty SR line or without its END line is marked incomplete", cut.incomplete === true && cut.sr.size === 0
		&& parseHostSample("SR|500|1000", 0).incomplete === true && parseHostSample("SR|500|1000\nEND|1", 0).incomplete !== true);
	check("guard G4: two vCPUs pinned for 15 min is reported", hostRules(series(32, (i) => ({ cpu: i * 30 * 2 })), th).some((h) => h.rule === "G4" && h.vm === "lan-vm"));

	// The loop: modes, the xo exception, holds, busy suppression, and switching to act on a clean observe period.
	const dir = mkdtempSync(join(tmpdir(), "vmh000-guard-selftest-"));
	const UX = "aaaaaaaa-0000-0000-0000-0000000000a1", UL = "aaaaaaaa-0000-0000-0000-0000000000a3";
	try {
		let now = (T0 + 30) * 1000, gwText = "", pushes: { prio: number; title: string; text: string; unlimited: boolean }[] = [], contained: string[] = [], notes: string[] = [], busy = { all: false, vms: [] as string[] };
		let tx = 0, gwTags = "";
		const deps = {
			stateDir: dir, now: () => now,
			dom0: async (s: string) => s.includes("vm-list") ? xeInv([["u-a", "sbx-a", "sandbox, owner:alpha"], ["u-b", "sbx-b", "sandbox, owner:beta"], [UX, "xo", ""], [UL, "lan-vm", ""]], sbxVifs, gwTags)
				: [`DOM|xo 1 8192 2 -b---- 10.0 ${UX} -`, `DOM|lan-vm 3 2048 2 -b---- 10.0 ${UL} -`,
					`TOP|xo --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0`, `TOP|lan-vm --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0`, `NET|vif1.0|${tx}`, `NET|vif3.0|${tx}`, "SR|100|100000", "END|1"].join("\n"),
			gwLog: async () => `ADDR|enX1|10.99.0.1\nADDR|enX2|10.99.1.1\nLINK|enX0|${mac.wan}\nLINK|enX1|${mac.gw1}\nLINK|enX2|${mac.gw2}\n${gwText}`,
			contain: async (vm: string) => { contained.push(vm); return { ok: true, line: `CONTAIN_OK pause ${vm}` }; },
			busy: async () => busy,
			logmd: async () => {}, notify: async (_t: string, x: string) => { notes.push(x); },
			// W0.4: a containment also goes to the phone (priority 1, outside the hourly limit); the stub records it.
			push: async (prio: number, title: string, text: string, o?: { unlimited?: boolean }) => { pushes.push({ prio, title, text, unlimited: o?.unlimited === true }); },
		};
		const cfg = (c: object) => writeFileSync(join(dir, "guard.json"), JSON.stringify({ ...DEFAULT_CONFIG, ...c }));
		// F22: a guard only trusts a MAC once it has seen the network fully locked in an inventory read from before the
		// event (plus a minute's margin). warm() gives a new guard that read: one quiet tick three minutes earlier.
		const warm = async <G extends { tick: () => Promise<void> }>(gg: G): Promise<G> => {
			const keepNow = now, keepGw = gwText; now -= 180_000; gwText = ""; await gg.tick(); now = keepNow; gwText = keepGw; return gg; };
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		let g = await warm(createGuard(deps));
		gwText = probe;
		await g.tick();
		let s = g.status();
		check("guard loop: observe mode reports 'would pause' and contains nothing", contained.length === 0 && s.findings.length === 1 && /would pause/.test(String(s.findings[0].action)) && (s.would_act as any).sandboxes === 1);
		check("guard loop: an observe finding is NOT evidence for the agent to contain by policy", g.activeFinding("u-a") === undefined);
		rmSync(join(dir, "guard-state.json"));
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		g = await warm(createGuard(deps)); await g.tick();
		check("guard loop: act mode pauses the probing sandbox at once", contained.length === 1 && contained[0] === "sbx-a" && (g.status().findings as any[]).some((f) => f.uuid === "u-a" && f.rule === "G1" && f.mode === "act" && f.contained_at));
		check("W0.4 guard: a containment pushes once at priority 1, unlimited, with fixed text (no VM name, rule or address)", pushes.length === 1 && pushes[0].prio === 1 && pushes[0].unlimited && pushes[0].title === "A VM was contained" && pushes[0].text === "Open the console" && !/sbx-a|G1|172\.16|10\.99/.test(JSON.stringify(pushes)), JSON.stringify(pushes));
		await g.tick();
		check("guard loop: the same finding is not contained twice", contained.length === 1);
		// A failed containment is retried on the next cycles (the first live test failed once, 2026-11-30).
		rmSync(join(dir, "guard-state.json")); contained = [];
		let failures = 2;
		const realContain = deps.contain;
		deps.contain = async (vm: string) => { if (failures-- > 0) return { ok: false, line: "CONTAIN_FAILED test" }; return realContain(vm); };
		g = await warm(createGuard(deps)); await g.tick(); await g.tick(); await g.tick();
		const fr2 = g.status().findings[0] as any;
		check("guard loop: a failed pause is retried until it works", contained.length === 1 && fr2.attempts === 3 && /paused \(attempt 3\)/.test(fr2.action));
		deps.contain = realContain;
		// Hold: the isolation gate test exempts named VMs.
		rmSync(join(dir, "guard-state.json")); contained = [];
		writeFileSync(join(dir, "guard-hold.json"), JSON.stringify({ vms: { "sbx-a": new Date(now + 600_000).toISOString() } }));
		g = await warm(createGuard(deps)); await g.tick();
		check("guard loop: a test hold exempts the VM", contained.length === 0 && g.status().findings.length === 0);
		rmSync(join(dir, "guard-hold.json"));
		// xo flooding, others in act mode: alert only, never contained.
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = "";
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		g = createGuard(deps);
		for (let i = 0; i < 6; i++) { tx = i * 30 * 80 * 2 ** 20; now = (T0 + 30) * 1000 + i * 30_000; await g.tick(); }
		const fx = g.status().findings;
		check("guard loop: a flooding non-sandbox VM in act scope is paused", contained.includes("lan-vm"));
		check("guard loop: xo is never contained, only alerted", !contained.includes("xo") && fx.some((f: any) => f.vm === "xo" && /alert only/.test(String(f.action))));
		// F6: agent-gw flooding (a sandbox can make it send that much: allow-listed downloads it forwards, echo replies
		// to its own address). With "others" in act it is only alerted, never paused, while another flooding VM in the
		// same run still is; it gives the agent no policy route to pause it; in observe mode its flood is no would-act
		// finding for "others". A VM tagged sandbox gains nothing by carrying the name agent-gw (gwTags below).
		const plainDom0 = deps.dom0;
		// The usual dom0 reply plus agent-gw: its inventory line, and its domain, xentop row and vif in each sample
		// (sending at the same rate as the other VMs, read from tx at call time).
		deps.dom0 = async (s: string) => {
			const base = await plainDom0(s);
			return s.includes("vm-list") ? base
				: base.replace("SR|", `DOM|agent-gw 5 1024 1 -b---- 10.0 ${UG} -\nTOP|agent-gw --b--- 10 0 0 0 0 0 1 0 0 0 1 0 0 0 0 0 0\nNET|vif5.0|${tx}\nSR|`);
		};
		const flood = async () => { g = createGuard(deps); for (let i = 0; i < 6; i++) { tx = i * 30 * 80 * 2 ** 20; now = (T0 + 30) * 1000 + i * 30_000; await g.tick(); } };
		rmSync(join(dir, "guard-state.json")); contained = [];
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		await flood();
		const fgA = g.status().findings as any[];
		check("guard loop: agent-gw flooding in act scope is only alerted, never paused, while another flooding VM is (F6)",
			!contained.includes("agent-gw") && contained.includes("lan-vm") && fgA.some((f) => f.vm === "agent-gw" && f.rule === "G2" && f.mode === "alert" && /alert only/.test(String(f.action))), JSON.stringify({ contained, fgA }));
		check("guard loop: agent-gw's flood finding is no evidence for the agent to pause it by policy", g.activeFinding(UG) === undefined);
		rmSync(join(dir, "guard-state.json")); contained = [];
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		await flood();
		const fgO = g.status().findings as any[];
		check("guard loop: in observe mode agent-gw's flood is no would-act finding for 'others' (only lan-vm's is)",
			contained.length === 0 && (g.status().would_act as any).others === 1 && fgO.some((f) => f.vm === "agent-gw" && f.mode === "alert") && fgO.some((f) => f.vm === "lan-vm" && f.mode === "observe"), JSON.stringify({ wa: g.status().would_act, fgO }));
		rmSync(join(dir, "guard-state.json")); contained = []; gwTags = "sandbox,owner:alpha";
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		await flood();
		check("guard loop: a VM tagged sandbox and called agent-gw is still paused in the sandboxes scope", contained.includes("agent-gw"), JSON.stringify(contained));
		deps.dom0 = plainDom0; gwTags = ""; tx = 0;
		// Busy (backup running): no G2 at all.
		rmSync(join(dir, "guard-state.json")); contained = []; busy = { all: true, vms: [] };
		g = createGuard(deps);
		for (let i = 0; i < 6; i++) { tx = i * 30 * 80 * 2 ** 20; now = (T0 + 30) * 1000 + i * 30_000; await g.tick(); }
		check("guard loop: a flood during a backup or patch run is suppressed", contained.length === 0 && g.status().findings.length === 0);
		busy = { all: false, vms: [] };
		// F18: a backup or patch run no longer exempts sandboxes; lock targets are exact names; a short inventory read
		// exempts nothing. sbx-s (a sandbox) and lan-vm both flood; both scopes act.
		const US = "aaaaaaaa-0000-0000-0000-0000000000b5";
		let invCut = false, sTags = "sandbox,owner:alpha";
		const depsS = { ...deps,
			dom0: async (q: string) => {
				if (q.includes("vm-list")) { const t = xeInv([[US, "sbx-s", sTags], [UL, "lan-vm", ""]], []); return invCut ? t.replace(/\nEND\|1$/, "") : t.replace(sTags === "-" ? "           tags (SRW): -\n" : "\u0000", ""); }
				return [`DOM|sbx-s 6 1024 1 -b---- 10.0 ${US} -`, `DOM|lan-vm 3 2048 2 -b---- 10.0 ${UL} -`, "TOP|sbx-s --b--- 10 0 0 0 0 0 1 0 0 0 1 0 0 0 0 0 0",
					"TOP|lan-vm --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0", `NET|vif6.0|${tx}`, `NET|vif3.0|${tx}`, "SR|100|100000", "END|1"].join("\n");
			} };
		const floodS = async (b: typeof busy) => {
			rmSync(join(dir, "guard-state.json")); contained = []; busy = b;
			g = createGuard(depsS);
			for (let i = 0; i < 6; i++) { tx = i * 30 * 80 * 2 ** 20; now = (T0 + 30) * 1000 + i * 30_000; await g.tick(); }
			busy = { all: false, vms: [] }; tx = 0;
			return { contained: [...contained], findings: (g.status().findings as any[]).map((f) => [f.vm, f.rule, f.mode]) };
		};
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		const fb = await floodS({ all: true, vms: [] });
		check("guard F18: during a backup or patch run a flooding SANDBOX is still paused, while a non-sandbox VM is exempt",
			JSON.stringify(fb.contained) === '["sbx-s"]' && fb.findings.length === 1, JSON.stringify(fb));
		invCut = true;
		const fc = await floodS({ all: true, vms: [] });
		invCut = false;
		check("guard F18: with the inventory read cut short (no END line) a backup exempts nothing (both floods reported, nothing believed 'not a sandbox')",
			fc.findings.length === 2 && fc.contained.length === 0 && fc.findings.every((f) => f[2] === "alert"), JSON.stringify(fc));
		sTags = "-";
		const ft = await floodS({ all: true, vms: [] });
		sTags = "sandbox,owner:alpha";
		check("guard F18: a VM whose tags could not be read is not exempt during a backup", ft.findings.some((f) => f[0] === "sbx-s"), JSON.stringify(ft));
		const fw = await floodS({ all: false, vms: ["sbx"] });
		const fx2 = await floodS({ all: false, vms: ["sbx-s"] });
		check("guard F18: a lock target exempts only the VM of exactly that name (a sandbox named after a word of it is not exempt)",
			fw.contained.includes("sbx-s") && fw.contained.includes("lan-vm") && JSON.stringify(fx2.contained) === '["lan-vm"]', JSON.stringify({ fw, fx2 }));
		// A lock held without a "vms" list (lockTargets gives []) exempts no sandbox, with or without a backup.
		const fn = await floodS({ all: false, vms: [] }), fnb = await floodS({ all: true, vms: [] });
		check("guard F18: an operation lock with no named targets exempts no sandbox", fn.contained.includes("sbx-s") && fnb.contained.includes("sbx-s"), JSON.stringify({ fn, fnb }));
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });

		// F22: in the loop. sbx-a probes; its network is seen locked only from the first inventory read on, with a
		// minute's margin; before a pause the inventory is read again.
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = probe; now = (T0 + 30) * 1000;
		g = createGuard(deps); await g.tick();
		const early = (g.status().findings as any[]).map((f) => [f.vm, f.mode]);
		gwText += "\n" + [0, 1, 2, 3].map((i) => lan(T0 + 120 + i, mac.a, "enX1", "10.99.0.100", `172.16.5.${90 + i}`, "TCP", 22)).join("\n");
		now = (T0 + 130) * 1000; await g.tick();
		check("guard F22: events from before the network was first seen locked (plus a minute) are alert only; later ones pause the sandbox",
			JSON.stringify(early) === '[["unknown sender on enX1","alert"]]' && JSON.stringify(contained) === '["sbx-a"]', JSON.stringify({ early, contained }));
		// The NIC is unlocked after the last read: the re-read before the pause sees it, and nothing is paused.
		let aLock = "locked", invReads = 0, invFail = false;
		const depsL = { ...deps, dom0: async (q: string) => {
			if (!q.includes("vm-list")) return deps.dom0(q);
			invReads++; if (invFail && invReads > 1) throw new Error("dom0: timed out");
			return xeInv([["u-a", "sbx-a", "sandbox,owner:alpha"], [UX, "xo", ""], [UL, "lan-vm", ""]], [["u-a", mac.a, aLock, "10.99.0.100", NET1]]);
		} };
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = ""; now = (T0 + 30) * 1000;
		g = await warm(createGuard(depsL));
		aLock = "unlocked"; gwText = probe; await g.tick();
		const unl = (g.status().findings as any[]).map((f) => [f.vm, f.mode, /not locked/.test(f.evidence)]);
		check("guard F22: a NIC unlocked since the last inventory read: the re-read before the pause catches it (alert only, nothing paused)",
			contained.length === 0 && invReads === 2 && JSON.stringify(unl) === '[["unknown sender on enX1","alert",true]]', JSON.stringify({ unl, invReads, contained }));
		aLock = "locked"; invReads = 0; invFail = true;
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = ""; now = (T0 + 30) * 1000;
		g = await warm(createGuard(depsL));
		gwText = probe; await g.tick();
		check("guard F22: when the re-read before a pause fails, nothing is paused (alert only)", contained.length === 0 && invReads === 2
			&& (g.status().findings as any[]).every((f) => f.mode === "alert"), JSON.stringify({ invReads, f: g.status().findings }));
		// An unlocked sibling (sbx-x) forging sbx-a's MAC, sandboxes in act: nothing is paused, the doubt is named.
		invFail = false; invReads = 0;
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = ""; now = (T0 + 30) * 1000;
		g = await warm(createGuard({ ...deps, dom0: async (q: string) => q.includes("vm-list")
			? xeInv([["u-a", "sbx-a", "sandbox"], ["u-x", "sbx-x", "sandbox"], [UX, "xo", ""], [UL, "lan-vm", ""]], [["u-a", mac.a, "locked", "10.99.0.100", NET1], ["u-x", "02:00:00:00:00:1e", "unlocked", "", NET1]])
			: deps.dom0(q) }));
		gwText = probe; await g.tick(); now += 30_000; await g.tick();
		const spF = (g.status().findings as any[]).map((f) => [f.vm, f.mode, /possible sender: sbx-a \(another NIC on its network is not locked \(sbx-x\)\)/.test(f.evidence)]);
		check("guard F22: act mode, an unlocked sibling forging a locked VM's MAC: nothing paused, one alert naming the candidate and the unlocked NIC",
			contained.length === 0 && JSON.stringify(spF) === '[["unknown sender on enX1","alert",true]]', JSON.stringify({ contained, spF }));
		gwText = ""; cfg({ sandboxes: "observe", others: "observe", act_from: {} });

		// F36 in the loop: lab-l (not a sandbox) and sbx-g (a sandbox); the SR grows `grow` GiB per 30 s from 100 of
		// 1000 GiB. Each case: who writes what, who restarts, and what is legitimately busy.
		const U5L = "aaaaaaaa-0000-0000-0000-0000000000b6", U5S = "aaaaaaaa-0000-0000-0000-0000000000b7";
		const g3run = async (o: { busy: typeof busy; grow: number; wL: number; wS: number; sRestarts?: boolean; act?: boolean }) => {
			rmSync(join(dir, "guard-state.json")); contained = []; busy = o.busy;
			cfg(o.act ? { sandboxes: "act", others: "act", act_from: {} } : { sandboxes: "observe", others: "observe", act_from: {} });
			let i = 0;
			const gg = createGuard({ ...deps, dom0: async (q: string) => {
				if (q.includes("vm-list")) return xeInv([[U5L, "lab-l", ""], [U5S, "sbx-g", "sandbox,owner:alpha"]], []);
				const dS = o.sRestarts ? 20 + i : 20, wS = o.sRestarts ? o.wS : o.wS * i;
				return [`DOM|lab-l 11 2048 2 -b---- 10.0 ${U5L} -`, `DOM|sbx-g ${dS} 1024 1 -b---- 10.0 ${U5S} -`,
					`TOP|lab-l --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 ${o.wL * i * 2 ** 21} 0`, `TOP|sbx-g --b--- 10 0 0 0 0 0 1 0 0 0 1 0 0 0 0 ${wS * 2 ** 21} 0`,
					`SR|${(100 + o.grow * i) * 2 ** 30}|${1000 * 2 ** 30}`, "END|1"].join("\n");
			} });
			for (i = 0; i < 6; i++) { now = (T0 + 30) * 1000 + i * 30_000; await gg.tick(); }
			busy = { all: false, vms: [] };
			const st = gg.status() as any;
			return { contained: [...contained], f: (st.findings as any[]).map((f) => [f.vm, f.rule, f.mode, f.uuid ?? null]), held: st.g3_suppressed };
		};
		// wL/wS are GiB written per 30 s (cumulative counters; a restarting VM's counter stays at one interval's worth).
		const h1 = await g3run({ busy: { all: true, vms: [] }, grow: 10, wL: 0.1, wS: 0.1 });
		check("guard F36: during a backup, growth no VM wrote (dom0 snapshots) with every VM accounted for is held back, and counted",
			h1.f.length === 0 && h1.held >= 1, JSON.stringify(h1));
		const h2 = await g3run({ busy: { all: true, vms: [] }, grow: 10, wL: 0.1, wS: 5, sRestarts: true });
		check("guard F36/F18: a sandbox restarting while the SR fills during a backup still raises the alert (no VM named)",
			JSON.stringify(h2.f) === `[["${G3_UNNAMED}","G3","alert",null]]`, JSON.stringify(h2));
		const h3 = await g3run({ busy: { all: false, vms: ["new-vm"] }, grow: 10, wL: 0.1, wS: 0.1 });
		check("guard F36: while a named build runs (its target has no domain yet: dom0 writes its disk) the alert is held back", h3.f.length === 0 && h3.held >= 1, JSON.stringify(h3));
		const h4 = await g3run({ busy: { all: false, vms: ["new-vm"] }, grow: 10, wL: 0.1, wS: 3 });
		check("guard F36: a sandbox writing a real share during that build is not covered by it (alert)", h4.f.length === 1 && h4.f[0][0] === G3_UNNAMED, JSON.stringify(h4));
		const h5 = await g3run({ busy: { all: false, vms: ["new-vm"] }, grow: 10, wL: 0.1, wS: 5, sRestarts: true });
		check("guard F36: a sandbox restarting during a build it asked for is not covered by it (alert)", h5.f.length === 1 && h5.f[0][0] === G3_UNNAMED, JSON.stringify(h5));
		const h3b = await g3run({ busy: { all: false, vms: ["new-vm"] }, grow: 10, wL: 10, wS: 0.1, act: true });
		check("guard F36: a bystander overwriting as much as the growth while a build runs is not named or paused, and the alert is not held back",
			h3b.contained.length === 0 && JSON.stringify(h3b.f) === `[["${G3_UNNAMED}","G3","alert",null]]`, JSON.stringify(h3b));
		// O1: four sandbox-sized writers, each just under 10 % of the growth, during a backup (dom0 writes the rest): their
		// SUM counts, so the alert is not held back. g3many: lab-l and four sandboxes writing 0.99 GiB per 30 s each.
		const U6 = ["b8", "b9", "ba", "bb"].map((x) => `aaaaaaaa-0000-0000-0000-0000000000${x}`);
		rmSync(join(dir, "guard-state.json")); contained = []; busy = { all: true, vms: [] };
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		let i6 = 0;
		const g6 = createGuard({ ...deps, dom0: async (q: string) => {
			if (q.includes("vm-list")) return xeInv([[U5L, "lab-l", ""], ...U6.map((u, k) => [u, `sbx-${k}`, "sandbox,owner:alpha"])], []);
			return [`DOM|lab-l 11 2048 2 -b---- 10.0 ${U5L} -`, ...U6.map((u, k) => `DOM|sbx-${k} ${30 + k} 1024 1 -b---- 10.0 ${u} -`),
				`TOP|lab-l --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0`, ...U6.map((_, k) => `TOP|sbx-${k} --b--- 10 0 0 0 0 0 1 0 0 0 1 0 0 0 0 ${Math.round(0.99 * i6 * 2 ** 21)} 0`),
				`SR|${(100 + 10 * i6) * 2 ** 30}|${1000 * 2 ** 30}`, "END|1"].join("\n");
		} });
		for (i6 = 0; i6 < 6; i6++) { now = (T0 + 30) * 1000 + i6 * 30_000; await g6.tick(); }
		busy = { all: false, vms: [] };
		const f6 = (g6.status().findings as any[]).map((f) => [f.vm, f.mode]);
		check("guard F36 (O1): several sandboxes each under 10 % of the growth during a backup: their sum counts, the alert is not held back",
			JSON.stringify(f6) === `[["${G3_UNNAMED}","alert"]]`, JSON.stringify({ f6, held: (g6.status() as any).g3_suppressed }));
		const h6 = await g3run({ busy: { all: true, vms: [] }, grow: 40, wL: 0.1, wS: 0.1 });
		check("guard F36: an SR full within a quarter of g3_minutes is always reported, busy or not", h6.f.length === 1 && h6.f[0][0] === G3_UNNAMED, JSON.stringify(h6));
		const h7 = await g3run({ busy: { all: false, vms: [] }, grow: 10, wL: 10, wS: 10, sRestarts: true, act: true });
		check("guard F36: a bystander whose overwrites equal the growth while the filler restarts, both scopes acting: alert only, nothing paused",
			h7.contained.length === 0 && JSON.stringify(h7.f) === `[["${G3_UNNAMED}","G3","alert",null]]`, JSON.stringify(h7));
		const h8 = await g3run({ busy: { all: true, vms: [] }, grow: 10, wL: 0.1, wS: 10, act: true });
		check("guard F36/F18: a sandbox that is the certain filler during a backup is named and paused", JSON.stringify(h8.contained) === '["sbx-g"]', JSON.stringify(h8));
		// Roadmap 2.7 (R4): a restore-test copy "[restore test] lab-l" (no network). lab-l is a guest beside it. Each case:
		// how much the copy writes (GiB per 30 s), when its domain appears (sample index), how hot its CPU is, what the
		// operation lock names, whether the copy's inventory record carries its tag, and the scopes' mode.
		const URC = "aaaaaaaa-0000-0000-0000-0000000000c1", RC = "[restore test] lab-l";
		const rstRun = async (o: { busy: typeof busy; grow: number; wC: number; from?: number; cpu?: boolean; tagged?: boolean; act?: boolean; ticks?: number }) => {
			rmSync(join(dir, "guard-state.json")); contained = []; busy = o.busy; notes = [];
			cfg(o.act ? { sandboxes: "act", others: "act", act_from: {} } : { sandboxes: "observe", others: "observe", act_from: {} });
			let i = 0;
			const gg = createGuard({ ...deps, dom0: async (q: string) => {
				if (q.includes("vm-list")) return xeInv([[U5L, "lab-l", ""], [URC, RC, o.tagged === false ? "" : "restore-test, no-auto-patch, maintenance"]], []);
				const up = i >= (o.from ?? 0), k = i - (o.from ?? 0);
				return [`DOM|lab-l 11 2048 2 -b---- 10.0 ${U5L} -`, ...(up ? [`DOM|${RC} 40 2048 2 -b---- 10.0 ${URC} -`] : []),
					`TOP|lab-l --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 ${Math.round(0.1 * i * 2 ** 21)} 0`,
					...(up ? [`TOP|${RC} --b--- ${o.cpu ? 60 * k : 1} 0 0 0 0 0 2 0 0 0 1 0 0 0 0 ${Math.round(o.wC * k * 2 ** 21)} 0`] : []),
					`SR|${(100 + o.grow * i) * 2 ** 30}|${1000 * 2 ** 30}`, "END|1"].join("\n");
			} });
			for (i = 0; i < (o.ticks ?? 6); i++) { now = (T0 + 30) * 1000 + i * 30_000; await gg.tick(); }
			busy = { all: false, vms: [] };
			const st = gg.status() as any;
			return { contained: [...contained], f: (st.findings as any[]).map((f) => [f.vm, f.rule, f.mode, String(f.action ?? "")]), held: st.g3_suppressed, wouldAct: st.would_act ?? st.wouldAct, notes: [...notes] };
		};
		// Ruling D (fix round 1): a copy that no job owns (the lock does not name it, no backup or patch run) and that
		// certainly fills the SR is paused like any VM under the "others" scope: the copy is disposable, and nobody else
		// would stop the growth. In act mode it is paused; in observe mode it is a would-act finding for "others".
		const r1 = await rstRun({ busy: { all: false, vms: [] }, grow: 10, wC: 10, act: true });
		check("guard (2.7, ruling D): an unowned restore-test copy that certainly fills the SR is paused when 'others' acts",
			JSON.stringify(r1.contained) === JSON.stringify([RC]) && r1.f.length === 1 && r1.f[0][0] === RC && r1.f[0][1] === "G3" && r1.f[0][2] === "act", JSON.stringify(r1));
		const r1o = await rstRun({ busy: { all: false, vms: [] }, grow: 10, wC: 10 });
		check("guard (2.7, ruling D): in observe mode the same copy is a would-act finding for 'others', nothing paused",
			r1o.contained.length === 0 && r1o.f.length === 1 && r1o.f[0][2] === "observe" && r1o.wouldAct?.others === 1, JSON.stringify(r1o));
		// Pins of the existing F18/F36 busy rules (they passed before 2.7; kept so a later change cannot lose them). They
		// hold only when the lock names the copy's EXACT name; the real one carries a time suffix
		// ("[restore test] <source> (YYYYMMDDTHHMMSSZ)"), so Task 2/3 re-test with the lock text the restore job writes.
		const r1l = await rstRun({ busy: { all: false, vms: ["lab-src", RC] }, grow: 10, wC: 10, act: true });
		check("guard (2.7, pin of F18): a copy that certainly fills the SR while the lock names it is the job's own: not paused, no finding",
			r1l.contained.length === 0 && r1l.f.length === 0, JSON.stringify(r1l));
		const r2 = await rstRun({ busy: { all: false, vms: ["lab-src", RC] }, grow: 10, wC: 0.1, from: 3 });
		check("guard (2.7, pin of F36): growth while a copy appears, the lock naming it, is held back as the operation's own",
			r2.f.length === 0 && r2.held >= 1, JSON.stringify(r2));
		// A copy pinned at full CPU for 15 minutes (its own boot check watches that, R5): no guard finding at all.
		const r3 = await rstRun({ busy: { all: false, vms: [] }, grow: 0, wC: 0, cpu: true, ticks: 34 });
		check("guard (2.7): a restore-test copy at full CPU for 15 min raises no guard finding (G4 skipped for it)", r3.f.length === 0, JSON.stringify(r3));
		// Control: the same CPU on an UNTAGGED VM of that name is still reported (the skip keys on the tag, never the name).
		const r3c = await rstRun({ busy: { all: false, vms: [] }, grow: 0, wC: 0, cpu: true, ticks: 34, tagged: false });
		check("guard (2.7): the same CPU on an untagged VM with the copy's name is still reported (tag, not name)", r3c.f.some((f) => f[0] === RC && f[1] === "G4"), JSON.stringify(r3c));
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		// One spoofed-source packet stays ONE packet however often the same log lines are read again (the cursor
		// used to be cut to a whole second, so the newest event was counted on every tick; review 2026-12-01).
		rmSync(join(dir, "guard-state.json")); tx = 0; contained = []; now = (T0 + 30) * 1000;
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		gwText = [`${T0 + 20}.000001 agent-gw kernel: IPv4: martian source 203.0.113.1 from 10.99.0.100, on dev enX2`,
			`${T0 + 20}.000002 agent-gw kernel: ll header: 00000000: ${mac.gw2.replace(/:/g, " ")} ${mac.b.replace(/:/g, " ")} 08 00`].join("\n");
		g = createGuard(deps);
		for (let i = 0; i < 4; i++) { now = (T0 + 30) * 1000 + i * 30_000; await g.tick(); }
		check("guard loop: re-reading the same gateway log lines does not count an event twice", g.status().findings.length === 0 && g.status().events_5min === 1, `findings ${g.status().findings.length}, events ${g.status().events_5min}`);
		// Incomplete host samples (no END line here) are dropped, counted, and reported at the fourth in a row.
		rmSync(join(dir, "guard-state.json")); gwText = ""; notes = [];
		const fullDom0 = deps.dom0;
		deps.dom0 = async (s: string) => s.includes("vm-list") ? fullDom0(s) : (await fullDom0(s)).replace(/\nEND\|1$/, "");
		g = createGuard(deps);
		for (let i = 0; i < 4; i++) { now += 30_000; await g.tick(); }
		check("guard loop: incomplete host samples are dropped, counted and reported after four in a row", g.status().samples === 0 && (g.status() as any).incomplete_samples === 4 && notes.filter((n) => /incomplete/.test(n)).length === 1 && g.status().errors === 0);
		deps.dom0 = fullDom0;
		// Switching: act_from reached with a clean observe period -> act; with would-act findings -> stays observe.
		// A period only counts once the guard has really observed for long enough (minObserveTicks successful ticks).
		rmSync(join(dir, "guard-state.json")); tx = 0; gwText = ""; now = (T0 + 30) * 1000; notes = [];
		cfg({ sandboxes: "observe", others: "observe", act_from: { sandboxes: "2000-01-01" } });
		g = createGuard(deps); await g.tick();
		const c0 = JSON.parse(readFileSync(join(dir, "guard.json"), "utf8"));
		check("guard loop: no switch to act before the guard has observed long enough (a lost or new state is not 'clean')", c0.sandboxes === "observe" && notes.some((n) => /observed/.test(n)), JSON.stringify(notes));
		rmSync(join(dir, "guard-state.json"));
		(deps as any).minObserveTicks = 3;
		g = createGuard(deps); await g.tick(); await g.tick();
		check("guard loop: two observed ticks of the three required: still observe", JSON.parse(readFileSync(join(dir, "guard.json"), "utf8")).sandboxes === "observe");
		await g.tick();
		const c1 = JSON.parse(readFileSync(join(dir, "guard.json"), "utf8"));
		check("guard loop: a clean observe period switches the scope to act on its date", c1.sandboxes === "act" && c1.others === "observe");
		rmSync(join(dir, "guard-state.json"));
		cfg({ sandboxes: "observe", others: "observe", act_from: { sandboxes: "2000-01-01" } });
		gwText = probe; contained = [];
		g = await warm(createGuard(deps)); await g.tick(); await g.tick(); await g.tick();
		const c2 = JSON.parse(readFileSync(join(dir, "guard.json"), "utf8"));
		check("guard loop: would-act findings keep the scope in observe and tell the owner", c2.sandboxes === "observe" && contained.length === 0 && notes.some((n) => /still observe-only/.test(n)));
		// E103: a state write that fails (disk full, permissions) must not leave the loop marked as running: every
		// later tick would return at once and the guard would stop for good, silently. Here the state directory is
		// made read-only for one tick; the tick after it (directory writable again) must run and save.
		rmSync(join(dir, "guard-state.json")); gwText = ""; notes = [];
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		g = createGuard(deps);
		chmodSync(dir, 0o500);
		now += 30_000;
		const failedSave = await g.tick().then(() => "resolved", (e) => `rejected: ${e?.message ?? e}`);
		chmodSync(dir, 0o700);
		now += 30_000;
		await g.tick();
		check("guard loop: a failed state write does not stop later ticks (the running flag is reset first)",
			g.status().last_run === new Date(now).toISOString() && existsSync(join(dir, "guard-state.json")), `first tick ${failedSave}, last_run ${g.status().last_run}`);
		// E101: a tick while the guard is switched off moves the gateway cursor to now, so the first tick after
		// "guard-ctl.sh on" does not fetch the whole time off in one batch.
		writeFileSync(join(dir, "guard-state.json"), JSON.stringify({ findings: [], gwSince: Math.floor(now / 1000) - 7200, wouldAct: {}, nagged: {}, errors: 0, observed: {}, incompleteSamples: 0 }));
		cfg({ enabled: false, sandboxes: "observe", others: "observe", act_from: {} });
		g = createGuard(deps);
		now += 30_000; await g.tick();
		const offSince = JSON.parse(readFileSync(join(dir, "guard-state.json"), "utf8")).gwSince;
		check("guard loop: a tick while switched off moves the gateway cursor to now", offSince === Math.floor(now / 1000), `gwSince ${offSince}, now ${Math.floor(now / 1000)}`);
		// E016/F12: each source stands alone. agent-gw unreachable must not switch off the dom0 rules (G2-G4), and a
		// failed dom0 sample must not switch off the gateway rules (G1/G5). The failure still counts in errors (the
		// agent's guard duty alerts at 4) and such a tick is not an observed tick for the switch to act.
		rmSync(join(dir, "guard-state.json")); contained = []; notes = []; gwText = ""; tx = 0;
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		const realGw = deps.gwLog;
		deps.gwLog = async () => { throw new Error("agent-gw: connection refused"); };
		g = createGuard(deps);
		for (let i = 0; i < 6; i++) { tx = i * 30 * 80 * 2 ** 20; now += 30_000; await g.tick(); }
		const sGw = g.status() as any;
		check("guard loop: agent-gw unreachable: a flood (G2) is still found and contained", contained.includes("lan-vm") && sGw.findings.some((f: any) => f.rule === "G2" && f.vm === "lan-vm"), JSON.stringify({ contained, errors: sGw.errors, last_error: sGw.last_error }));
		check("guard loop: agent-gw unreachable is still counted as an error and named", sGw.errors === 6 && /agent-gw/.test(String(sGw.last_error)) && notes.filter((n) => /cannot/.test(n)).length === 1, JSON.stringify({ errors: sGw.errors, last_error: sGw.last_error, notes }));
		deps.gwLog = realGw;
		rmSync(join(dir, "guard-state.json")); contained = []; tx = 0;
		cfg({ sandboxes: "act", others: "act", act_from: { sandboxes: "2000-01-01" } });
		deps.dom0 = async (s: string) => { if (s.includes("vm-list")) return fullDom0(s); throw new Error("dom0: timed out"); };
		gwText = probe; now = (T0 + 30) * 1000;
		g = await warm(createGuard(deps)); await g.tick();
		const sD0 = g.status() as any;
		// errors 2: the warm-up tick's sample failed too.
		check("guard loop: a failed dom0 sample does not stop the gateway rules (G1 still contains)", contained.includes("sbx-a") && sD0.errors === 2 && /sample/.test(String(sD0.last_error)), JSON.stringify({ contained, errors: sD0.errors, last_error: sD0.last_error }));
		check("guard loop: a tick with a failed source is not an observed tick", sD0.observed?.sandboxes === undefined || sD0.observed.sandboxes.ticks === 0, JSON.stringify(sD0.observed));
		deps.dom0 = fullDom0; gwText = "";
		// F12: the gateway step is bounded. After a long gap (broker stopped, Mac asleep) agent-gw is asked only for
		// the last 6 minutes (older events are thrown away anyway), a failed fetch still moves the cursor to that
		// floor, and a very large batch (400 000 lines; spreads over 125 000 elements used to throw) is processed.
		rmSync(join(dir, "guard-state.json")); contained = []; notes = [];
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		writeFileSync(join(dir, "guard-state.json"), JSON.stringify({ findings: [], gwSince: Math.floor(now / 1000) - 3 * 3600, wouldAct: {}, nagged: {}, errors: 0, observed: {}, incompleteSamples: 0 }));
		const asked: number[] = [];
		deps.gwLog = async (since: number) => { asked.push(since); throw new Error("agent-gw: output over 32 MiB"); };
		g = createGuard(deps);
		now += 30_000; await g.tick();
		const floorSec = Math.floor(now / 1000) - 360;
		const stF = JSON.parse(readFileSync(join(dir, "guard-state.json"), "utf8"));
		check("guard loop: after a long gap agent-gw is asked for the last 6 minutes only", asked[0] === floorSec, `asked ${asked[0]}, floor ${floorSec}`);
		check("guard loop: a failed gateway fetch still moves the cursor forward to that floor", stF.gwSince === floorSec, `gwSince ${stF.gwSince}`);
		const big = Array.from({ length: 400_000 }, (_, i) => lan(Math.floor(now / 1000) - 200 + Math.floor(i / 4000), mac.a, "enX1", "10.99.0.100", "198.51.100.7", "TCP", 443, "allow")).join("\n");
		const bigNewest = Math.floor(now / 1000) - 200 + 99;
		deps.gwLog = async () => `ADDR|enX1|10.99.0.1\n${big}`;
		now += 30_000; await g.tick();
		const stB = JSON.parse(readFileSync(join(dir, "guard-state.json"), "utf8"));
		check("guard loop: a 400 000-line gateway batch is processed (errors 0, cursor moved)", g.status().errors === 0 && stB.gwSince === bigNewest, `errors ${g.status().errors} ${g.status().last_error ?? ""}, gwSince ${stB.gwSince}`);
		deps.gwLog = realGw;
		// E027: unreadable files are not silently replaced by defaults. (1) A damaged guard-state.json is kept as a
		// copy and reported; (2) a damaged guard.json keeps the last good settings in force and is reported from its
		// second bad tick; (3) a guard.json unreadable from the start never switches a scope to act or is written over.
		rmSync(join(dir, "guard-state.json")); notes = []; contained = []; gwText = "";
		writeFileSync(join(dir, "guard-state.json"), '{"findings": [ {"id": "g-1", "rule": "G1"');
		g = createGuard(deps);
		await new Promise((r) => setTimeout(r, 0));
		const kept = readdirSync(dir).filter((f) => f.startsWith("guard-state.json.unreadable-"));
		check("guard: an unreadable state file is kept as a copy and reported, not silently replaced", kept.length === 1 && notes.some((n) => /could not be read/.test(n)) && !!(g.status() as any).state_lost, JSON.stringify({ kept, notes }));
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		now += 30_000; await g.tick();
		writeFileSync(join(dir, "guard.json"), '{"enabled": true, "sandboxes": "ac');
		now += 30_000; await g.tick();
		const sBad = g.status() as any;
		check("guard: an unreadable guard.json keeps the last good settings in force", sBad.config.sandboxes === "act" && /JSON|Unexpected|Unterminated/.test(String(sBad.config_error)), JSON.stringify({ mode: sBad.config.sandboxes, err: sBad.config_error }));
		const n1 = notes.filter((n) => /guard\.json/.test(n)).length;
		now += 30_000; await g.tick();
		check("guard: an unreadable guard.json is reported from its second bad tick", n1 === 0 && notes.filter((n) => /guard\.json/.test(n)).length === 1, JSON.stringify(notes));
		rmSync(join(dir, "guard-state.json"));
		const badText = '{"enabled": true, "sandboxes": "observe", "others": "obs';
		writeFileSync(join(dir, "guard.json"), badText);
		(deps as any).minObserveTicks = 1;
		g = createGuard(deps);
		for (let i = 0; i < 3; i++) { now += 30_000; await g.tick(); }
		check("guard: a guard.json unreadable from the start never switches to act and is not written over", readFileSync(join(dir, "guard.json"), "utf8") === badText && (g.status() as any).config.sandboxes === "observe");
		(deps as any).minObserveTicks = 3;
		// E100: a guard-ctl.sh change made while a tick waits on ssh survives the automatic switch of another scope
		// (the switch used to write back the whole configuration read at the start of the tick).
		rmSync(join(dir, "guard-state.json"));
		cfg({ sandboxes: "observe", others: "observe", act_from: { sandboxes: "2000-01-01" } });
		(deps as any).minObserveTicks = 1;
		deps.dom0 = async (s: string) => {
			if (!s.includes("vm-list")) { const c = JSON.parse(readFileSync(join(dir, "guard.json"), "utf8")); c.others = "act"; writeFileSync(join(dir, "guard.json"), JSON.stringify(c)); }
			return fullDom0(s);
		};
		g = createGuard(deps);
		now += 30_000; await g.tick();
		deps.dom0 = fullDom0; (deps as any).minObserveTicks = 3;
		const c3 = JSON.parse(readFileSync(join(dir, "guard.json"), "utf8"));
		check("guard loop: the switch to act keeps a guard-ctl.sh change made during the tick", c3.sandboxes === "act" && c3.others === "act", JSON.stringify(c3));
		// F10: the containment read counts a VM as released only when it positively is.
		const U1 = "aaaaaaaa-0000-0000-0000-0000000000e1";
		check("guard F10: released only on a complete read showing no contained tag and a running VM",
			parseReleased(`C|${U1}|sandbox|running\nEND|1`, [U1]).has(U1) && !parseReleased(`C|${U1}|sandbox|running`, [U1]).size
			&& !parseReleased(`C|${U1}|sandbox,contained|running\nEND|1`, [U1]).size && !parseReleased(`C|${U1}|sandbox|paused\nEND|1`, [U1]).size
			&& !parseReleased(`C|${U1}|sandbox|halted\nEND|1`, [U1]).size && !parseReleased("END|1", [U1]).size && !parseReleased(`C|${U1}|sandbox|running\nEND|1`, []).size);
		check("guard F10: the containment read script takes XAPI-form uuids only", !containedScript(["u-a; reboot", U1]).includes("reboot") && containedScript([U1]).includes(U1));
		// F10/E102: a continuing finding is decided again on every hit. Separate VMs with uuid-shaped ids (the
		// containment read accepts nothing else): sbx-c (a sandbox) and lab-d (not in the inventory at first).
		const UC = "aaaaaaaa-0000-0000-0000-0000000000c1", UD = "aaaaaaaa-0000-0000-0000-0000000000d4", macC = "02:00:00:00:00:0c";
		let cState = "sandbox,contained|paused", contReads = 0, contThrow = false, invHasD = true, txD = 0;
		const deps2 = {
			...deps,
			dom0: async (s: string) => {
				if (s.includes("vm-list")) return xeInv([[UC, "sbx-c", "sandbox,owner:gamma"], ...(invHasD ? [[UD, "lab-d", ""]] : [])], [[UC, macC, "locked", "10.99.0.120", NET1]]);
				if (s.includes("param-name=power-state")) { contReads++; if (contThrow) throw new Error("dom0: timed out"); return `C|${UC}|${cState}\nEND|1\n`; }
				return [`DOM|lab-d 9 2048 2 -b---- 10.0 ${UD} -`, "TOP|lab-d --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0", `NET|vif9.0|${txD}`, "SR|100|100000", "END|1"].join("\n");
			},
		};
		const probeC = (t0: number) => [0, 1, 2, 3].map((i) => lan(t0 + i, macC, "enX1", "10.99.0.120", `172.16.5.${30 + i}`, "TCP", 22)).join("\n");
		rmSync(join(dir, "guard-state.json")); contained = []; notes = [];
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		now = (T0 + 1000) * 1000;
		gwText = probeC(T0 + 990);
		g = await warm(createGuard(deps2));
		await g.tick();
		check("guard F10: act mode pauses sbx-c once", contained.length === 1 && contained[0] === "sbx-c");
		now += 30_000; await g.tick();
		check("guard F10: while it stays contained (fresh dom0 read) it is not paused again", contained.length === 1 && contReads === 1, `contained ${contained.length}, reads ${contReads}`);
		contThrow = true; now += 30_000; await g.tick(); contThrow = false;
		check("guard F10: a failed containment read counts as still contained (no second pause)", contained.length === 1);
		// The owner releases it; the old events are still inside the 5-minute window.
		cState = "sandbox|running";
		now += 30_000; await g.tick();
		const relF = (g.status().findings as any[]).find((f) => f.vm === "sbx-c");
		check("guard F10: a release is seen from a fresh dom0 read; the old evidence does not pause it again at once", contained.length === 1 && !!relF?.released_at && g.activeFinding(UC) === undefined, JSON.stringify({ contained, relF }));
		// It probes again after the release: a new finding, paused again.
		gwText += "\n" + probeC(Math.floor(now / 1000) + 5);
		now += 30_000; await g.tick();
		check("guard F10: a sandbox that probes again after its release is paused again", contained.length === 2 && (g.status().findings as any[]).some((f) => f.uuid === UC && f.rule === "G1" && f.contained_at && !f.released_at), JSON.stringify({ contained, findings: g.status().findings.map((f: any) => [f.vm, f.action, f.released_at]) }));
		// Observe -> act by hand while the behaviour goes on: the continuing finding now acts.
		rmSync(join(dir, "guard-state.json")); contained = []; cState = "sandbox,contained|paused";
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		now = (T0 + 2000) * 1000; gwText = probeC(T0 + 1990);
		g = await warm(createGuard(deps2)); await g.tick();
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		now += 30_000; await g.tick();
		check("guard F10: a finding made in observe mode is contained once its scope is set to act by hand", contained.length === 1 && contained[0] === "sbx-c" && (g.status().findings as any[]).some((f) => f.uuid === UC && f.mode === "act" && f.contained_at), JSON.stringify(contained));
		// A VM missing from the inventory when its flood is first seen: alert only, then contained once the
		// inventory lists it (refreshed early because a hit named a VM it did not know).
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = ""; invHasD = false;
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		now = (T0 + 3000) * 1000;
		g = createGuard(deps2);
		for (let i = 0; i < 5; i++) { txD = i * 30 * 80 * 2 ** 20; now += 30_000; await g.tick(); }
		const alertD = String((g.status().findings as any[]).find((f) => f.vm === "lab-d")?.action); // copied: status hands out live objects
		invHasD = true;
		for (let i = 5; i < 9; i++) { txD = i * 30 * 80 * 2 ** 20; now += 30_000; await g.tick(); }
		check("guard F10: a flood first seen before the inventory knew the VM is contained once it does", /alert only/.test(alertD) && contained.includes("lab-d"), JSON.stringify({ alertD, contained }));
		// A sender unknown to XAPI stays alert only, however long it goes on, in act mode.
		rmSync(join(dir, "guard-state.json")); contained = []; txD = 0;
		now = (T0 + 4000) * 1000;
		gwText = Array.from({ length: 4 }, (_, i) => lan(T0 + 3990 + i, "02:00:00:00:00:de", "enX1", "10.99.0.150", `172.16.5.${20 + i}`, "TCP", 22)).join("\n");
		g = createGuard(deps2);
		for (let i = 0; i < 4; i++) { now += 30_000; await g.tick(); }
		const un2 = g.status().findings as any[];
		check("guard F10: a sender unknown to XAPI stays alert only across ticks in act mode", contained.length === 0 && un2.length === 1 && /alert only/.test(un2[0].action), JSON.stringify(un2));
		// F13: thirty fresh made-up MACs on every tick, each probing 4 destinations, for four ticks (120 senders), while
		// sbx-c (known, act mode) probes in the first one: ONE unknown-sender finding with one LOG.md entry and one
		// notification for the whole run, nothing contained for it, and sbx-c still paused on its own finding.
		rmSync(join(dir, "guard-state.json")); contained = []; cState = "sandbox,contained|paused";
		const logs13: string[] = [], notes13: string[] = [];
		now = (T0 + 4500) * 1000; gwText = "";
		g = await warm(createGuard({ ...deps2, logmd: async (x: string) => { logs13.push(x); }, notify: async (_t: string, x: string) => { notes13.push(x); } }));
		for (let i = 0; i < 4; i++) {
			now += 30_000;
			const sNow = Math.floor(now / 1000);
			gwText += "\n" + Array.from({ length: 30 }, (_, j) => [0, 1, 2, 3].map((k) => lan(sNow - 10 + (j % 10), `02:00:00:00:00:${(0x80 + i * 30 + j).toString(16)}`, "enX1", "10.99.0.150", `172.16.5.${70 + k}`, "TCP", 2000 + i * 30 + j)).join("\n")).join("\n");
			if (i === 0) gwText += "\n" + probeC(sNow - 9);
			await g.tick();
		}
		const f13 = (g.status().findings as any[]).filter((f) => /unknown sender/.test(f.vm));
		check("guard F13: made-up MACs on every tick open ONE finding, one LOG.md entry and one notification, and contain nothing for it",
			f13.length === 1 && f13[0].vm === "unknown sender on enX1" && /alert only/.test(f13[0].action) && /sender MACs that cannot be attributed/.test(f13[0].evidence)
			&& logs13.filter((x) => /unknown sender/.test(x)).length === 1 && notes13.filter((x) => /unknown sender/.test(x)).length === 1,
			JSON.stringify({ findings: f13.length, logs: logs13.length, notes: notes13.length }));
		check("guard F13: a known sandbox probing among them is still paused on its own finding", contained.length === 1 && contained[0] === "sbx-c"
			&& (g.status().findings as any[]).some((f) => f.uuid === UC && f.rule === "G1" && f.contained_at), JSON.stringify(contained));
		gwText = "";
		// F10 follow-up: a released VM's own storage writes from before its release must not be blamed on another VM.
		// lab-x fills the SR (G3) and is paused, released while its writes are still inside G3's 5-minute window; lab-y
		// writes a little all along. No G3 finding may name lab-y.
		const UXX = "aaaaaaaa-0000-0000-0000-0000000000f1", UYY = "aaaaaaaa-0000-0000-0000-0000000000f2";
		let xW = 0, yW = 0, srUsed = 100 * 2 ** 30, xState = "contained|paused";
		const deps3 = {
			...deps,
			dom0: async (s: string) => {
				if (s.includes("vm-list")) return xeInv([[UXX, "lab-x", ""], [UYY, "lab-y", ""]], []);
				if (s.includes("param-name=power-state")) return `C|${UXX}|${xState}\nEND|1\n`;
				return [`DOM|lab-x 11 2048 2 -b---- 10.0 ${UXX} -`, `DOM|lab-y 12 2048 2 -b---- 10.0 ${UYY} -`,
					`TOP|lab-x --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 ${xW} 0`, `TOP|lab-y --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 ${yW} 0`,
					`SR|${srUsed}|${1000 * 2 ** 30}`, "END|1"].join("\n");
			},
		};
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = "";
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		now = (T0 + 6000) * 1000;
		g = createGuard(deps3);
		for (let i = 0; i < 3; i++) { xW += 60 * 2 ** 21; yW += 1000; srUsed += 30 * 2 ** 30; now += 30_000; await g.tick(); }
		const xPaused = contained.includes("lab-x");
		now += 30_000; yW += 1000; await g.tick();                       // paused: lab-x writes nothing more
		xState = "|running"; now += 30_000; yW += 1000; await g.tick();  // released
		const xReleased = !!(g.status().findings as any[]).find((f) => f.vm === "lab-x" && f.released_at);
		for (let i = 0; i < 6; i++) { yW += 1000; now += 30_000; await g.tick(); }
		const yF = (g.status().findings as any[]).filter((f) => f.vm === "lab-y");
		check("guard F10: after a release, the VM's earlier storage writes are not blamed on another VM (G3)", xPaused && xReleased && yF.length === 0 && !contained.includes("lab-y"),
			JSON.stringify({ xPaused, xReleased, contained, yF: yF.map((f) => [f.rule, f.action]) }));
		gwText = "";
		// Further checks of behaviour added in this fix pass.
		// F10: a failed pause is no longer retried once the owner sets the scope back to observe.
		rmSync(join(dir, "guard-state.json")); contained = []; cState = "sandbox,contained|paused"; invHasD = true; txD = 0;
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		now = (T0 + 7000) * 1000; gwText = probeC(T0 + 6990);
		let tries = 0;
		g = await warm(createGuard({ ...deps2, contain: async () => { tries++; return { ok: false, line: "CONTAIN_FAILED test" }; } }));
		await g.tick();
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		now += 30_000; await g.tick(); now += 30_000; await g.tick();
		check("guard F10: a failed pause is not retried once the scope is set back to observe", tries === 1, `contain calls ${tries}`);
		// F10: a continuing alert finding raised to observe counts one would-act, once.
		rmSync(join(dir, "guard-state.json")); gwText = ""; invHasD = false; txD = 0;
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		now = (T0 + 8000) * 1000;
		g = createGuard(deps2);
		for (let i = 0; i < 5; i++) { txD = i * 30 * 80 * 2 ** 20; now += 30_000; await g.tick(); }
		invHasD = true;
		for (let i = 5; i < 10; i++) { txD = i * 30 * 80 * 2 ** 20; now += 30_000; await g.tick(); }
		const sObs = g.status() as any;
		check("guard F10: an alert finding raised to observe counts one would-act finding, once", sObs.would_act.others === 1 && sObs.findings.filter((f: any) => f.vm === "lab-d").length === 1 && /would pause/.test(sObs.findings.find((f: any) => f.vm === "lab-d").action), JSON.stringify({ wa: sObs.would_act, f: sObs.findings.map((f: any) => [f.vm, f.mode, f.action]) }));
		// E097: the duplicate name is reported once from the loop, not every tick.
		rmSync(join(dir, "guard-state.json")); notes = []; txD = 0;
		g = createGuard({ ...deps, dom0: async (s: string) => s.includes("vm-list") ? fullDom0(s) : (await fullDom0(s)).replace("DOM|lan-vm 3", "DOM|xo 3") });
		for (let i = 0; i < 3; i++) { now += 30_000; await g.tick(); }
		check("guard: a duplicate domain name is reported once from the loop and shown in the status", notes.filter((n) => /two domains/.test(n)).length === 1 && JSON.stringify((g.status() as any).duplicate_names) === '["xo"]', JSON.stringify({ notes, d: (g.status() as any).duplicate_names }));
		// E027: a guard.json that parses but holds a value guard-ctl.sh would never write is not used either.
		rmSync(join(dir, "guard-state.json")); notes = [];
		cfg({ sandboxes: "act", others: "observe", act_from: {} });
		g = createGuard(deps);
		now += 30_000; await g.tick();
		writeFileSync(join(dir, "guard.json"), JSON.stringify({ ...DEFAULT_CONFIG, sandboxes: "Act", act_from: {} }));
		now += 30_000; await g.tick();
		const sInv = g.status() as any;
		check("guard: a guard.json with a mode other than observe/act is refused and the last good settings stay", sInv.config.sandboxes === "act" && /not observe or act/.test(String(sInv.config_error)), JSON.stringify({ m: sInv.config.sandboxes, e: sInv.config_error }));
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		gwText = "";
		// REVIEW-1 (F10): a released VM is not paused again on STALE host samples from before its pause. lab-e floods, is
		// paused; from then on dom0 samples are cut short (or fail) while the containment read still answers; it is
		// released 3 minutes (or 30 s) later and does nothing more. The samples left in the buffer must not pause it again.
		const UE = "aaaaaaaa-0000-0000-0000-0000000000e4";
		const staleRun = async (how: "incomplete" | "throw", releaseAfterS: number) => {
			let txE = 0, eState = "contained|paused", flooding = true, broken = false, pauses = 0, pausedAt = 0, relAt = 0;
			rmSync(join(dir, "guard-state.json"));
			cfg({ sandboxes: "act", others: "act", act_from: {} });
			const gE = createGuard({ ...deps,
				dom0: async (s: string) => {
					if (s.includes("vm-list")) return xeInv([[UE, "lab-e", ""]], []);
					if (s.includes("param-name=power-state")) return `C|${UE}|${eState}\nEND|1\n`;
					const out = [`DOM|lab-e 9 2048 2 -b---- 10.0 ${UE} -`, "TOP|lab-e --b--- 10 0 0 0 0 0 2 0 0 0 1 0 0 0 0 0 0", `NET|vif9.0|${txE}`, "SR|100|100000", "END|1"].join("\n");
					if (broken) { if (how === "throw") throw new Error("dom0: timed out"); return out.replace(/\nEND\|1$/, ""); }
					return out;
				},
				gwLog: async () => "",
				contain: async () => { pauses++; flooding = false; broken = true; return { ok: true, line: "CONTAIN_OK" }; },
			});
			for (let i = 0; i < 40; i++) {
				now += 30_000;
				if (flooding) txE += 30 * 80 * 2 ** 20;
				if (pauses === 1 && !pausedAt) pausedAt = now;
				if (pausedAt && !relAt && now - pausedAt >= releaseAfterS * 1000) { eState = "|running"; relAt = now; }
				await gE.tick();
				if (pauses >= 2) break;
			}
			return `${how}/${releaseAfterS}s: ${pauses}`;
		};
		now = (T0 + 9000) * 1000;
		const stale = [await staleRun("incomplete", 180), await staleRun("throw", 180), await staleRun("incomplete", 30)];
		check("guard F10: a released VM is not paused again on stale samples from before its pause", stale.every((x) => x.endsWith(": 1")), stale.join(", "));
		// REVIEW-2 (F10): the first hit after a release may itself be post-release behaviour (the release is only seen
		// when a hit lands on the contained finding). sbx-c is paused, released 7 minutes later (its old events have aged
		// out, the finding is still open), probes 4 destinations once 30 s after: it must be paused again.
		rmSync(join(dir, "guard-state.json")); contained = []; cState = "sandbox,contained|paused"; invHasD = true; txD = 0;
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		now = (T0 + 12000) * 1000; gwText = probeC(T0 + 11990);
		g = await warm(createGuard(deps2)); await g.tick();
		const pauseAt = now;
		for (let i = 1; i <= 20 && contained.length < 2; i++) {
			now += 30_000;
			if (now - pauseAt === 420_000) cState = "sandbox|running";
			if (now - pauseAt === 450_000) gwText += "\n" + [0, 1, 2, 3].map((k) => lan(Math.floor(now / 1000) - 5 + k, macC, "enX1", "10.99.0.120", `172.16.5.${60 + k}`, "TCP", 22)).join("\n");
			await g.tick();
		}
		check("guard F10: one burst right after a release is enough to pause the sandbox again (the hit that reveals the release counts)", contained.length === 2, `pauses ${contained.length}`);
		// The same for a flood (G2): lab-d paused, released 3 minutes later, floods again at once: paused again within
		// about two minutes of the release (G2 needs 2 minutes of flooding).
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = ""; cState = "contained|paused";
		let floodOn = true, relD = 0, pausedD = 0;
		const UDs = "aaaaaaaa-0000-0000-0000-0000000000d4";
		g = createGuard({ ...deps2,
			dom0: async (s: string) => s.includes("param-name=power-state") ? `C|${UDs}|${cState}\nEND|1\n` : deps2.dom0(s),
			contain: async (vm: string) => { contained.push(vm); floodOn = false; return { ok: true, line: "CONTAIN_OK" }; } });
		for (let i = 0; i < 40 && contained.length < 2; i++) {
			now += 30_000;
			if (floodOn) txD += 30 * 80 * 2 ** 20;
			if (contained.length === 1 && !pausedD) pausedD = now;
			if (pausedD && !relD && now - pausedD >= 180_000) { cState = "|running"; relD = now; floodOn = true; }
			await g.tick();
			if (contained.length === 2) break;
		}
		check("guard F10: a flood resumed right after a release is paused again within about two minutes", contained.length === 2 && now - relD <= 150_000, `pauses ${contained.length}, ${(now - relD) / 1000} s after the release`);
		// REVIEW-3 (F10): an act finding whose pause WORKED is no evidence for containing by policy: while the VM is
		// contained vm_contain refuses it anyway, and once the owner releases it the old finding must not let the agent
		// pause it again without Touch ID (the release may not have been seen yet: no hit since).
		rmSync(join(dir, "guard-state.json")); contained = []; cState = "sandbox,contained|paused";
		cfg({ sandboxes: "act", others: "act", act_from: {} });
		now = (T0 + 15000) * 1000; gwText = probeC(T0 + 14990);
		g = await warm(createGuard(deps2)); await g.tick();
		const pausedOk = contained.length === 1;
		cState = "sandbox|running"; now += 6 * 60_000; await g.tick(); // released, quiet: no hit, so the read never runs
		check("guard F10: a finding whose pause worked is not evidence for containing by policy (released or not)", pausedOk && g.activeFinding(UC) === undefined, JSON.stringify(g.activeFinding(UC) ?? null));
		// A finding whose pause FAILED still is (that is what the policy path is for).
		rmSync(join(dir, "guard-state.json")); cState = "sandbox,contained|paused";
		now = (T0 + 16000) * 1000; gwText = probeC(T0 + 15990);
		g = await warm(createGuard({ ...deps2, contain: async () => ({ ok: false, line: "CONTAIN_FAILED test" }) })); await g.tick();
		check("guard F10: an act finding whose pause failed is still evidence for containing by policy", g.activeFinding(UC)?.rule === "G1");
		gwText = "";
		// REVIEW-4 (E027): the "state was unreadable" mark is cleared a day later, so a status alert on it can end.
		rmSync(join(dir, "guard-state.json")); notes = []; gwText = "";
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		writeFileSync(join(dir, "guard-state.json"), "{ not json");
		now = (T0 + 20000) * 1000;
		g = createGuard(deps);
		now += 30_000; await g.tick();
		const lostFirst = !!(g.status() as any).state_lost;
		now += 25 * 3600_000; await g.tick();
		check("guard: the unreadable-state mark shows at first and is cleared after a day", lostFirst && (g.status() as any).state_lost === undefined
			&& JSON.parse(readFileSync(join(dir, "guard-state.json"), "utf8")).stateLost === undefined, JSON.stringify({ lostFirst, now: (g.status() as any).state_lost }));
		// REVIEW-5 (E097): a name doubled in ONE sample (perhaps a domain and its replacement during a reboot) is left out
		// of that sample but not reported; only a name doubled in two samples in a row is.
		rmSync(join(dir, "guard-state.json")); notes = []; txD = 0;
		let dupOnce = 1;
		g = createGuard({ ...deps, dom0: async (s: string) => s.includes("vm-list") ? fullDom0(s) : dupOnce-- > 0 ? (await fullDom0(s)).replace("DOM|lan-vm 3", "DOM|xo 3") : fullDom0(s) });
		for (let i = 0; i < 3; i++) { now += 30_000; await g.tick(); }
		check("guard: a domain name doubled in a single sample is not reported", notes.filter((n) => /two domains/.test(n)).length === 0, JSON.stringify(notes));
		// REVIEW-7 (E100): a guard.json deleted after the start still switches on its (default) date, as before E100,
		// and is written again.
		rmSync(join(dir, "guard-state.json")); notes = [];
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		(deps as any).minObserveTicks = 1;
		g = createGuard(deps);
		rmSync(join(dir, "guard.json"));
		now += 30_000; await g.tick();
		(deps as any).minObserveTicks = 3;
		check("guard loop: a guard.json deleted after the start is written again when a scope switches on its default date",
			existsSync(join(dir, "guard.json")) && JSON.parse(readFileSync(join(dir, "guard.json"), "utf8")).sandboxes === "act");
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		// REVIEW-8 (E027): reading the status does not change the configuration error the tick's switch gate looks at.
		rmSync(join(dir, "guard-state.json"));
		g = createGuard(deps);
		writeFileSync(join(dir, "guard.json"), '{"sandboxes": "obs');
		now += 30_000; await g.tick();
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		const e1 = (g.status() as any).config_error, e2 = (g.status() as any).config_error;
		check("guard: reading the status leaves the tick's configuration error alone", !!e1 && e2 === e1, JSON.stringify({ e1, e2 }));
		now += 30_000; await g.tick();
		check("guard: the next tick clears the configuration error once guard.json reads again", (g.status() as any).config_error === undefined);
		// REVIEW-9 (E027): a failed atomic write leaves no temporary file behind (here the state file's name is taken
		// by a directory, so the rename fails).
		rmSync(join(dir, "guard-state.json"), { recursive: true, force: true });
		mkdirSync(join(dir, "guard-state.json")); writeFileSync(join(dir, "guard-state.json", "x"), "x");
		g = createGuard(deps);
		now += 30_000; await g.tick();
		const tmps = readdirSync(dir).filter((f) => f.includes(".tmp-"));
		check("guard: a failed atomic write leaves no temporary file behind", tmps.length === 0 && !!(g.status() as any).save_error, JSON.stringify(tmps));
		rmSync(join(dir, "guard-state.json"), { recursive: true, force: true }); writeFileSync(join(dir, "guard-state.json"), "{}");
		// Compatibility (fix pass 2026-12-01): a state file shaped like the one the live guard writes today loads
		// unchanged under this code: observed keeps counting (N -> N+1), would-act counts, the gateway cursor and the
		// findings keep their values and meaning.
		rmSync(join(dir, "guard-state.json")); contained = []; gwText = "";
		cfg({ sandboxes: "observe", others: "observe", act_from: { sandboxes: "2099-01-01", others: "2099-01-01" } });
		now = (T0 + 5000) * 1000;
		const oldFinding = { id: "g-old-0", rule: "G1", vm: "sbx-a", uuid: "u-a", first: "2026-11-30T18:00:00.000Z", last: "2026-11-30T18:05:00.000Z", evidence: "4 private destinations in 5 min", mode: "observe", action: "would pause (observe mode)" };
		const liveShape = { findings: [oldFinding], gwSince: Math.floor(now / 1000) - 30, gwLast: (Math.floor(now / 1000) - 30) * 1000 + 123.456, wouldAct: { sandboxes: 2 },
			nagged: { sandboxes: "2026-11-30" }, errors: 0, lastRun: "2026-12-01T17:00:00.000Z", observed: { sandboxes: { since: "2026-12-01T16:57:00.000Z", ticks: 1234 }, others: { since: "2026-12-01T16:57:00.000Z", ticks: 1234 } }, incompleteSamples: 7 };
		writeFileSync(join(dir, "guard-state.json"), JSON.stringify(liveShape));
		const copiesBefore = readdirSync(dir).filter((f) => f.includes("unreadable")).length; // the E027 check above left one
		g = createGuard(deps);
		now += 30_000; await g.tick();
		const after = JSON.parse(readFileSync(join(dir, "guard-state.json"), "utf8"));
		check("guard: a state file shaped like today's loads unchanged: observed survives a tick and counts on",
			after.observed.sandboxes.ticks === 1235 && after.observed.others.ticks === 1235 && after.observed.sandboxes.since === liveShape.observed.sandboxes.since
			&& after.wouldAct.sandboxes === 2 && after.gwLast === liveShape.gwLast && after.gwSince === liveShape.gwSince && after.incompleteSamples === 7
			&& JSON.stringify(after.findings) === JSON.stringify([oldFinding]) && after.errors === 0 && !after.stateLost && readdirSync(dir).filter((f) => f.includes("unreadable")).length === copiesBefore,
			JSON.stringify(after));
		// E098: agent-gw's clock far from the Mac's is reported (once), when the gateway prints its own time.
		rmSync(join(dir, "guard-state.json")); notes = [];
		cfg({ sandboxes: "observe", others: "observe", act_from: {} });
		deps.gwLog = async () => `ADDR|enX1|10.99.0.1\nNOW|${Math.floor(now / 1000) - 600}\n`;
		g = createGuard(deps);
		now += 30_000; await g.tick(); now += 30_000; await g.tick();
		deps.gwLog = realGw;

		check("guard loop: a gateway clock 10 minutes behind is reported once and shown in the status", notes.filter((n) => /clock/.test(n)).length === 1 && (g.status() as any).gw_clock_skew_s === -600 && g.status().errors === 0, JSON.stringify({ notes, skew: (g.status() as any).gw_clock_skew_s }));
	} finally { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); }
}
