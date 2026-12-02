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
//
// Modes (guard.json in the state directory, edited only on the Mac by scripts/guard-ctl.sh; there is no HTTP
// route to change it, so neither the agent nor the model can): per scope, "observe" (report what it WOULD do) or
// "act" (pause the VM through scripts/vm-contain.sh at once). Scopes: "sandboxes" (VMs tagged sandbox) and
// "others" (every other VM, G2/G3 only, owner's decision 2026-11-30). The xo VM is never contained by the guard;
// agent-gw is never contained for a flood (G2): what it sends is mostly what the sandboxes make it forward or answer.
// From the act_from date of a scope, the guard switches that scope to act by itself ONLY if the observe period
// produced no would-act findings for it AND the guard really observed that scope for 24 h of successful ticks
// (state "observed"; a lost state file starts again); otherwise it stays in observe and says so (once a day).
// Suppressed while a VM is legitimately busy (G2-G4): a job holds the operation lock naming it, the monthly patch
// run (patch.lock), or an XO backup running. A test hold (guard-hold.json) exempts named VMs until a time.
// Containment, release and every finding are logged in LOG.md and notified (macOS).
import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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
/** Slow-changing inventory (refreshed every few minutes): tags and NIC MACs. */
export type Inventory = { vms: Record<string, { name: string; tags: string[] }>; macs: Record<string, string> /* mac -> vm uuid */ };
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
/** Inventory: tags and NIC MACs from XAPI (every few minutes). */
export const INVENTORY_SCRIPT = `
for u in $(xe vm-list is-control-domain=false is-a-snapshot=false --minimal | tr , ' '); do
  echo "VM|$u|$(xe vm-param-get uuid=$u param-name=tags | tr -d ' ')|$(xe vm-param-get uuid=$u param-name=name-label)"
  # VMs only: a snapshot's NIC records carry the same MAC as its VM's.
  for m in $(xe vif-list vm-uuid=$u params=MAC --minimal | tr , ' '); do echo "VIF|$u|$m"; done
done
`;
export function parseInventory(text: string): Inventory {
	const inv: Inventory = { vms: {}, macs: {} };
	for (const l of text.split("\n")) {
		const f = l.split("|");
		if (f[0] === "VM" && f.length >= 4) inv.vms[f[1]] = { tags: f[2] ? f[2].split(",") : [], name: f.slice(3).join("|") };
		else if (f[0] === "VIF" && f.length >= 3) inv.macs[f[2].toLowerCase()] = f[1];
	}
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
export type Hit = { rule: Finding["rule"]; uuid?: string; vm: string; evidence: string };
const MIN = 60_000;

/** G1/G5 over the events of the last 5 minutes. gwAddr: the gateway's own address per interface. Each sender (MAC) is
 *  judged on its own; hits from senders XAPI does not know are returned as at most one hit per rule and interface,
 *  labelled "unknown sender on <iface>" with no uuid (F13). */
export function gwRules(events: GwEvent[], inv: Inventory, now: number, th: GuardConfig["thresholds"], gwAddr: Record<string, string>): Hit[] {
	const win = events.filter((e) => e.at > now - 5 * MIN);
	const per = new Map<string, { private: Set<string>; martian: number; gwPorts: Set<string>; iface: string }>();
	for (const e of win) {
		if (e.kind === "allow" || e.kind === "drop") continue; // internet traffic: allowed, or simply not on the list
		const key = e.mac ? `mac:${e.mac}` : `iface:${e.iface}`;
		const s = per.get(key) ?? { private: new Set<string>(), martian: 0, gwPorts: new Set<string>(), iface: e.iface };
		if (e.kind === "martian") s.martian++;
		else if (e.dst && !ignorable(e.dst)) {
			const target = `${e.dst}:${e.proto ?? "?"}${e.dport !== undefined ? `/${e.dport}` : ""}`;
			if (e.kind === "in-drop" && e.dst === gwAddr[e.iface]) s.gwPorts.add(target); // the gateway's own address: G5
			else if (isPrivate(e.dst)) s.private.add(target);                                  // LAN, other owners, other gateways: G1
		}
		per.set(key, s);
	}
	const hits: Hit[] = [];
	// F13: senders XAPI cannot name (a MAC no VM owns, or no MAC at all) are judged one by one as before, but their
	// hits are then MERGED into one hit per rule and interface. A finding is keyed by rule and VM label, so a label
	// that carried the MAC let a guest that sends frames with made-up source MACs open one finding per MAC without
	// limit (each one a LOG.md entry and a macOS notification, awaited inside the tick): the tick stretched past G2's
	// window and real findings were pushed out of the record. The interface is set by agent-gw's kernel, never by the
	// guest, so these labels are bounded by the gateway's NICs. Such hits never carry a uuid: alert only, as before.
	// unknown: "<rule>|<iface>" -> the first hit's evidence and every unknown sender over the threshold there.
	const unknown = new Map<string, { rule: Hit["rule"]; iface: string; evidence: string; senders: string[] }>();
	for (const [key, s] of per) {
		const mac = key.startsWith("mac:") ? key.slice(4) : undefined;
		const uuid = mac ? inv.macs[mac] : undefined;
		const add = (rule: Hit["rule"], evidence: string) => {
			if (uuid) { hits.push({ rule, uuid, vm: inv.vms[uuid]?.name ?? uuid, evidence }); return; }
			const k = `${rule}|${s.iface}`, u = unknown.get(k), sender = mac ?? "no MAC";
			if (u) u.senders.push(sender); else unknown.set(k, { rule, iface: s.iface, evidence, senders: [sender] });
		};
		if (s.private.size >= th.g1_distinct || s.martian >= th.g1_martian)
			add("G1", `${s.private.size} private destinations in 5 min (${[...s.private].slice(0, 6).join(", ")})${s.martian ? `, ${s.martian} spoofed-source packets` : ""}`);
		if (s.gwPorts.size >= th.g5_ports)
			add("G5", `${s.gwPorts.size} gateway ports tried in 5 min (${[...s.gwPorts].slice(0, 6).join(", ")})`);
	}
	// The label names the interface only (stable from tick to tick, so the open finding is updated rather than a new
	// one made); the senders go into the evidence, a few of them by MAC.
	for (const u of unknown.values()) {
		const n = u.senders.length, some = u.senders.slice(0, 4).join(", ") + (n > 4 ? ` and ${n - 4} more` : "");
		hits.push({ rule: u.rule, uuid: undefined, vm: `unknown sender on ${u.iface}`,
			evidence: n === 1 ? `${u.evidence}, from ${some}` : `${n} senders unknown to XAPI over the threshold (${some}); the first: ${u.evidence}` });
	}
	return hits;
}

/** G2-G4 over the host samples (oldest first). */
export function hostRules(samples: HostSample[], th: GuardConfig["thresholds"]): Hit[] {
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
				const writes = last.vms.map((v) => ({ v, w: rate(a, last, v.uuid, "wsect") ?? 0 })).sort((x, y) => y.w - x.w);
				const total = writes.reduce((n, x) => n + x.w, 0);
				const top = writes[0];
				if (top && total > 0 && top.w / total >= th.g3_share)
					hits.push({ rule: "G3", uuid: top.v.uuid, vm: top.v.name, evidence: `local SR full in ${minutes.toFixed(0)} min at +${(grow / 2 ** 20).toFixed(0)} MiB/s; this VM wrote ${(100 * top.w / total).toFixed(0)} % of it` });
			}
		}
	}
	return hits;
}

// ---------------------------------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------------------------------
export type GuardDeps = {
	stateDir: string;
	dom0: (script: string) => Promise<string>;           // bash on dom0, stdout
	gwLog: (sinceSec: number) => Promise<string>;        // agent-gw: "ADDR|<iface>|<ip>" lines, then journalctl -k -o short-unix since
	contain: (vm: string, reason: string) => Promise<{ ok: boolean; line: string }>; // scripts/vm-contain.sh pause
	busy: () => Promise<{ all: boolean; vms: string[] }>; // legitimately busy: patch run / backup (all), or lock op names
	logmd: (t: string) => Promise<void>;
	notify: (title: string, text: string) => Promise<void>;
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
		try { inv = parseInventory(await d.dom0(INVENTORY_SCRIPT)); invAt = t; } catch {}
	}

	/** Scope and whether the guard may act on this VM for this rule. */
	function decide(c: GuardConfig, uuid: string | undefined, rule: Finding["rule"]): { mode: Mode | "alert"; why?: string } {
		if (rule === "G4") return { mode: "alert", why: "G4 never contains" };
		if (!uuid) return { mode: "alert", why: "sender unknown to XAPI" };
		const v = inv.vms[uuid];
		if (!v) return { mode: "alert", why: "VM not in the inventory" };
		if (v.name === "xo") return { mode: "alert", why: "xo is never contained by the guard" };
		if (v.tags.includes("sandbox")) return { mode: c.sandboxes };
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
			if (t - invAt > 5 * MIN) { try { inv = parseInventory(await d.dom0(INVENTORY_SCRIPT)); invAt = t; } catch (e) { failed.push(`dom0 inventory: ${why(e)}`); } }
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
				for (const e of gw) { if (e.at > seenUpTo) { events.push(e); if (e.at > newest) newest = e.at; } }
				if (newest > seenUpTo) { st.gwLast = newest; st.gwSince = Math.floor(newest / 1000); }
			} catch (e) {
				failed.push(`agent-gw: ${why(e)}`);
				// The cursor still moves forward to the floor, so a failure can never pin it in the past.
				if (st.gwSince < gwFloor) st.gwSince = gwFloor;
			}
			while (events.length && events[0].at < t - 6 * MIN) events.shift();
			const holds: Record<string, string> = readJson<any>(holdFile, { vms: {} }).vms ?? {};
			const busy = await d.busy().catch(() => ({ all: false, vms: [] as string[] }));
			// A function, so the hits can be built again after a release has removed a VM's old events (REVIEW-2).
			const ruleHits = () => [...gwRules(events, inv, t, c.thresholds, gwAddr), ...hostRules(samples, c.thresholds)].filter((h) => {
				if (holds[h.vm] && Date.parse(holds[h.vm]) > t) return false;                       // test hold
				if (h.rule !== "G1" && h.rule !== "G5" && (busy.all || busy.vms.includes(h.vm))) return false; // legitimately busy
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
							await d.notify("vmh000 GUARD: VM paused", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240));
						} else if (raised) {
							await d.logmd(`GUARD CONTAINMENT FAILED** ${h.vm} (${h.rule}, finding \`${f.id}\`${raised}): ${h.evidence}. ${f.action}`);
							await d.notify("vmh000 GUARD: pause FAILED, retrying", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240));
						} else if (f.attempts === 5) {
							await d.logmd(`GUARD COULD NOT CONTAIN** ${h.vm} (${h.rule}, \`${f.id}\`) after 5 attempts: ${f.action}. The owner must stop it by hand.`);
							await d.notify("vmh000 GUARD FAILED", `could not pause ${h.vm} (${h.rule}); stop it by hand`);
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
					await d.notify(r.ok ? "vmh000 GUARD: VM paused" : "vmh000 GUARD: pause FAILED, retrying", `${h.vm}: ${h.rule} ${h.evidence}`.slice(0, 240));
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
			samples: samples.length, events_5min: events.filter((e) => e.at > now() - 5 * MIN).length,
			findings: st.findings.slice(-50).reverse() };
	}
	return { tick, activeFinding, status, start: (ms = 30_000) => {
		// A rejection that escapes tick() goes to the broker log (it used to be discarded without a trace).
		const go = () => { tick().catch((e) => console.error(`guard: tick failed: ${e?.message ?? e}`)); };
		go(); return setInterval(go, ms).unref();
	} };
}
