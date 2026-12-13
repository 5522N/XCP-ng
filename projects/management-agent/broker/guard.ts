// guard.ts: EMERGENCY CONTAINMENT for vmh000 (PLAN.md phase 8, PHASE8.md 8c). Runs inside the broker.
//
// Every 30 s it samples the host from dom0 (not through XO, so it keeps working when the xo VM is down or is the
// problem) and agent-gw's kernel log, applies deterministic rules, and keeps FINDINGS (one per rule and VM):
//   G1 probing from a sandbox: distinct private destinations (ip:port) a VM behind agent-gw tried within 5 min, or
//      spoofed sources (kernel "martian" drops). 169.254/16, multicast and broadcast are not counted.
//   G2 network flood: what a VM SENDS (dom0's vif rx counter) above a rate, sustained 2 min.
//   G3 storage attack: the local SR fills within an hour at its 5-minute rate AND one VM wrote most of it.
//   G4 host starvation: a VM pinning all its vCPUs for 15 min. ALERT ONLY, never contains.
//   G5 escape attempts: distinct ports of the gateway's OWN address a sandbox tried (beyond DNS/DHCP/NTP/ping).
// Attribution of G1/G5 is by the SENDER'S MAC as XAPI knows it (an address alone could be a sibling's, to frame
// it); a MAC nobody owns is reported, never contained, and all such senders on one gateway interface share ONE
// finding per rule (F13: a guest making up source MACs must not open a finding per MAC).
// F22 (2026-12-02, owner's decision): a source MAC is the sender's own word unless XAPI makes every guest on that
// segment send with its own MAC. So a MAC names a VM (and may lead to a pause) only when attribution is CERTAIN:
// the logged IN= interface is agent-gw's NIC on the very XAPI network of the VIF that owns the MAC, that network
// has no physical interface (no LAN host can inject frames), every other guest VIF on it is locked (locking-mode
// "locked", or "disabled", which sends nothing), the sender's own VIF is "locked" with the frame's source address
// in its ipv4-allowed, and the network has been seen fully locked since before the event (with a clock margin). In
// every other case the event goes into a per-interface pool: alert only, the candidate VM named in the evidence,
// never a pause (fail closed). Before a MAC-attributed pause the inventory is read again.
// F25 (2026-12-02): agent-gw rate-limits its logged drops per sending MAC (scripts/agent-gw-setup.sh). The pool
// judges all non-certain senders of one interface TOGETHER (MAC rotation cannot split the count), and a certain
// sender that keeps its own log budget full for the window is a G1/G5 signal in its own right (it could hide a
// scan under its own flood).
//
// Modes (guard.json in the state directory, edited only on the Mac by scripts/guard-ctl.sh; there is no HTTP
// route to change it, so neither the agent nor the model can): per scope, "observe" (report what it WOULD do) or
// "act" (pause the VM through scripts/vm-contain.sh at once). Scopes: "sandboxes" (VMs tagged sandbox) and
// "others" (every other VM, G2/G3 only, owner's decision 2026-11-30). The xo VM is never contained by the guard;
// agent-gw is never contained for a flood (G2): what it sends is mostly what the sandboxes make it forward or answer.
// From the act_from date of a scope, the guard switches that scope to act by itself ONLY if the observe period
// produced no would-act findings for it AND the guard really observed that scope for 24 h of successful ticks
// (state "observed"; a lost state file starts again); otherwise it stays in observe and says so (once a day).
// Suppressed while a VM is legitimately busy (G2-G4): it is a TARGET the operation lock's holder names exactly
// (a plan's VM, or `with-ops-lock.sh --vm <name>`), or the monthly patch run (patch.lock) or an XO backup runs AND
// the VM is positively known (complete inventory, tags read) not to be a sandbox. F18 (2026-12-02): neither job
// touches sandboxes, so they never switch a sandbox's G2/G3 off, and the holder's free text is never matched.
// A test hold (guard-hold.json) exempts named VMs until a time.
// G3 (F36, 2026-12-02, owner's decision "alert if unsure"): a VM is named (and may be paused) only when the
// attribution is certain; otherwise an alert with no VM is raised (see hostRules).
// Containment, release and every finding are logged in LOG.md and notified (macOS).
import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isRestoreCopy } from "./vmtags.ts";

export type Mode = "observe" | "act";
export type GuardConfig = {
	enabled: boolean;
	sandboxes: Mode; others: Mode;
	act_from: { sandboxes?: string; others?: string }; // YYYY-MM-DD: switch to act from then, if the observe period was clean
	thresholds: { g1_distinct: number; g1_martian: number; g5_ports: number; g2_mib_s: number; g3_minutes: number; g3_share: number; g4_pct: number };
};
export const DEFAULT_CONFIG: GuardConfig = {
	enabled: true, sandboxes: "observe", others: "observe",
	// Owner's decision P1+P2 (2026-11-30): sandboxes after a few days of baseline; others after a week that
	// includes the 2026-12-09 patch day.
	act_from: { sandboxes: "2026-12-03", others: "2026-12-10" },
	thresholds: { g1_distinct: 4, g1_martian: 3, g5_ports: 5, g2_mib_s: 40, g3_minutes: 60, g3_share: 0.6, g4_pct: 95 },
};

/** One VM as dom0 sees it right now. */
export type VmSample = { uuid: string; name: string; domid: number; vcpus: number; cpu_s: number; wsect: number; tx_bytes: number };
/** sr.size is 0 when the sample carried no usable storage reading; incomplete = the sample was cut short (no END
 *  line) or its storage line was missing or empty: such a sample is never used by the rules. */
export type HostSample = { at: number; vms: VmSample[]; sr: { used: number; size: number }; incomplete?: boolean; duplicates?: string[] };
/** One guest NIC as XAPI describes it (F22): its MAC, locking-mode ("locked", "unlocked", "disabled" or
 *  "network_default"), the IPv4 addresses it may send from, and its network. */
export type VifInfo = { vm: string; mac: string; locking: string; ipv4: string[]; network: string };
/** Slow-changing inventory (refreshed every few minutes): tags and NIC MACs, and (F22) every guest NIC with its
 *  locking state and the networks with their number of physical interfaces. tagsKnown (F18): the VM's record carried
 *  a tags field; only then can "not a sandbox" be believed. dupMacs: MACs found on more than one guest NIC. */
export type Inventory = {
	vms: Record<string, { name: string; tags: string[]; tagsKnown?: boolean }>; macs: Record<string, string> /* mac -> vm uuid */;
	vifs?: VifInfo[]; nets?: Record<string, { name: string; pifs: number; lockDefault?: string }>; dupMacs?: string[];
};
/** One agent-gw log event. */
export type GwEvent = { at: number; kind: "lan-drop" | "in-drop" | "martian" | "drop" | "allow"; iface: string; mac?: string; src?: string; dst?: string; proto?: string; dport?: number };
export type Finding = {
	id: string; rule: "G1" | "G2" | "G3" | "G4" | "G5"; vm: string; uuid?: string; first: string; last: string;
	evidence: string; mode: Mode | "alert"; action?: string; contained_at?: string; attempts?: number;
	/** F10: when the guard saw that the VM it had contained was released (a fresh dom0 read); the finding is then
	 *  closed: it no longer matches new hits and is no evidence for containing by policy. */
	released_at?: string;
	/** REVIEW-2: where agent-gw's log stood when the pause took effect (ms, the gateway's clock as far as it is
	 *  known): on a release, this VM's gateway events up to here are forgotten, and nothing newer. */
	gw_cut?: number;
};

// ---------------------------------------------------------------------------------------------------
// Parsing (pure; unit-tested in the broker self-test)
// ---------------------------------------------------------------------------------------------------
const isPrivate = (ip: string) => /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
const ignorable = (ip: string) => /^169\.254\./.test(ip) || /^(22[4-9]|23\d)\./.test(ip) || ip === "255.255.255.255" || ip === "0.0.0.0";

/** Parse `journalctl -k -o short-unix` output from agent-gw. Martian drops come as two lines: the message, then
 *  "ll header: 00000000: <dst mac><src mac><type>" (the sender's MAC is bytes 6-11). */
export function parseGwLog(text: string): GwEvent[] {
	const out: GwEvent[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		const ts = Number(l.match(/^(\d+\.\d+)\s/)?.[1] ?? NaN) * 1000;
		if (!Number.isFinite(ts)) continue;
		const m = l.match(/\bagw-(lan-drop|in-drop|drop|allow|spoof-drop) .*?IN=(\S+) .*?MAC=([0-9a-f:]+) SRC=(\S+) DST=(\S+) .*?PROTO=(\w+)(?: .*?DPT=(\d+))?/);
		if (m) {
			// MAC= is dst(6):src(6):type(2) bytes.
			const b = m[3].split(":");
			const kind = (m[1] === "spoof-drop" ? "martian" : m[1]) as GwEvent["kind"];
			out.push({ at: ts, kind, iface: m[2], mac: b.length >= 12 ? b.slice(6, 12).join(":") : undefined, src: m[4], dst: m[5], proto: m[6], dport: m[7] ? Number(m[7]) : undefined });
			continue;
		}
		const mm = l.match(/martian source (\S+) from (\S+), on dev (\S+)/);
		if (mm) {
			// The bytes are space-separated: "ll header: 00000000: 02 2a 2d 0d 6c 06 02 55 d9 9c 6b 45 08 00".
			const hdr = lines[i + 1]?.match(/ll header: [0-9a-f]+: ((?:[0-9a-f]{2}[ :]?){14})/i)?.[1];
			const b = hdr ? hdr.replace(/[ :]/g, "").match(/../g) ?? [] : [];
			out.push({ at: ts, kind: "martian", iface: mm[3], src: mm[2], dst: mm[1], mac: b.length >= 12 ? b.slice(6, 12).join(":").toLowerCase() : undefined });
		}
	}
	return out;
}

/** Parse the dom0 sample script's output (see SAMPLE_SCRIPT). */
export function parseHostSample(text: string, at: number): HostSample {
	const doms = new Map<number, { uuid: string; name: string }>();
	const vms: VmSample[] = [];
	const top = new Map<string, { vcpus: number; cpu_s: number; wsect: number }>();
	const net = new Map<number, number>();
	const topDup = new Set<string>();
	// No storage reading until a well-formed SR line is seen: Number("") is 0, so an empty reading (xe failed or
	// was cut off) must not be taken as "0 bytes used". ended: the script's last line arrived.
	let sr = { used: 0, size: 0 }, ended = false;
	for (const l of text.split("\n")) {
		const f = l.split("|");
		if (f[0] === "DOM" && f.length >= 2) {
			// xl list -v row: Name ID Mem VCPUs State Time(s) UUID ...; the name may contain spaces.
			const m = f.slice(1).join("|").match(/^(.*?)\s+(\d+)\s+\d+\s+\d+\s+\S+\s+[\d.]+\s+([0-9a-f]{8}-[0-9a-f-]{27})\b/);
			if (m) doms.set(Number(m[2]), { uuid: m[3], name: m[1].trim() });
		}
		else if (f[0] === "TOP" && f.length >= 2) {
			// xentop -b -f row: NAME ... with the last 18 columns fixed; the name may contain spaces.
			const cols = f.slice(1).join("|").trim().split(/\s+/);
			if (cols.length < 19 || cols[0] === "NAME") continue;
			const tail = cols.slice(-18), name = cols.slice(0, cols.length - 18).join(" ");
			if (top.has(name)) topDup.add(name); // E097: the same name twice (see below)
			// tail: STATE CPU(sec) CPU(%) MEM(k) MEM(%) MAXMEM(k) MAXMEM(%) VCPUS NETS NETTX NETRX VBDS VBD_OO VBD_RD VBD_WR VBD_RSECT VBD_WSECT SSID
			top.set(name, { cpu_s: Number(tail[1]), vcpus: Number(tail[7]), wsect: Number(tail[16]) });
		} else if (f[0] === "NET" && f.length >= 3) {
			const dm = f[1].match(/^(?:vif|tap)(\d+)\./);
			if (dm) net.set(Number(dm[1]), (net.get(Number(dm[1])) ?? 0) + Number(f[2]));
		} else if (f[0] === "SR" && f.length >= 3) {
			if (/^\d+$/.test(f[1].trim()) && /^\d+$/.test(f[2].trim()) && Number(f[2]) > 0) sr = { used: Number(f[1]), size: Number(f[2]) };
		} else if (f[0] === "END") ended = true;
	}
	// E097: xentop rows carry no domain id, so they are joined to xl list rows by name. Two domains with the same
	// name (a restored copy, a migration) would share one row's counters and G2-G4 could name the wrong VM: such
	// names are left out of the sample and reported (duplicates) instead.
	const dups = new Set<string>(topDup);
	const seen = new Set<string>();
	for (const [domid, d] of doms) { if (domid === 0) continue; if (seen.has(d.name)) dups.add(d.name); seen.add(d.name); }
	for (const [domid, d] of doms) {
		if (domid === 0 || dups.has(d.name)) continue;
		const t = top.get(d.name);
		if (!t) continue;
		vms.push({ uuid: d.uuid, name: d.name, domid, vcpus: t.vcpus || 1, cpu_s: t.cpu_s, wsect: t.wsect, tx_bytes: net.get(domid) ?? 0 });
	}
	const out: HostSample = ended && sr.size > 0 ? { at, vms, sr } : { at, vms, sr, incomplete: true };
	if (dups.size) out.duplicates = [...dups];
	return out;
}

/** Run on dom0 with bash: one line per fact, `|`-separated. vif rx = what the GUEST sent. */
export const SAMPLE_SCRIPT = `
xl list -v 2>/dev/null | awk 'NR>1 {print "DOM|"$0}'
xentop -b -i 1 -f 2>/dev/null | awk '{print "TOP|"$0}'
for f in /sys/class/net/vif* /sys/class/net/tap*; do [ -e "$f/statistics/rx_bytes" ] && echo "NET|\${f##*/}|$(cat $f/statistics/rx_bytes)"; done
sr=$(xe sr-list name-label="Local storage" --minimal)
echo "SR|$(xe sr-param-get uuid=$sr param-name=physical-utilisation)|$(xe sr-param-get uuid=$sr param-name=physical-size)"
echo "END|1"
`;
/** Inventory: tags, NICs and networks from XAPI (every few minutes). F18/F22 (2026-12-02): three whole-list xe
 *  calls (all or nothing each, instead of one xe call per VM and NIC, where a failed tags read looked like "no
 *  tags", i.e. not a sandbox), each followed by an ERR line when it fails, and an END line last. parseInventory
 *  refuses a read without END or with an ERR, so a short read (an ssh cut at 25 s, xe failing) keeps the last
 *  good inventory and counts as a failed source instead of replacing it. */
export const INVENTORY_SCRIPT = `
echo "SEC|vms"
xe vm-list is-control-domain=false is-a-snapshot=false params=uuid,name-label,tags || echo "ERR|vms"
echo "SEC|vifs"
xe vif-list params=uuid,vm-uuid,MAC,locking-mode,ipv4-allowed,network-uuid || echo "ERR|vifs"
echo "SEC|nets"
xe network-list params=uuid,name-label,PIF-uuids || echo "ERR|nets"
echo "SEC|netlock"
xe network-list params=uuid,default-locking-mode || echo "WARN|netlock"
echo "END|1"
`;
/** Parse INVENTORY_SCRIPT's output: xe's record listing ("key ( RO)  : value" lines, a record starting at its uuid
 *  line) in three sections. Throws when the read is not whole (no END line, an ERR line, a missing section, or no VM
 *  at all), so the caller keeps its last good inventory. Sets (tags, ipv4-allowed, PIF-uuids) are split on ";" or ","
 *  (xe prints sets with "; " in listings; tags were read as ", " separated before). Only NICs of the listed VMs are
 *  kept: a snapshot's or template's NIC records carry the same MAC as a real VM's. */
export function parseInventory(text: string): Inventory {
	const lines = text.split("\n");
	if (!lines.some((l) => l.trim() === "END|1")) throw new Error("inventory read cut short (no END line)");
	const err = lines.find((l) => l.startsWith("ERR|"));
	if (err) throw new Error(`inventory: xe failed (${err.slice(4, 20)})`);
	const recs: Record<string, Record<string, string>[]> = {};
	let sec = "", cur: Record<string, string> | undefined;
	for (const l of lines) {
		const s = l.match(/^SEC\|(\w+)$/);
		if (s) { sec = s[1]; recs[sec] = []; cur = undefined; continue; }
		const m = l.match(/^\s*([A-Za-z0-9_-]+)\s*\(\s*[MRSOW]+\s*\)\s*:\s?(.*)$/);
		if (!m || !sec) continue;
		if (m[1] === "uuid") { cur = {}; recs[sec].push(cur); }
		if (cur) cur[m[1]] = m[2].trim();
	}
	for (const k of ["vms", "vifs", "nets"]) if (!recs[k]) throw new Error(`inventory: section ${k} missing`);
	const set = (v: string | undefined) => (v ?? "").split(/[;,]/).map((x) => x.trim()).filter(Boolean);
	const inv: Inventory = { vms: {}, macs: {}, vifs: [], nets: {}, dupMacs: [] };
	for (const r of recs.vms) if (r.uuid) inv.vms[r.uuid] = { name: r["name-label"] ?? "", tags: set(r.tags), tagsKnown: "tags" in r };
	if (!Object.keys(inv.vms).length) throw new Error("inventory: no VM listed");
	for (const r of recs.nets) if (r.uuid) inv.nets![r.uuid] = { name: r["name-label"] ?? "", pifs: set(r["PIF-uuids"]).length };
	// The networks' default locking mode (wp-sbxnet sets an owner network to "disabled" once every guest NIC on it is
	// locked): an OPTIONAL section (a WARN line, not ERR, when it fails), so a failure there only leaves NICs on
	// "network_default" counted as unlocked (fail closed) instead of refusing the whole read.
	if (!lines.some((l) => l.startsWith("WARN|netlock"))) for (const r of recs.netlock ?? []) if (r.uuid && inv.nets![r.uuid]) inv.nets![r.uuid].lockDefault = r["default-locking-mode"] ?? "";
	const seen = new Map<string, number>();
	for (const r of recs.vifs) {
		const vm = r["vm-uuid"], mac = (r.MAC ?? "").toLowerCase();
		if (!vm || !inv.vms[vm] || !/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac)) continue;
		inv.vifs!.push({ vm, mac, locking: r["locking-mode"] ?? "", ipv4: set(r["ipv4-allowed"]), network: r["network-uuid"] ?? "" });
		seen.set(mac, (seen.get(mac) ?? 0) + 1);
		inv.macs[mac] ??= vm;
	}
	inv.dupMacs = [...seen].filter(([, n]) => n > 1).map(([m]) => m);
	return inv;
}

/** F10: is a VM the guard contained still contained? A FRESH dom0 read (never the 5-minute inventory, which lacks
 *  the contained tag straight after a pause): its tags and power state, one "C|<uuid>|<tags>|<power-state>" line per
 *  VM, then END|1. Only uuids of the XAPI form are ever put into the script. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function containedScript(uuids: string[]): string {
	return uuids.filter((u) => UUID_RE.test(u)).map((u) => `echo "C|${u}|$(xe vm-param-get uuid=${u} param-name=tags | tr -d ' ')|$(xe vm-param-get uuid=${u} param-name=power-state)"`).join("\n") + `\necho "END|1"\n`;
}
/** The uuids that are positively RELEASED: the read ended (END line), the VM's line is there, the contained tag is
 *  gone and it runs. Anything else (no line, a cut read, a paused or halted VM, the tag still on) is "contained". */
export function parseReleased(text: string, uuids: string[]): Set<string> {
	const out = new Set<string>();
	const lines = text.split("\n");
	if (!lines.some((l) => l.trim() === "END|1")) return out;
	for (const l of lines) {
		const f = l.trim().split("|");
		if (f[0] !== "C" || f.length !== 4 || !uuids.includes(f[1]) || !UUID_RE.test(f[1])) continue;
		if (!f[2].split(",").includes("contained") && f[3] === "running") out.add(f[1]);
	}
	return out;
}

// ---------------------------------------------------------------------------------------------------
// Rules (pure)
// ---------------------------------------------------------------------------------------------------
/** g3 (F36): for a G3 hit that names no VM, what made the attribution uncertain, so the tick can tell whether
 *  every source of the doubt is legitimately busy (see the suppression in tick()). */
export type G3Detail = {
	growth: number; minutes: number; unattributed: number;
	unknown: { uuid?: string; name: string; why: string }[];          // VMs whose writes in the window cannot be known
	writers: { uuid: string; name: string; bytes: number }[];        // VMs whose writes are known, most first
};
export type Hit = { rule: Finding["rule"]; uuid?: string; vm: string; evidence: string; g3?: G3Detail };
const MIN = 60_000;

/** F22: what the gateway rules need besides the events and the inventory. links: agent-gw's NIC MAC per interface
 *  (read from agent-gw's kernel, `ip -o link`); lockedSince: when the network (XAPI uuid) was first seen fully locked
 *  in an unbroken run of inventory reads, given the gateway VM (whose own NICs do not count), or undefined;
 *  marginMs: how much later than that an event must be to count (clock skew between agent-gw and the Mac, and the
 *  read itself); ceiling (F25): agent-gw's logged lines per second per sending MAC, PER KIND (each logged prefix has its
 *  own per-MAC set on agent-gw, wp-sbxnet 04af093), and the kinds judged; lan-drop at its ceiling is G1, in-drop G5
 *  budget; undefined = not judged. Without a context nothing is ever certain (fail closed). */
export type AttrCtx = {
	links: Record<string, string>;
	lockedSince: (network: string, gwVm: string) => number | undefined;
	marginMs: number;
	ceiling?: { perSec: number; kinds: GwEvent["kind"][] };
};
/** F25: share of a sender's whole log budget over the 5-minute window that counts as "kept at the ceiling" (the
 *  budget is perSec x 300 lines; the burst and the window's ragged ends make the full figure unreachable). */
export const CEILING_SHARE = 0.8;
/** F25: distinct source MACs XAPI does not know, on one gateway interface in 5 minutes, that count as a guest making
 *  up MACs (alert only: such senders can never be named). */
export const FORGED_MACS = 8;

/** F22: a NIC's EFFECTIVE locking mode: its own, or for "network_default" its network's default-locking-mode
 *  ("unlocked" or "disabled"; anything unknown stays "network_default", which counts as unlocked: fail closed). */
export function lockOf(v: VifInfo, inv: Inventory): string {
	if (v.locking !== "network_default") return v.locking;
	const d = inv.nets?.[v.network]?.lockDefault;
	return d === "disabled" || d === "unlocked" ? d : "network_default";
}
/** F22: is this event's source MAC CERTAINLY its sender's? Returns the VM uuid when it is; otherwise the candidate
 *  VM (when XAPI knows the MAC at all) and why it cannot be trusted. Rules in the header comment. */
export function attribute(e: GwEvent, inv: Inventory, ctx: AttrCtx | undefined): { uuid?: string; candidate?: string; why: string } {
	if (!e.mac) return { why: "no source MAC" };
	const cand = inv.macs[e.mac];
	if (!cand) return { why: "MAC unknown to XAPI" };
	const no = (why: string) => ({ candidate: cand, why });
	if (!ctx || !inv.vifs || !inv.nets) return no("NIC locking state not read");
	if (inv.dupMacs?.includes(e.mac)) return no("MAC on more than one NIC");
	const vif = inv.vifs.find((v) => v.mac === e.mac)!;
	const gwMac = ctx.links[e.iface];
	const gwVif = gwMac ? inv.vifs.find((v) => v.mac === gwMac) : undefined;
	if (!gwVif) return no(`agent-gw's ${e.iface} not matched to an XAPI network`);
	if (gwVif.network !== vif.network) return no(`its NIC is not on the network agent-gw's ${e.iface} serves`);
	const net = inv.nets[vif.network];
	if (!net) return no("its network is not in the inventory");
	if (net.pifs > 0) return no("its network has a physical interface (hosts outside XAPI can send there)");
	if (vif.locking !== "locked") return no(`its NIC is not locked to its MAC (locking-mode ${lockOf(vif, inv) || "unknown"})`);
	// agent-gw's own NICs (set explicitly "unlocked" by agent-gw-setup.sh) do not count: the gateway is trusted.
	const open = inv.vifs.find((v) => v.network === vif.network && v.vm !== gwVif.vm && !["locked", "disabled"].includes(lockOf(v, inv)));
	if (open) return no(`another NIC on its network is not locked (${inv.vms[open.vm]?.name ?? open.vm})`);
	if (e.src && e.src !== "0.0.0.0" && !vif.ipv4.includes(e.src)) return no(`source ${e.src} is not an address its NIC may send from`);
	const since = ctx.lockedSince(vif.network, gwVif.vm);
	if (since === undefined || e.at < since + ctx.marginMs) return no("its network was not yet seen fully locked when this was sent");
	return { uuid: cand, why: "" };
}

/** G1/G5 over the events of the last 5 minutes. gwAddr: the gateway's own address per interface.
 *  Events whose sender is CERTAIN (attribute()) are judged per VM and may name it. Every other event of an
 *  interface (MAC unknown to XAPI, no MAC, or a MAC that cannot be trusted) goes into ONE pool per interface, judged
 *  as a whole and reported as at most one hit per rule, labelled "unknown sender on <iface>" with no uuid: alert only.
 *  F13: the label names the interface (set by agent-gw's kernel, never by the guest), so made-up MACs cannot mint
 *  findings; F25: judged together, a guest rotating its MAC per frame cannot split the count below the thresholds. */
export function gwRules(events: GwEvent[], inv: Inventory, now: number, th: GuardConfig["thresholds"], gwAddr: Record<string, string>, ctx?: AttrCtx): Hit[] {
	const win = events.filter((e) => e.at > now - 5 * MIN);
	type Acc = { private: Set<string>; martian: number; gwPorts: Set<string>; iface: string; lines: number; perKind: Map<string, number>;
		macs: Set<string>; unknownMacs: Set<string>; cands: Map<string, string> };
	const acc = (iface: string): Acc => ({ private: new Set(), martian: 0, gwPorts: new Set(), iface, lines: 0, perKind: new Map(), macs: new Set(), unknownMacs: new Set(), cands: new Map() });
	const per = new Map<string, Acc>(), pool = new Map<string, Acc>();
	/** Is this agent-gw interface positively on a network with a physical interface (the WAN)? Unknown counts as not. */
	const wanIface = (iface: string) => {
		const m = ctx?.links[iface], v = m ? inv.vifs?.find((x) => x.mac === m) : undefined;
		return !!v && (inv.nets?.[v.network]?.pifs ?? 0) > 0;
	};
	for (const e of win) {
		const a = attribute(e, inv, ctx);
		const s = a.uuid ? (per.get(a.uuid) ?? per.set(a.uuid, acc(e.iface)).get(a.uuid)!) : (pool.get(e.iface) ?? pool.set(e.iface, acc(e.iface)).get(e.iface)!);
		// F25: every logged line of a judged kind counts towards that kind's per-sender budget, BEFORE the filters below
		// (floods to link-local, broadcast or port-less targets are ignored as probes but still eat the budget).
		if (ctx?.ceiling?.kinds.includes(e.kind)) { s.lines++; s.perKind.set(e.kind, (s.perKind.get(e.kind) ?? 0) + 1); }
		if (!a.uuid) {
			// Review (c): MAC forging is counted only from probe-kind lines (lan-drop, in-drop, spoof/martian) on a sandbox
			// interface: agw-drop/agw-allow lines, and anything on an interface whose network has a physical interface
			// (the WAN, where LAN hosts' own MACs appear), are no sign of a guest making up MACs.
			if (e.mac) { s.macs.add(e.mac); if (!a.candidate && e.kind !== "allow" && e.kind !== "drop" && !wanIface(e.iface)) s.unknownMacs.add(e.mac); } else s.macs.add("no MAC");
			if (a.candidate && s.cands.size < 8 && !s.cands.has(a.candidate)) s.cands.set(a.candidate, a.why);
		}
		if (e.kind === "allow" || e.kind === "drop") continue; // internet traffic: allowed, or simply not on the list
		if (e.kind === "martian") s.martian++;
		else if (e.dst && !ignorable(e.dst)) {
			const target = `${e.dst}:${e.proto ?? "?"}${e.dport !== undefined ? `/${e.dport}` : ""}`;
			if (e.kind === "in-drop" && e.dst === gwAddr[e.iface]) s.gwPorts.add(target); // the gateway's own address: G5
			else if (isPrivate(e.dst)) s.private.add(target);                                  // LAN, other owners, other gateways: G1
		}
	}
	const hits: Hit[] = [];
	const g1 = (s: Acc) => `${s.private.size} private destinations in 5 min (${[...s.private].slice(0, 6).join(", ")})${s.martian ? `, ${s.martian} spoofed-source packets` : ""}`;
	const g5 = (s: Acc) => `${s.gwPorts.size} gateway ports tried in 5 min (${[...s.gwPorts].slice(0, 6).join(", ")})`;
	const full = ctx?.ceiling ? CEILING_SHARE * ctx.ceiling.perSec * 300 : Infinity;
	for (const [uuid, s] of per) {
		const vm = inv.vms[uuid]?.name ?? uuid;
		// F25: a certain sender whose own logged drops of one kind filled that kind's budget for the window: what it
		// tried there cannot all be seen. lan-drop (LAN, other owners) is G1's signal; in-drop (the gateway) G5's.
		const lan = s.perKind.get("lan-drop") ?? 0, inp = s.perKind.get("in-drop") ?? 0;
		const ceil = (n: number, k: string) => `; its logged ${k} lines kept agent-gw's per-sender log limit for them full for 5 min (${n} lines), so what it tried cannot all be seen`;
		if (s.private.size >= th.g1_distinct || s.martian >= th.g1_martian || lan >= full) hits.push({ rule: "G1", uuid, vm, evidence: g1(s) + (lan >= full ? ceil(lan, "agw-lan-drop") : "") });
		if (s.gwPorts.size >= th.g5_ports || inp >= full) hits.push({ rule: "G5", uuid, vm, evidence: g5(s) + (inp >= full ? ceil(inp, "agw-in-drop") : "") });
	}
	for (const s of pool.values()) {
		const n = s.macs.size, some = [...s.macs].slice(0, 4).join(", ") + (n > 4 ? ` and ${n - 4} more` : "");
		const cands = [...s.cands].map(([u, why]) => `${inv.vms[u]?.name ?? u} (${why})`).join("; ");
		const who = `${n} sender MAC${n === 1 ? "" : "s"} that cannot be attributed with certainty (${some})${cands ? `; possible sender${s.cands.size === 1 ? "" : "s"}: ${cands}` : ""}`;
		const vm = `unknown sender on ${s.iface}`;
		// F25: a guest on an unlocked NIC making up a new MAC per frame is still reported (never named): by the number
		// of MACs XAPI does not know, or by the pool's logged lines reaching one sender's whole budget.
		const forged = (s.unknownMacs.size >= FORGED_MACS ? `; ${s.unknownMacs.size} source MACs unknown to XAPI (a guest making up MACs?)` : "")
			+ ([...s.perKind.values()].some((n) => n >= full) ? `; ${s.lines} logged drops in 5 min, a whole sender's log budget or more for one kind` : "");
		if (s.private.size >= th.g1_distinct || s.martian >= th.g1_martian || forged) hits.push({ rule: "G1", vm, evidence: `${g1(s)}${forged}, together from ${who}` });
		if (s.gwPorts.size >= th.g5_ports) hits.push({ rule: "G5", vm, evidence: `${g5(s)}, together from ${who}` });
	}
	return hits;
}

/** F36: the share of the SR's growth that may be left unexplained by the VMs' known writes before naming a writer is
 *  no longer certain (VHD metadata, rounding of the 30-second samples). */
export const G3_UNATTRIBUTED = 0.1;
/** F36: the label of a G3 alert that names no VM (stable, so one finding is updated rather than new ones made). */
export const G3_UNNAMED = "local SR (writer not certain)";
/** G2-G4 over the host samples (oldest first). opTargets (F36): the exact names of the VMs the operation lock's holder
 *  works on; one with no complete interval in G3's window (being built or reverted: dom0 writes its disk, which no
 *  sector counter shows) is an unknown interval, so nobody is named while it runs. */
export function hostRules(samples: HostSample[], th: GuardConfig["thresholds"], opTargets: string[] = []): Hit[] {
	const hits: Hit[] = [];
	if (samples.length < 2) return hits;
	const last = samples.at(-1)!;
	const rate = (a: HostSample, b: HostSample, uuid: string, k: "tx_bytes" | "wsect" | "cpu_s") => {
		const x = a.vms.find((v) => v.uuid === uuid), y = b.vms.find((v) => v.uuid === uuid);
		if (!x || !y || y[k] < x[k] || b.at <= a.at) return undefined; // restarted domain: counters reset
		return (y[k] - x[k]) / ((b.at - a.at) / 1000);
	};
	const since = (ms: number) => samples.filter((s) => s.at >= last.at - ms);
	for (const v of last.vms) {
		// G2: every interval in the last 2 minutes above the threshold (at least 3 intervals).
		const w = since(2 * MIN + 5000);
		const tx = w.slice(1).map((s, i) => rate(w[i], s, v.uuid, "tx_bytes"));
		if (tx.length >= 3 && tx.every((r) => r !== undefined && r > th.g2_mib_s * 2 ** 20))
			hits.push({ rule: "G2", uuid: v.uuid, vm: v.name, evidence: `sending ${(Math.min(...(tx as number[])) / 2 ** 20).toFixed(0)}-${(Math.max(...(tx as number[])) / 2 ** 20).toFixed(0)} MiB/s for 2 min` });
		// G4: all vCPUs at th.g4_pct or more for 15 min.
		const c = since(15 * MIN + 5000);
		if (c.length >= 2 && c.at(-1)!.at - c[0].at >= 14 * MIN) {
			const r = rate(c[0], c.at(-1)!, v.uuid, "cpu_s");
			if (r !== undefined && r >= (th.g4_pct / 100) * v.vcpus) hits.push({ rule: "G4", uuid: v.uuid, vm: v.name, evidence: `${(100 * r / v.vcpus).toFixed(0)} % of ${v.vcpus} vCPU(s) for 15 min` });
		}
	}
	// G3: the SR's 5-minute fill rate, and who wrote it.
	// Both ends of the window need a real storage reading (size > 0): a sample without one must never be the
	// baseline, or the SR's whole usage would look like five minutes of growth.
	const s5 = since(5 * MIN + 5000).filter((s) => s.sr.size > 0 && Number.isFinite(s.sr.used));
	if (s5.length >= 2 && last.sr.size > 0 && Number.isFinite(last.sr.used)) {
		const a = s5[0], dt = (last.at - a.at) / 1000;
		const grow = (last.sr.used - a.sr.used) / dt;
		if (grow > 0) {
			const minutes = (last.sr.size - last.sr.used) / grow / 60;
			if (minutes < th.g3_minutes) {
				// F36 (2026-12-02, owner's decision "alert if unsure"): name a VM only when the attribution is certain.
				// The rule used to read each VM's writes through rate(), which returns nothing for a domain whose counter
				// restarted (a guest reboot), and then counted that as zero: a filler that rebooted itself vanished from
				// the sum and whoever wrote most of the rest got the blame (and a pause). Now, over the window [a, last]:
				//  - every VM seen in ANY sample of the window is accounted for (one that halts just before the last
				//    sample does not vanish either). Its writes are KNOWN only when it is in both end samples with the
				//    same domain id (a restart gives a new one, even if its counter happens not to fall) and a counter
				//    that did not fall; otherwise it is an unknown interval. A name held by two domains (E097, left out
				//    of the sample) is unknown too;
				//  - known writes (sectors x 512) are compared with the SR's growth in bytes. Growth they leave
				//    unexplained beyond G3_UNATTRIBUTED (dom0 writing a new VM's image, a VM not sampled) is a doubt;
				//  - certain = no unknown interval, the growth explained, the top writer's own writes could make
				//    g3_share of the growth, AND everyone else's writes together could not make more than the rest
				//    (1 - g3_share). The last condition is the bystander case: a VM that overwrote its own data, or wrote
				//    to a disk on another SR (which grows nothing here), can no longer be named just for writing most.
				// Anything else gives an alert with no VM (stable label G3_UNNAMED), the doubt in the evidence and in
				// `g3` for the tick (which may suppress it while every source of the doubt is legitimately busy).
				// Caveat (VHD allocation): a sole filler writing sparsely (a new 2 MiB block per small write) grows the
				// SR far more than it writes, so it is now alerted, not named.
				const win = samples.filter((s) => s.at >= a.at && s.at <= last.at);
				const seen = new Map<string, string>();
				for (const s of win) for (const v of s.vms) seen.set(v.uuid, v.name);
				const writers: G3Detail["writers"] = [], unknown: G3Detail["unknown"] = [];
				for (const [uuid, name] of seen) {
					const x = a.vms.find((v) => v.uuid === uuid), y = last.vms.find((v) => v.uuid === uuid);
					if (x && y && x.domid === y.domid && y.wsect >= x.wsect) writers.push({ uuid, name, bytes: (y.wsect - x.wsect) * 512 });
					else unknown.push({ uuid, name, why: !x ? "started or appeared during the window" : !y ? "stopped, restarted or not sampled at the end of the window" : x.domid !== y.domid ? "restarted (new domain)" : "its write counter fell" });
				}
				for (const n of new Set(win.flatMap((s) => s.duplicates ?? []))) unknown.push({ name: n, why: "name held by two domains, not sampled" });
				// A bystander overwriting its own data while dom0 writes a new VM's image looks exactly like a sole filler
				// to the counters (F36 objection 4): the operation's own target, without a complete interval, is a doubt.
				for (const n of opTargets) if (!writers.some((w) => w.name === n) && !unknown.some((u) => u.name === n)) unknown.push({ name: n, why: "is the target of the operation in progress (its disk may be written by dom0)" });
				writers.sort((x, y) => y.bytes - x.bytes);
				const growth = last.sr.used - a.sr.used;
				const known = writers.reduce((n, x) => n + x.bytes, 0);
				const unattributed = Math.max(0, growth - known);
				const top = writers[0], others = known - (top?.bytes ?? 0);
				const head = `local SR full in ${minutes.toFixed(0)} min at +${(grow / 2 ** 20).toFixed(0)} MiB/s`;
				const pct = (b: number) => `${(100 * b / growth).toFixed(0)} %`;
				if (top && !unknown.length && unattributed <= G3_UNATTRIBUTED * growth && top.bytes >= th.g3_share * growth && others <= (1 - th.g3_share) * growth)
					hits.push({ rule: "G3", uuid: top.uuid, vm: top.name, evidence: `${head}; this VM wrote ${pct(top.bytes)} of the growth, all other VMs together ${pct(others)}` });
				else {
					const why = [
						...unknown.slice(0, 4).map((u) => `${u.name} ${u.why}`),
						...(unattributed > G3_UNATTRIBUTED * growth ? [`${pct(unattributed)} of the growth written by no sampled VM`] : []),
						...(top && others > (1 - th.g3_share) * growth ? [`other VMs wrote ${pct(others)} of the growth too`] : []),
						...(top && top.bytes < th.g3_share * growth ? [`the most any one VM wrote is ${pct(top.bytes)} of the growth`] : []),
					];
					hits.push({ rule: "G3", vm: G3_UNNAMED, evidence: `${head}; no VM can be named as the writer with certainty: ${why.join("; ") || "no VM sampled"}${writers.length ? `. Known writers: ${writers.slice(0, 3).map((w) => `${w.name} ${pct(w.bytes)}`).join(", ")}` : ""}`,
						g3: { growth, minutes, unattributed, unknown, writers } });
				}
			}
		}
	}
	return hits;
}

/** Roadmap 2.7 (R4): is this inventory record a restore-test copy? Only when its record carried a tags field (tagsKnown,
 *  F18) and that list holds the tag: never by name. The one check decide() and the loop's hit filter share. */
export function restoreCopyRecord(v: { tags: string[]; tagsKnown?: boolean } | undefined): boolean {
	return !!v && v.tagsKnown === true && isRestoreCopy(v.tags);
}

// ---------------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------------
export type GuardDeps = {
	stateDir: string;
	dom0: (script: string) => Promise<string>;           // bash on dom0, stdout
	gwLog: (sinceSec: number) => Promise<string>;
	/** Phase 11: called with each tick's NEW gateway events (each event once), for the sandbox egress counts. Optional. */
	onGwEvents?: (events: GwEvent[]) => void;        // agent-gw: "ADDR|<iface>|<ip>" lines, then journalctl -k -o short-unix since
	contain: (vm: string, reason: string) => Promise<{ ok: boolean; line: string }>; // scripts/vm-contain.sh pause
	/** Legitimately busy. all: the monthly patch run or an XO backup runs (exempts only VMs positively known not to be
	 *  sandboxes, F18); vms: the EXACT names of the operation lock holder's targets (a plan's VM, or with-ops-lock.sh
	 *  --vm), never words of its text. */
	busy: () => Promise<{ all: boolean; vms: string[] }>;
	/** F25: agent-gw's per-sender log limit (lines per second per source MAC) and the event kinds that share it; when
	 *  absent, the ceiling signal is not judged. */
	gwLogLimit?: { perSec: number; kinds: GwEvent["kind"][] };
	logmd: (t: string) => Promise<void>;
	notify: (title: string, text: string) => Promise<void>;
	/** W0.4: the phone. Containment notices (a VM paused, or a pause that failed) go here at priority 1, outside the hourly limit. Optional: without it only the Mac is told. */
	push?: (prio: 1, title: string, text: string, opts: { unlimited: true }) => Promise<void>;
	now?: () => number;
	/** Successful ticks a scope must have spent in observe before its act_from date may switch it to act.
	 *  Default MIN_OBSERVE_TICKS (24 h of 30 s ticks); the self-test sets a small number. */
	minObserveTicks?: number;
};
/** Write a whole file atomically (E027): a temporary file in the same directory, then a rename over the old one, so
 *  a reader (or a crash mid-write) never sees half a file. Mode 0600 as before. */
function writeAtomic(f: string, text: string) {
	const tmp = `${f}.tmp-${process.pid}`;
	// A write or rename that fails takes its temporary file with it (REVIEW-9), then the error goes on to the caller.
	try { writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, f); }
	catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
/** Why a parsed guard.json cannot be used, or undefined when it can (E027). Only what guard-ctl.sh writes is
 *  accepted: modes "observe"/"act", enabled true/false, act_from an object of strings, thresholds numbers. */
function checkConfig(raw: any): string | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "not a JSON object";
	for (const k of ["sandboxes", "others"]) if (raw[k] !== undefined && raw[k] !== "observe" && raw[k] !== "act") return `${k} is "${String(raw[k]).slice(0, 20)}", not observe or act`;
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return "enabled is not true or false";
	if (raw.act_from !== undefined && (!raw.act_from || typeof raw.act_from !== "object" || Object.values(raw.act_from).some((v) => typeof v !== "string"))) return "act_from is not an object of dates";
	if (raw.thresholds !== undefined && (!raw.thresholds || typeof raw.thresholds !== "object" || Object.values(raw.thresholds).some((v) => typeof v !== "number" || !Number.isFinite(v)))) return "thresholds are not numbers";
	return undefined;
}
/** 24 h of 30-second ticks: the least observing that counts as "an observe period" (review 2026-12-01). */
export const MIN_OBSERVE_TICKS = 2880;

export function createGuard(d: GuardDeps) {
	const cfgFile = join(d.stateDir, "guard.json"), stFile = join(d.stateDir, "guard-state.json"), holdFile = join(d.stateDir, "guard-hold.json");
	const now = () => (d.now ? d.now() : Date.now());
	// readJson: for files where a default is the right answer when they cannot be read (the test hold file).
	const readJson = <T>(f: string, def: T): T => { try { return { ...def, ...JSON.parse(readFileSync(f, "utf8")) }; } catch { return def; } };
	if (!existsSync(cfgFile)) writeAtomic(cfgFile, JSON.stringify(DEFAULT_CONFIG, null, 1));
	// gwSince: whole seconds, what journalctl is asked for. gwLast: the newest gateway event already counted, in ms
	// with its fraction, so lines of that same second that are read again are not counted again.
	// observed: per scope, how long the guard has really watched in observe mode (successful ticks). A state file
	// that is new, lost or unreadable starts at zero, so "no would-act findings" can never mean "nothing was watched".
	type StateV1 = { findings: Finding[]; gwSince: number; gwLast?: number; wouldAct: Record<string, number>; nagged: Record<string, string>; errors: number; lastRun?: string; lastError?: string;
		observed: Record<string, { since: string; ticks: number }>; incompleteSamples: number };
	// stateLost (E027): when the state file was present but unreadable at start, the time it was found so; a copy of
	// the bad file is kept next to it. Informational: the observe period starts again from zero as it always did.
	type State = StateV1 & { stateLost?: string };
	const freshState = (): State => ({ findings: [], gwSince: Math.floor(now() / 1000) - 60, wouldAct: {}, nagged: {}, errors: 0, observed: {}, incompleteSamples: 0 });
	let st: State = freshState();
	// E027: "absent" (a first start: defaults are right) is told apart from "present but unreadable" (a damaged
	// write, a hand edit): the second is never silent. Fields missing from a readable file still take their
	// defaults, as before, so a state file written by the previous version loads unchanged.
	if (existsSync(stFile)) {
		try {
			const raw = JSON.parse(readFileSync(stFile, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
			st = { ...st, ...raw };
		} catch (e: any) {
			const when = new Date(now()).toISOString();
			const keep = `${stFile}.unreadable-${when.replace(/[:.]/g, "-")}`;
			try { copyFileSync(stFile, keep); } catch {}
			st.stateLost = when;
			const text = `guard-state.json could not be read (${String(e?.message ?? e).slice(0, 120)}); a copy was kept as ${basename(keep)}. The guard starts a new record: the would-act findings and observed time of the observe period so far are lost, and the 24 h of observing before a switch to act start again.`;
			// Not awaited (we are in the constructor); wrapped so that even a dependency that throws synchronously or
			// returns no promise can never stop the guard from being created on this very path.
			Promise.resolve().then(() => d.logmd(`Guard state unreadable** (PHASE8.md 8c): ${text}`)).catch(() => {});
			Promise.resolve().then(() => d.notify("vmh000 guard", text.slice(0, 240))).catch(() => {});
		}
	}
	const minObserve = d.minObserveTicks ?? MIN_OBSERVE_TICKS;
	/** A containment notice: the Mac as before, and the phone (priority 1, unlimited). A failing push never stops the guard. */
	// The phone gets FIXED text only (no VM name, rule or evidence: guest-derived text stays on the Mac and in the console).
	const notifyContain = async (title: string, text: string, ok = true) => {
		await d.notify(title, text);
		try { await d.push?.(1, ok ? "A VM was contained" : "A VM could not be contained", "Open the console", { unlimited: true }); } catch { /* the Mac notice was shown; the guard goes on */ }
	};
	const save = () => writeAtomic(stFile, JSON.stringify(st, null, 1));
	// E027: an unreadable guard.json (half written by guard-ctl.sh, a typing mistake) no longer becomes the built-in
	// defaults: the last good settings stay in force, nothing is written over the file, and the guard does not
	// switch any scope to act until the file reads again. With no good settings yet (unreadable at start): observe
	// everywhere with no act_from date. The owner is told from the second unreadable tick in a row (one bad read can
	// be guard-ctl.sh writing at that moment).
	let goodCfg: GuardConfig | undefined, cfgError: string | undefined, cfgBadTicks = 0;
	// track: only the tick records what it read (REVIEW-8); status() reads without changing the error the tick's
	// switch gate looks at, so a /v1/guard call during a tick cannot flip that gate.
	const config = (track = true): GuardConfig => {
		try {
			const raw = JSON.parse(readFileSync(cfgFile, "utf8"));
			const bad = checkConfig(raw);
			if (bad) throw new Error(bad);
			const c: GuardConfig = { ...DEFAULT_CONFIG, ...raw, thresholds: { ...DEFAULT_CONFIG.thresholds, ...raw.thresholds } };
			if (track) { goodCfg = c; cfgError = undefined; }
			return c;
		} catch (e: any) {
			// Absent (deleted by hand after the start): the defaults, as before.
			if (!existsSync(cfgFile)) { if (track) cfgError = undefined; return { ...DEFAULT_CONFIG }; }
			if (track) cfgError = String(e?.message ?? e).slice(0, 200);
			return goodCfg ?? { ...DEFAULT_CONFIG, sandboxes: "observe", others: "observe", act_from: {} };
		}
	};
	const samples: HostSample[] = [];
	let events: GwEvent[] = [];
	let inv: Inventory = { vms: {}, macs: {} }, invAt = 0;
	// F22: one entry per accepted inventory read (newest last, the last 30 minutes, in memory: after a restart nothing
	// is certain until the networks have been seen locked again): per network, the VMs that have a NIC on it which is
	// neither locked nor disabled, and its number of physical interfaces.
	type InvSnap = { at: number; open: Record<string, string[]>; pifs: Record<string, number> };
	let invHist: InvSnap[] = [];
	const takeInv = (next: Inventory, at: number) => {
		inv = next; invAt = at;
		const open: Record<string, string[]> = {}, pifs: Record<string, number> = {};
		for (const [u, n] of Object.entries(next.nets ?? {})) { pifs[u] = n.pifs; open[u] = []; }
		for (const v of next.vifs ?? []) if (!["locked", "disabled"].includes(lockOf(v, next))) (open[v.network] ??= []).push(v.vm);
		invHist = [...invHist.filter((s) => s.at > at - 30 * MIN && s.at < at), { at, open, pifs }];
	};
	/** F22: the time of the oldest read in the unbroken run of reads (up to the newest) in which `network` existed, had
	 *  no physical interface and no NIC other than the gateway VM's that was not locked; undefined when the newest read
	 *  does not show it so. Locking may have happened at any moment since the read before, so the run's first read
	 *  time is the earliest moment known to be locked. */
	const lockedSince = (network: string, gwVm: string): number | undefined => {
		let since: number | undefined;
		for (let i = invHist.length - 1; i >= 0; i--) {
			const s = invHist[i];
			if (!(network in s.pifs) || s.pifs[network] > 0 || (s.open[network] ?? []).some((vm) => vm !== gwVm)) break;
			since = s.at;
		}
		return since;
	};
	let gwLinks: Record<string, string> = {}; // F22: agent-gw's NIC MAC per interface, from its last good read
	let certainOff = false; // F22: set for one tick when the re-read before a pause failed: nothing is certain then
	let g3Suppressed = 0, g3SuppressedLast: { at: string; evidence: string } | undefined; // F36: nameless G3 alerts held back while busy
	let running = false;
	let incompleteRun = 0; // incomplete host samples in a row (in memory): the owner is told at the fourth
	let saveError: string | undefined; // the last failed state write (in memory: it could not be saved), see E103
	let gwAddr: Record<string, string> = {}; // agent-gw's own address per interface, from its last good read
	let dupNames: string[] = []; const dupRun = new Map<string, number>(); // E097: names held by two domains (last sample); samples in a row showing each
	let gwSkew: number | undefined, skewTold = false; // E098: agent-gw's clock minus the Mac's (s), when it prints it
	let lastTick: string | undefined, sourceErrors: string[] = []; // the last tick whose rules ran, and what failed in it

	/** F10: a hit names a VM (by dom0 uuid) that the inventory does not know yet (made since the last read): read the
	 *  inventory again at once rather than up to 5 minutes later, at most once a minute. A failure keeps the old one. */
	let invTried = 0;
	/** F10: for each VM seen released, when it had been paused (in memory, like the samples): its own G2/G3 hits wait
	 *  until the rule's window (by sample time) lies wholly after the pause. */
	const releasedAt = new Map<string, number>();
	async function knowVm(uuid: string | undefined, t: number) {
		if (!uuid || inv.vms[uuid] || t - Math.max(invAt, invTried) <= MIN) return;
		invTried = t;
		try { takeInv(parseInventory(await d.dom0(INVENTORY_SCRIPT)), t); } catch {}
	}

	/** Scope and whether the guard may act on this VM for this rule. */
	function decide(c: GuardConfig, uuid: string | undefined, rule: Finding["rule"]): { mode: Mode | "alert"; why?: string } {
		if (rule === "G4") return { mode: "alert", why: "G4 never contains" };
		if (!uuid) return { mode: "alert", why: "sender unknown to XAPI" };
		const v = inv.vms[uuid];
		if (!v) return { mode: "alert", why: "VM not in the inventory" };
		if (v.name === "xo") return { mode: "alert", why: "xo is never contained by the guard" };
		if (v.tags.includes("sandbox")) return { mode: c.sandboxes };
		// Roadmap 2.7 (R4, ruling D of fix round 1): a restore-test copy (a restored backup booted with no network to prove
		// it boots). Only G3 can reach here for one (ruleHits drops its G1/G2/G4/G5 hits: no network, and its CPU is the
		// restore job's own boot check), and only when no job owns it: a lock naming it, or a backup or patch run, makes it
		// exempt before decide() is asked. An unowned copy that certainly fills the SR is disposable and nobody else would
		// stop it, so it follows the "others" scope like any VM (observe or act, as configured). Checked AFTER the sandbox
		// line: a VM tagged sandbox keeps the sandbox scope whatever else it is tagged.
		if (restoreCopyRecord(v)) return rule === "G3" ? { mode: c.others } : { mode: "alert", why: `${rule} is not judged for a restore-test copy` };
		// F6: agent-gw's G2 counter (its dom0 vif rx bytes, summed over every NIC) holds what it FORWARDS to the
		// sandboxes and what it ANSWERS them: allow-listed downloads, echo replies, DNS answers. A sandbox can drive
		// that past the threshold itself (it sends little: requests and ACKs), and pausing the gateway of every owner
		// network would cut off every owner's sandboxes (DHCP, DNS, egress, the agent's jump host) and the guard's own
		// G1/G5 source until the owner releases it. So a flood on agent-gw is reported, never contained; the owner
		// can still stop it by hand (scripts/vm-contain.sh). G3 (storage) still follows the "others" scope.
		// Checked AFTER the sandbox line so that a VM tagged sandbox can never borrow the exemption by its name.
		if (v.name === "agent-gw" && rule === "G2") return { mode: "alert", why: "agent-gw forwards and answers the sandboxes' traffic, so a flood on it is never contained by the guard" };
		if (rule === "G2" || rule === "G3") return { mode: c.others };
		return { mode: "alert", why: `${rule} contains sandboxes only` };
	}

	/** Switch a scope from observe to act on its act_from date, if its observe period was clean AND really
	 *  happened: the scope must have been watched for minObserve successful ticks (counted here, once per tick). */
	async function maybeSwitch(c: GuardConfig) {
		const today = new Date(now()).toISOString().slice(0, 10);
		for (const scope of ["sandboxes", "others"] as const) {
			// Count this tick for a scope in observe; a scope in act has no observe period (it starts again from
			// zero if the owner sets it back to observe).
			if (c[scope] !== "observe") { delete st.observed[scope]; continue; }
			const ob = st.observed[scope] ?? (st.observed[scope] = { since: new Date(now()).toISOString(), ticks: 0 });
			ob.ticks++;
			const from = c.act_from[scope];
			if (!from || today < from) continue;
			const n = st.wouldAct[scope] ?? 0;
			if (ob.ticks < minObserve) {
				if (st.nagged[scope] !== today) {
					st.nagged[scope] = today;
					await d.notify("vmh000 guard", `${scope}: still observe-only: observed for ${(ob.ticks / 120).toFixed(1)} h of the ${(minObserve / 120).toFixed(0)} h needed before switching to act`);
				}
			} else if (n === 0) {
				// E100: c was read at the start of the tick, before seconds of waiting on ssh; guard-ctl.sh may have
				// changed guard.json since. Re-read it now, switch only if it still says observe for this scope with
				// the same date and the guard on, and change only this one key of what is in the file.
				let fresh: any;
				// Absent (deleted since the start): config() gave the defaults, so the defaults are what is switched and
				// written again (REVIEW-7), as before E100. Unreadable: no switch.
				try { fresh = JSON.parse(readFileSync(cfgFile, "utf8")); } catch { fresh = existsSync(cfgFile) ? undefined : structuredClone(DEFAULT_CONFIG); }
				if (!fresh || checkConfig(fresh) || fresh.enabled === false || (fresh[scope] ?? DEFAULT_CONFIG[scope]) !== "observe"
					|| (fresh.act_from ?? DEFAULT_CONFIG.act_from)[scope] !== from) continue; // changed meanwhile: the next tick decides
				fresh[scope] = "act";
				writeAtomic(cfgFile, JSON.stringify(fresh, null, 1));
				c[scope] = "act";
				await d.logmd(`Guard** (PHASE8.md 8c): ${scope} switched from observe to ACT on ${today}: no would-act findings in the observe period.`);
				await d.notify("vmh000 guard", `${scope}: automatic containment is now ON (observe period was clean)`);
			} else if (st.nagged[scope] !== today) {
				st.nagged[scope] = today;
				await d.notify("vmh000 guard", `${scope}: still observe-only: ${n} would-act finding(s) to review (scripts/guard-ctl.sh)`);
			}
		}
	}

	async function tick() {
		if (running) return; running = true;
		try {
			const c = config();
			// REVIEW-4: the unreadable-state mark (E027) is informational; it is cleared a day after it was set, so a
			// status alert on it does not last for ever (the observe period it reported restarted at the time).
			if (st.stateLost && now() - Date.parse(st.stateLost) > 24 * 3600_000) delete st.stateLost;
			// E027: an unreadable guard.json is reported from its second tick in a row, once per run of bad reads.
			if (cfgError) { if (++cfgBadTicks === 2) await d.notify("vmh000 guard", `guard.json cannot be read (${cfgError}): the last good settings stay in force and nothing switches to act until it is fixed (scripts/guard-ctl.sh)`.slice(0, 240)).catch(() => {}); }
			else cfgBadTicks = 0;
			// E101: while switched off, keep the gateway cursor at now. Otherwise the first tick after "on" asks
			// agent-gw for the whole time off in one batch (events older than 6 minutes are thrown away anyway).
			if (!c.enabled) { st.gwSince = Math.floor(now() / 1000); return; }
			const t = now();
			// E016: every source is read in its own try. One that fails is recorded (and counted in errors, so the
			// owner and the agent's guard duty still hear of it), but the rules still run on what the others gave:
			// agent-gw down must not switch off the flood and storage rules, which need dom0 only, and the reverse.
			const failed: string[] = [];
			const why = (e: any) => String(e?.message ?? e).slice(0, 200);
			// A failed inventory refresh keeps the last good inventory and is retried on the next tick.
			// F18: a read that is not whole (parseInventory throws) is a failed source too, never a smaller inventory.
			if (t - invAt > 5 * MIN) { try { takeInv(parseInventory(await d.dom0(INVENTORY_SCRIPT)), t); } catch (e) { failed.push(`dom0 inventory: ${why(e)}`); } }
			certainOff = false;
			try {
				// An incomplete sample (cut short, or no storage reading) is dropped: the rules then simply see a gap.
				const sample = parseHostSample(await d.dom0(SAMPLE_SCRIPT), t);
				if (sample.incomplete) {
					st.incompleteSamples = (st.incompleteSamples ?? 0) + 1;
					// Dropping samples must never be silent for long: without them G2-G4 see nothing.
					if (++incompleteRun === 4) await d.notify("vmh000 guard", "host samples from dom0 are incomplete (4 in a row): floods and storage fill are not being checked").catch(() => {});
				} else { incompleteRun = 0; samples.push(sample); }
				// E097: VMs left out of the sample because their name is not unique are reported once per run of samples
				// that show it (in memory). REVIEW-5: only from the SECOND such sample in a row: one doubled name may be a
				// domain and its replacement seen together during a reboot or migration.
				dupNames = sample.duplicates ?? [];
				for (const n of [...dupRun.keys()]) if (!dupNames.includes(n)) dupRun.delete(n);
				for (const n of dupNames) if (dupRun.set(n, (dupRun.get(n) ?? 0) + 1).get(n) === 2) {
					await d.notify("vmh000 guard", `two domains are called "${n}": floods, storage fill and CPU are not checked for them until one is renamed`.slice(0, 240)).catch(() => {});
				}
			} catch (e) { failed.push(`dom0 sample: ${why(e)}`); }
			while (samples.length && samples[0].at < t - 16 * MIN) samples.shift();
			// F12: agent-gw is asked for no more than the last 6 minutes: older events are thrown away below anyway, and
			// after a long gap (broker stopped, Mac asleep, guard off) the whole backlog in one fetch can exceed the
			// output cap or the time limit, fail, and then fail again on every tick because the cursor never moved.
			const gwFloor = Math.floor(t / 1000) - 6 * 60;
			try {
				const since = Math.max(st.gwSince, gwFloor);
				const gwText = await d.gwLog(since);
				// The gateway's own addresses are kept from the last good read: without them a scan of the gateway
				// (G5) would be counted as private destinations (G1) while agent-gw cannot be read.
				const addr: Record<string, string> = {};
				for (const m of gwText.matchAll(/^ADDR\|(\S+)\|(\d+\.\d+\.\d+\.\d+)$/gm)) addr[m[1]] = m[2];
				if (Object.keys(addr).length) gwAddr = addr;
				// F22: "LINK|<iface>|<mac>" lines, agent-gw's own NICs as its kernel names them (kept from the last good
				// read, like the addresses): they tie a logged IN= interface to an XAPI network through the NIC's MAC.
				const links: Record<string, string> = {};
				for (const m of gwText.matchAll(/^LINK\|(\S+)\|([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})$/gm)) links[m[1]] = m[2].toLowerCase();
				if (Object.keys(links).length) gwLinks = links;
				// E098: event times are agent-gw's clock, the 5-minute window is the Mac's. When the gateway prints its
				// own time ("NOW|<epoch seconds>", a line the broker's fetch script adds), a difference of more than a
				// minute is reported once per run of it: far behind, G1/G5 see nothing; far ahead, events count too long.
				// Alert only: the events are not re-timed.
				const gwNow = Number(gwText.match(/^NOW\|(\d+(?:\.\d+)?)$/m)?.[1] ?? NaN);
				if (Number.isFinite(gwNow)) {
					gwSkew = Math.round(gwNow - now() / 1000);
					if (Math.abs(gwSkew) > 60) { if (!skewTold) { skewTold = true; await d.notify("vmh000 guard", `agent-gw's clock is ${Math.abs(gwSkew)} s ${gwSkew < 0 ? "behind" : "ahead of"} the Mac's: probing and escape attempts (G1/G5) are judged wrongly until the clocks agree`.slice(0, 240)).catch(() => {}); } }
					else skewTold = false;
				}
				const gw = parseGwLog(gwText);
				// Count only events newer than the newest one already counted (full precision). journalctl is asked by
				// whole seconds, so the lines of the cursor's own second come back on every tick.
				const seenUpTo = st.gwLast ?? since * 1000;
				let newest = seenUpTo;
				const fresh: GwEvent[] = [];
				for (const e of gw) { if (e.at > seenUpTo) { events.push(e); fresh.push(e); if (e.at > newest) newest = e.at; } }
				// A failing consumer must never stop the guard's own work.
				if (fresh.length && d.onGwEvents) { try { d.onGwEvents(fresh); } catch { /* ignored */ } }
				if (newest > seenUpTo) { st.gwLast = newest; st.gwSince = Math.floor(newest / 1000); }
			} catch (e) {
				failed.push(`agent-gw: ${why(e)}`);
				// The cursor still moves forward to the floor, so a failure can never pin it in the past.
				if (st.gwSince < gwFloor) st.gwSince = gwFloor;
			}
			while (events.length && events[0].at < t - 6 * MIN) events.shift();
			const holds: Record<string, string> = readJson<any>(holdFile, { vms: {} }).vms ?? {};
			const busy = await d.busy().catch(() => ({ all: false, vms: [] as string[] }));
			const held = (name: string) => !!holds[name] && Date.parse(holds[name]) > t;
			/** F18: is this VM legitimately busy? It is a target the lock holder names EXACTLY, or a backup or patch
			 *  run is on and the inventory positively says it is not a sandbox (tags read, no sandbox tag). A VM the
			 *  inventory does not know (new, or the read failed) is not exempt: fail closed. */
			const exempt = (uuid: string | undefined, name: string) => {
				if (busy.vms.includes(name)) return true;
				if (!busy.all || !uuid) return false;
				const v = inv.vms[uuid];
				return !!v && v.tagsKnown === true && !v.tags.includes("sandbox");
			};
			/** F36: may a G3 alert that names no VM be held back? Only while EVERY source of the doubt is legitimately
			 *  busy: each VM with an unknown interval is exempt (or held for a test), no VM that is not exempt wrote a
			 *  real part of the growth, and growth no sampled VM wrote has a busy explanation (a backup or patch run:
			 *  dom0 snapshots and coalescing; or a lock target with no complete interval, i.e. a VM being built or
			 *  reverted, whose disk dom0 writes). And never when the SR is full within a quarter of g3_minutes. So a
			 *  sandbox that restarts while filling during a backup, or during a sandbox_create it asked for, still
			 *  raises the alert. */
			const g3Busy = (g: G3Detail) => {
				if (g.minutes < c.thresholds.g3_minutes / 4) return false;
				const ok = (uuid: string | undefined, name: string) => exempt(uuid, name) || held(name);
				if (!g.unknown.every((u) => ok(u.uuid, u.name))) return false;
				// O1 (review 2026-12-02): the SUM of what non-exempt VMs wrote, not each one on its own: several sandboxes
				// each just under the margin must not hold the alert back together.
				if (g.writers.reduce((n, w) => n + (ok(w.uuid, w.name) ? 0 : w.bytes), 0) >= G3_UNATTRIBUTED * g.growth) return false;
				if (g.unattributed > G3_UNATTRIBUTED * g.growth && !(busy.all || busy.vms.some((n) => !g.writers.some((w) => w.name === n)))) return false;
				return true;
			};
			// F22: what attribution needs; none at all (nothing certain) for the rest of a tick whose re-read failed.
			const ctx = (): AttrCtx | undefined => certainOff ? undefined
				: { links: gwLinks, lockedSince, marginMs: 60_000 + Math.abs(gwSkew ?? 0) * 1000, ceiling: d.gwLogLimit };
			let g3Held: string | undefined; // F36: the nameless G3 alert held back in this tick, if any (shown in the status)
			// A function, so the hits can be built again after a release has removed a VM's old events (REVIEW-2).
			/** Roadmap 2.7 (R4): is this uuid a restore-test copy by the inventory's tags (read from xe, never by name)? */
			const restoreCopy = (uuid: string | undefined) => !!uuid && restoreCopyRecord(inv.vms[uuid]);
			const ruleHits = () => [...gwRules(events, inv, t, c.thresholds, gwAddr, ctx()), ...hostRules(samples, c.thresholds, busy.vms)].filter((h) => {
				if (held(h.vm)) return false;                                                                 // test hold
				// A restore-test copy has no network (no G1/G2/G5 from it can be real) and its CPU is the restore job's own
				// boot check (R5): only G3 is kept for it, and decide() gives it the others scope (Ruling D: an unowned copy that
				// fills the storage is paused like any other VM; restore_cleanup copes with it paused). Its growth while the lock names it
				// is attributed to that operation by the busy rules below, as for a VM being built.
				if (h.rule !== "G3" && restoreCopy(h.uuid)) return false;
				if (h.rule !== "G1" && h.rule !== "G5" && h.uuid && exempt(h.uuid, h.vm)) return false;       // legitimately busy
				if (h.g3 && g3Busy(h.g3)) { g3Held = h.evidence; return false; }
				return true;
			});
			let hits = ruleHits();
			// REVIEW-2: the gateway log's position when a pause has just taken effect (read after contain() returned):
			// the newest event counted, or the clock now if later (agent-gw's and the Mac's clocks agree within the
			// minute E098 reports on).
			const pauseCut = () => Math.max(st.gwLast ?? 0, now());
			const iso = new Date(t).toISOString();
			const keyOf = (x: { rule: string; uuid?: string; vm: string }) => `${x.rule}:${x.uuid ?? x.vm}`;
			// A finding still open for this hit: same rule and VM, seen in the last 10 minutes, and not closed by a release.
			const openFor = (h: Hit) => st.findings.find((x) => keyOf(x) === keyOf(h) && !x.released_at && Date.parse(x.last) > t - 10 * MIN);
			// F10: a hit on a finding whose VM the guard contained used to be ignored for as long as the behaviour went
			// on, even after the owner released the VM. Now such VMs are checked with ONE fresh dom0 read (only when such
			// a hit exists). Released (positively: read complete, tag gone, running): every finding of the VM is closed,
			// and its evidence from before the release is forgotten, so the release itself cannot cause a second pause
			// from old events; behaviour after the release opens a new finding. A failed or unclear read: still contained.
			const toCheck = [...new Set(hits.map((h) => openFor(h)).filter((f) => f?.contained_at && f.uuid && UUID_RE.test(f.uuid)).map((f) => f!.uuid!))];
			let released = new Set<string>();
			// Kept until no host sample from before the pause can be left (the buffer holds 16 minutes).
			for (const [u, at] of releasedAt) if (t - at > 17 * MIN) releasedAt.delete(u);
			if (toCheck.length) { try { released = parseReleased(await d.dom0(containedScript(toCheck)), toCheck); } catch {} }
			for (const u of released) {
				let vmName = u, pausedAt = 0, evCut = 0;
				for (const f of st.findings) if (f.uuid === u && f.contained_at && !f.released_at) {
					f.released_at = iso; vmName = f.vm; pausedAt = Math.max(pausedAt, Date.parse(f.contained_at));
					evCut = Math.max(evCut, f.gw_cut ?? Date.parse(f.contained_at));
				}
				// REVIEW-2: only this VM's events from before its PAUSE go (a paused VM sends nothing). Cutting at the
				// moment the release was SEEN also threw away the behaviour after the release that revealed it, which can
				// be minutes of it. Findings saved before this field existed fall back to contained_at (the Mac's clock).
				const macs = new Set(Object.entries(inv.macs).filter(([, v]) => v === u).map(([m]) => m));
				// One pass (REVIEW-6): splicing inside a loop over tens of thousands of events was quadratic.
				events = events.filter((e) => !(e.mac && macs.has(e.mac) && e.at <= evCut));
				// The host samples are NOT edited: they are shared by every VM, and without this VM's rows its earlier
				// writes would still be in the SR's growth while counting as nobody's, so G3 would blame whoever wrote a
				// little. Instead its own G2/G3 hits are ignored until those rules' windows lie wholly after the PAUSE
				// (REVIEW-1): a paused VM adds no evidence, and keying on the pause rather than on when the release was
				// seen keeps stale samples (dom0 samples failing since) from pausing it again.
				releasedAt.set(u, pausedAt || t);
				await d.logmd(`Guard** ${vmName}: released (no contained tag, running); its guard findings are closed and its earlier evidence no longer counts.`);
			}
			// Built again on what is left: a hit made before the cut could mix pre-pause and post-release evidence.
			if (released.size) hits = ruleHits();
			// F22: before a MAC-attributed pause (a G1/G5 hit with a VM, in a scope that acts, not already contained),
			// read the inventory again: a NIC unlocked, or a VM gone, since the last read must not leave a pause standing
			// on stale facts. If that read fails, nothing is certain for the rest of this tick (alerts only).
			if (hits.some((h) => (h.rule === "G1" || h.rule === "G5") && h.uuid && decide(c, h.uuid, h.rule).mode === "act" && !openFor(h)?.contained_at)) {
				try { takeInv(parseInventory(await d.dom0(INVENTORY_SCRIPT)), now()); } catch { certainOff = true; }
				hits = ruleHits();
			}
			if (g3Held) { g3Suppressed++; g3SuppressedLast = { at: iso, evidence: g3Held.slice(0, 400) }; }
			for (const h of hits) {
				const rel = h.uuid ? releasedAt.get(h.uuid) : undefined;
				// Judged by the newest SAMPLE's time, not the clock: while samples fail, the old ones stay in the buffer
				// and the rules keep re-reading them (REVIEW-1).
				const lastAt = samples.at(-1)?.at ?? 0;
				if (rel !== undefined && ((h.rule === "G2" && lastAt - (2 * MIN + 5000) <= rel) || (h.rule === "G3" && lastAt - (5 * MIN + 5000) <= rel))) continue; // window still holds pre-pause samples
				let f = openFor(h);
				if (f) {
					f.last = iso; f.evidence = h.evidence;
					// F10: decided again on every hit, not only when the finding was made: the owner may have set the scope
					// to act by hand, or the inventory now knows the VM. Only ever raised (alert -> observe -> act).
					if (f.mode !== "act" || !f.contained_at) await knowVm(h.uuid, t);
					const dec = decide(c, h.uuid, h.rule);
					const rank = { alert: 0, observe: 1, act: 2 } as const;
					const was = f.mode;
					if (rank[dec.mode] > rank[f.mode]) {
						f.mode = dec.mode;
						if (dec.mode === "observe") {
							// Counted once, as a finding made in observe mode would have been.
							const scope = h.uuid && inv.vms[h.uuid]?.tags.includes("sandbox") ? "sandboxes" : "others";
							st.wouldAct[scope] = (st.wouldAct[scope] ?? 0) + 1;
							f.action = "would pause (observe mode)";
							await d.logmd(`Guard finding (observe)** ${h.vm} (${h.rule}, \`${f.id}\`, was ${was}): ${h.evidence}. In act mode it would have been paused.`);
							await d.notify("vmh000 guard (observe)", `${h.vm}: ${h.rule} would pause: ${h.evidence}`.slice(0, 240));
						} else f.attempts = 0; // act: the retry below makes attempt 1 now
					}
					// A containment that failed is retried every cycle while the finding lasts, up to 5 attempts, and
					// only while the scope still says act (the owner may have set it back to observe).
					if (f.mode === "act" && !f.contained_at && (f.attempts ?? 1) < 5 && dec.mode === "act") {
						f.attempts = (f.attempts ?? 1) + 1;
						const r = await d.contain(h.vm, `guard ${h.rule}: ${h.evidence}`);
						f.action = r.ok ? `paused (attempt ${f.attempts})` : `pause FAILED (attempt ${f.attempts}): ${r.line.slice(0, 160)}`;
						const raised = was !== "act" ? `, was ${was}: the scope acts now` : "";
						if (r.ok) {
							f.contained_at = iso; f.gw_cut = pauseCut();
							await d.logmd(`GUARD CONTAINED** ${h.vm} (${h.rule}, finding \`${f.id}\`, attempt ${f.attempts}${raised}): ${h.evidence}.`);
							await notifyContain("vmh000 GUARD: VM paused", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240));
						} else if (raised) {
							await d.logmd(`GUARD CONTAINMENT FAILED** ${h.vm} (${h.rule}, finding \`${f.id}\`${raised}): ${h.evidence}. ${f.action}`);
							await notifyContain("vmh000 GUARD: pause FAILED, retrying", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240), false);
						} else if (f.attempts === 5) {
							await d.logmd(`GUARD COULD NOT CONTAIN** ${h.vm} (${h.rule}, \`${f.id}\`) after 5 attempts: ${f.action}. The owner must stop it by hand.`);
							await notifyContain("vmh000 GUARD FAILED", `could not pause ${h.vm} (${h.rule}); stop it by hand`, false);
						}
					}
					continue;
				}
				await knowVm(h.uuid, t);
				const dec = decide(c, h.uuid, h.rule);
				f = { id: `g-${t.toString(36)}-${st.findings.length}`, rule: h.rule, vm: h.vm, uuid: h.uuid, first: iso, last: iso, evidence: h.evidence, mode: dec.mode };
				st.findings.push(f);
				const scope = h.uuid && inv.vms[h.uuid]?.tags.includes("sandbox") ? "sandboxes" : "others";
				if (dec.mode === "act") {
					const r = await d.contain(h.vm, `guard ${h.rule}: ${h.evidence}`);
					f.attempts = 1;
					f.action = r.ok ? "paused" : `pause FAILED (attempt 1, retried every 30 s): ${r.line.slice(0, 160)}`; if (r.ok) { f.contained_at = iso; f.gw_cut = pauseCut(); }
					await d.logmd(r.ok ? `GUARD CONTAINED** ${h.vm} (${h.rule}, finding \`${f.id}\`): ${h.evidence}. Paused. Only the owner releases it (Touch ID, or scripts/vm-contain.sh release).`
						: `GUARD CONTAINMENT FAILED** ${h.vm} (${h.rule}, finding \`${f.id}\`): ${h.evidence}. ${f.action}`);
					await notifyContain(r.ok ? "vmh000 GUARD: VM paused" : "vmh000 GUARD: pause FAILED, retrying", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240), r.ok);
				} else if (dec.mode === "observe") {
					st.wouldAct[scope] = (st.wouldAct[scope] ?? 0) + 1;
					f.action = "would pause (observe mode)";
					await d.logmd(`Guard finding (observe)** ${h.vm} (${h.rule}, \`${f.id}\`): ${h.evidence}. In act mode it would have been paused.`);
					await d.notify("vmh000 guard (observe)", `${h.vm}: ${h.rule} would pause: ${h.evidence}`.slice(0, 240));
				} else {
					f.action = `alert only (${dec.why})`;
					await d.logmd(`Guard alert** ${h.vm} (${h.rule}, \`${f.id}\`): ${h.evidence}. ${dec.why}.`);
					await d.notify("vmh000 guard alert", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240));
				}
			}
			st.findings = st.findings.slice(-200);
			lastTick = new Date(t).toISOString(); sourceErrors = failed;
			if (failed.length) {
				// The rules ran on what could be read, but this is not a successful tick: it does not count as an
				// observed tick for the switch to act (maybeSwitch is skipped), and last_run keeps meaning "the last
				// tick where every source answered".
				st.errors++; st.lastError = failed.join("; ").slice(0, 300);
				if (st.errors === 4) await d.notify("vmh000 guard", `the guard cannot read part of the host: ${st.lastError}`.slice(0, 240)).catch(() => {});
			} else {
				// E027: with guard.json unreadable the settings in force are not the owner's file: no tick is counted
				// for the switch and nothing switches to act (maybeSwitch would also write the file back).
				if (!cfgError) await maybeSwitch(c);
				st.lastRun = new Date(t).toISOString(); st.errors = 0; st.lastError = undefined;
			}
		} catch (e: any) {
			st.errors++; st.lastError = String(e?.message ?? e).slice(0, 300);
			if (st.errors === 4) await d.notify("vmh000 guard", `the guard cannot sample the host: ${st.lastError}`.slice(0, 240)).catch(() => {});
		} finally {
			// E103: clear the flag FIRST. If save() threw before it (disk full, permissions, state directory gone),
			// every later tick would return at `if (running)` and the guard would stop for good without a word.
			running = false;
			try { save(); saveError = undefined; }
			catch (e: any) {
				// The tick itself ran; only its record could not be written. Kept in memory and shown in the status;
				// the owner is told once per run of failures, not every 30 s.
				const first = saveError === undefined;
				saveError = String(e?.message ?? e).slice(0, 300);
				console.error(`guard: cannot save its state: ${saveError}`);
				if (first) await d.notify("vmh000 guard", `the guard cannot save its state file: ${saveError}`.slice(0, 240)).catch(() => {});
			}
		}
	}

	/** An active finding (seen in the last 10 min) for this VM, in a scope where the guard acts: the evidence that
	 *  lets the agent contain a non-sandbox VM by policy (plans.ts vm_contain). */
	function activeFinding(uuid: string): Finding | undefined {
		const t = now();
		// F10: a finding closed by the VM's release is no evidence any more. REVIEW-3: nor is one whose pause worked: while
		// the VM is contained, vm_contain refuses it anyway (plans.ts), and once the owner has released it (seen here or
		// not yet) that old finding must not let the agent pause it again without Touch ID. What remains is the case the
		// policy path exists for: the guard acts on this VM but its own pause failed.
		return st.findings.find((f) => f.uuid === uuid && Date.parse(f.last) > t - 10 * MIN && f.mode === "act" && !f.released_at && !f.contained_at);
	}
	function status() {
		const c = config(false);
		return { config: c, last_run: st.lastRun, errors: st.errors, last_error: st.lastError, save_error: saveError, gw_clock_skew_s: gwSkew, duplicate_names: dupNames, config_error: cfgError, state_lost: st.stateLost, last_tick: lastTick, source_errors: sourceErrors, would_act: st.wouldAct, observed: st.observed, min_observe_ticks: minObserve, incomplete_samples: st.incompleteSamples ?? 0,
			g3_suppressed: g3Suppressed, g3_suppressed_last: g3SuppressedLast, gw_links: Object.keys(gwLinks).length, inventory_reads: invHist.length,
			samples: samples.length, events_5min: events.filter((e) => e.at > now() - 5 * MIN).length,
			findings: st.findings.slice(-50).reverse() };
	}
	return { tick, activeFinding, status, start: (ms = 30_000) => {
		// A rejection that escapes tick() goes to the broker log (it used to be discarded without a trace).
		const go = () => { tick().catch((e) => console.error(`guard: tick failed: ${e?.message ?? e}`)); };
		go(); return setInterval(go, ms).unref();
	} };
}
