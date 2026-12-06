// sbxmon.ts: sandbox monitoring (phase 11, PHASE11.md), all from OUTSIDE the sandbox:
//   - figures: XO's stats for the VM (XAPI's RRDs on dom0): CPU %, memory, network and disk throughput over the last
//     minute. Only "memory free" comes from the guest's own agent (so a guest could misstate its memory use; nothing is
//     decided on it);
//   - egress: agent-gw's log lines (the guard already reads them every 30 s), counted per source address; a sandbox's
//     address is its XCP-ng VIF lock, so a count can be pinned to one sandbox;
//   - lifetime and template age: the VM's tags written at build time (new-vm.sh: created:, profile:, tpl-built:,
//     expires:);
//   - findings for the sandboxes duty: an old template, an expired sandbox, an idle one.
// The broker never logs in to a sandbox to measure it (the admin key never opens one; anything inside can be forged).
import type { GwEvent } from "./guard.ts";

export type Metrics = { cpu_pct: number | null; memory_used_mib: number | null; memory_total_mib: number | null; net_rx_bps: number | null; net_tx_bps: number | null;
	disk_read_bps: number | null; disk_write_bps: number | null; window_s: number | null };
const NONE: Metrics = { cpu_pct: null, memory_used_mib: null, memory_total_mib: null, net_rx_bps: null, net_tx_bps: null, disk_read_bps: null, disk_write_bps: null, window_s: null };

const r1 = (x: number) => Math.round(x * 10) / 10;
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Figures over the last `points` samples (XO's "seconds" granularity: one per 5 s, so 12 = the last minute). */
export function metricsFromStats(s: any, points = 12): Metrics {
	const st = s?.stats;
	if (!st || typeof st !== "object") return { ...NONE };
	const tail = (a: unknown) => (Array.isArray(a) ? a.slice(-points).filter(finite) : []);
	const last = (a: unknown) => { const t = tail(a); return t.length ? t[t.length - 1] : null; };
	/** Sum over devices (keys) of each device's mean; null when no device has any figure. */
	const sumDev = (o: unknown) => {
		if (!o || typeof o !== "object") return null;
		const ms = Object.values(o as Record<string, unknown>).map((a) => mean(tail(a))).filter(finite);
		return ms.length ? r1(ms.reduce((a, b) => a + b, 0)) : null;
	};
	let cpu = mean(tail(st.cpuUsage));
	if (cpu === null && st.cpus && typeof st.cpus === "object") cpu = mean(Object.values(st.cpus as Record<string, unknown>).map((a) => mean(tail(a))).filter(finite));
	const mem = last(st.memory), free = last(st.memoryFree);
	const anyData = cpu !== null || mem !== null || sumDev(st.vifs?.rx) !== null;
	return {
		cpu_pct: cpu === null ? null : r1(cpu),
		memory_used_mib: mem !== null && free !== null ? Math.round((mem - free) / 1048576) : null,
		memory_total_mib: mem !== null && free !== null ? Math.round(mem / 1048576) : null,
		net_rx_bps: sumDev(st.vifs?.rx), net_tx_bps: sumDev(st.vifs?.tx),
		disk_read_bps: sumDev(st.xvds?.r), disk_write_bps: sumDev(st.xvds?.w),
		window_s: anyData && finite(s.interval) ? points * s.interval : null,
	};
}

export type Egress = { allow: number; drop: number; lan_drop: number };
const HOUR = 60 * 60_000;

/** Counts agent-gw's logged connections per source address over the last hour. Events arrive from the guard's tick
 *  (each event once); anything older than an hour is forgotten. Bounded: at most 20 000 events kept per address (the
 *  gateway's own log meter allows 20 per second per sender, so a flood is counted up to that and then capped). */
export class EgressCounter {
	private byIp = new Map<string, { at: number; k: keyof Egress }[]>();
	add(events: GwEvent[], now: number): void {
		for (const e of events) {
			if (!e.src || e.at < now - HOUR) continue;
			const k: keyof Egress | null = e.kind === "allow" ? "allow" : e.kind === "lan-drop" ? "lan_drop" : e.kind === "drop" || e.kind === "in-drop" ? "drop" : null;
			if (!k) continue;
			let a = this.byIp.get(e.src);
			if (!a) { a = []; this.byIp.set(e.src, a); }
			if (a.length < 20_000) a.push({ at: e.at, k });
		}
		this.prune(now);
	}
	private prune(now: number): void {
		for (const [ip, a] of this.byIp) {
			const kept = a.filter((x) => x.at >= now - HOUR);
			if (kept.length) this.byIp.set(ip, kept); else this.byIp.delete(ip);
		}
	}
	counts(ip: string | null | undefined, now: number): Egress {
		const out: Egress = { allow: 0, drop: 0, lan_drop: 0 };
		for (const x of (ip && this.byIp.get(ip)) || []) if (x.at >= now - HOUR) out[x.k]++;
		return out;
	}
}

export type Lifecycle = { profile: string | null; created: string | null; expires: string | null; expired: boolean; tpl_built: string | null; template_age_days: number | null };
const STAMP_RE = /^20\d\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\dZ$/;

/** Lifetime and template age from the VM's tags (malformed values ignored). */
export function lifecycleFromTags(tags: string[], now: number): Lifecycle {
	const val = (p: string, re: RegExp) => { const t = tags.find((x) => x.startsWith(p)); const v = t?.slice(p.length); return v && re.test(v) ? v : null; };
	const profile = val("profile:", /^[a-z][a-z0-9-]{1,30}$/), created = val("created:", STAMP_RE), expires = val("expires:", STAMP_RE), tpl = val("tpl-built:", STAMP_RE);
	return { profile, created, expires, expired: expires !== null && Date.parse(expires) <= now, tpl_built: tpl,
		template_age_days: tpl === null ? null : Math.floor((now - Date.parse(tpl)) / 86_400_000) };
}

export const TEMPLATE_STALE_DAYS = 14;
/** Per-distro exceptions to TEMPLATE_STALE_DAYS (owner's decision 2026-12-06): Arch templates are rebuilt every two months.
 *  Arch is a rolling release, so a clone from an older template does a bigger first-boot upgrade; the owner chose fewer
 *  rebuilds over that. Distros not listed use the default. */
export const TEMPLATE_STALE_DAYS_BY_DISTRO: Readonly<Record<string, number>> = { arch: 60 };
/** The age in days after which the newest template of <distro> is reported stale. */
export const staleDays = (distro: string): number => TEMPLATE_STALE_DAYS_BY_DISTRO[distro] ?? TEMPLATE_STALE_DAYS;
export const IDLE_HOURS = 24;
export type SbxFinding = { kind: "template-stale" | "expired" | "idle"; subject: string; level: "info" | "warn"; text: string };
export type TemplateInfo = { uuid: string; profile: string; distro: string; built: string };

/** What the sandboxes duty reports. Idle: running for more than a day, CPU under 1 % and network under 1 KiB/s over the
 *  last minute, and no certificate issued for a day. Expired: past its expires: tag (a warning while it runs). Stale: the
 *  NEWEST template of a profile and distro is older than staleDays(distro): two weeks, two months for Arch (clones still upgrade at first boot, but each one
 *  then downloads more: rebuild the template). */
export function sandboxFindings(list: ({ name: string; owner: string | null; power_state: string; metrics: Partial<Metrics>; last_access: string | null } & Lifecycle)[],
	templates: TemplateInfo[], now: number): SbxFinding[] {
	const out: SbxFinding[] = [];
	const newest = new Map<string, TemplateInfo>();
	for (const t of templates) { const k = `${t.profile}/${t.distro}`; const cur = newest.get(k); if (!cur || cur.built < t.built) newest.set(k, t); }
	for (const [k, t] of newest) {
		const age = Math.floor((now - Date.parse(t.built)) / 86_400_000);
		if (age > staleDays(t.distro)) out.push({ kind: "template-stale", subject: k, level: "info", text: `template ${k} is ${age} days old: rebuild it (sbx-template.sh build ${t.profile} ${t.distro})` });
	}
	for (const s of list) {
		const running = s.power_state === "Running";
		if (s.expired) out.push({ kind: "expired", subject: s.name, level: running ? "warn" : "info", text: `${s.name} (owner ${s.owner ?? "?"}) expired ${s.expires}${running ? " and is still running" : " (halted)"}: reset or destroy it` });
		const m = s.metrics ?? {};
		const oldEnough = s.created !== null && now - Date.parse(s.created) > IDLE_HOURS * HOUR;
		const quiet = finite(m.cpu_pct) && m.cpu_pct < 1 && (m.net_rx_bps ?? 0) + (m.net_tx_bps ?? 0) < 1024;
		const noAccess = s.last_access === null || now - Date.parse(s.last_access) > IDLE_HOURS * HOUR;
		if (running && oldEnough && quiet && noAccess) out.push({ kind: "idle", subject: s.name, level: "info", text: `${s.name} (owner ${s.owner ?? "?"}) has been idle: CPU ${m.cpu_pct} %, no harness access for a day; shut it down or destroy it to free the quota` });
	}
	return out;
}
