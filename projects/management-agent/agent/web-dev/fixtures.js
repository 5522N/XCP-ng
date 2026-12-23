// fixtures.js: DEV ONLY (agent/web-dev is never served). Placeholder data for the console mock-up, shaped exactly like
// the agent's /api routes and the phase 9 contract (P9-CONTRACT.md: /v1/vms fields kernel, up_since, guest_agent;
// /v1/inventory with summary and InventoryVm entries; /v1/vms/<n>/activity merged with Watch-feed items).
//
// Every name and address is a placeholder: RFC 5737 documentation addresses (192.0.2.x, 198.51.100.x, 203.0.113.x),
// MACs nowhere, invented VM names (web-01, db-01, build-arch-01, win-app-01, gw-01, sbx-alpha-01 …). No site value may
// appear here: the pre-commit hook checks this file like any other.
//
// The fleet (29 VMs on 5 networks) is built to show every state the console must handle: several multi-homed VMs,
// halted VMs, 3 sandboxes (one contained), 2 Windows guests, security updates, reboot pending, kernel behind, watched
// units down, failed units, one unreachable VM (with its last good collection), one stale collection, monthly results of
// every kind, skipped entries, and VMs with and without watched units.

const NOW = Date.now();
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3600_000).toISOString();
const isoS = (hoursAgo) => iso(hoursAgo).slice(0, 19) + "Z";
/** A tiny deterministic generator per VM name, so the mock-up looks the same on every load. */
function rng(seed) { let s = [...seed].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7); return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

// ---- networks -----------------------------------------------------------------------------------------------------
const NETS = {
	lan: { name: "lan", uuid: "0000000a-0000-4000-8000-00000000000a", bridge: "xenbr0", mtu: 1500, pifs: [{ device: "eth0", ip: "192.0.2.10", mode: "Static", management: true, attached: true }], private: false },
	storage: { name: "storage", uuid: "0000000b-0000-4000-8000-00000000000b", bridge: "xenbr1", mtu: 9000, pifs: [{ device: "eth1", ip: null, mode: "None", management: false, attached: true }], private: false },
	dmz: { name: "dmz", uuid: "0000000c-0000-4000-8000-00000000000c", bridge: "xapi1", mtu: 1500, pifs: [], private: true },
	backend: { name: "backend", uuid: "0000000d-0000-4000-8000-00000000000d", bridge: "xapi2", mtu: 1500, pifs: [], private: true },
	"agents-alpha": { name: "agents-alpha", uuid: "0000000e-0000-4000-8000-00000000000e", bridge: "xapi3", mtu: 1500, pifs: [], private: true },
	internal: { name: "Host internal management network", uuid: "0000000f-0000-4000-8000-00000000000f", bridge: "xenapi", mtu: 1500, pifs: [], private: false },
};

// ---- the fleet ----------------------------------------------------------------------------------------------------
// [name, family, networks (first = primary NIC), power, vCPUs, GiB, ip, tags]
const SPEC = [
	["orch-01", "debian", ["lan"], "Running", 4, 8, "192.0.2.20", ["os:debian"]],
	["gw-01", "arch", ["lan", "agents-alpha", "backend"], "Running", 2, 2, "192.0.2.21", ["agent-built"]],
	["web-01", "rocky", ["dmz", "backend"], "Running", 2, 4, "198.51.100.11", ["agent-built", "role:web"]],
	["web-02", "rocky", ["dmz", "backend"], "Running", 2, 4, "198.51.100.12", ["agent-built", "role:web"]],
	["web-03", "rocky", ["dmz", "backend"], "Running", 2, 4, "198.51.100.13", ["agent-built", "role:web"]],
	["web-04", "rocky", ["dmz", "backend"], "Running", 2, 4, "198.51.100.14", ["agent-built", "role:web"]],
	["db-01", "rhel", ["backend", "storage"], "Running", 8, 32, "198.51.100.31", ["no-auto-patch", "role:db"]],
	["db-02", "rhel", ["backend", "storage"], "Running", 8, 32, "198.51.100.32", ["no-auto-patch", "role:db"]],
	["build-arch-01", "arch", ["lan"], "Running", 8, 16, "192.0.2.41", ["agent-built", "owner:alpha"]],
	["build-arch-02", "arch", ["lan"], "Running", 8, 16, "192.0.2.42", ["agent-built", "owner:alpha"]],
	["win-app-01", "windows", ["lan"], "Running", 4, 16, "192.0.2.51", ["os:windows-server-2022"]],
	["win-dc-01", "windows", ["lan", "backend"], "Running", 2, 8, "192.0.2.52", ["os:windows-server-2022", "role:dc"]],
	["mon-01", "debian", ["lan"], "Running", 2, 4, "192.0.2.61", ["agent-built"]],
	["cache-01", "debian", ["backend"], "Running", 2, 8, "198.51.100.41", ["agent-built"]],
	["mail-01", "rhel", ["dmz"], "Running", 2, 4, "198.51.100.21", []],
	["dns-01", "debian", ["lan"], "Running", 1, 1, "192.0.2.53", ["agent-built"]],
	["nas-proxy-01", "rocky", ["lan", "storage"], "Running", 2, 4, "192.0.2.71", ["agent-built"]],
	["ci-runner-01", "rocky", ["lan"], "Running", 4, 8, "192.0.2.81", ["agent-built", "owner:beta"]],
	["ci-runner-02", "rocky", ["lan"], "Running", 4, 8, "192.0.2.82", ["agent-built", "owner:beta"]],
	["ci-runner-03", "rocky", ["lan"], "Running", 4, 8, "192.0.2.83", ["agent-built", "owner:beta", "maintenance"]],
	["vpn-01", "debian", ["dmz", "lan"], "Running", 1, 2, "198.51.100.5", ["agent-built"]],
	["legacy-app-01", "rhel", ["lan"], "Halted", 2, 4, null, []],
	["test-arch-01", "arch", ["lan"], "Halted", 2, 2, null, ["agent-built"]],
	["dev-01", "alma", ["lan"], "Running", 4, 8, "192.0.2.91", ["agent-built", "owner:alpha"]],
	["log-01", "rocky", ["lan", "storage"], "Running", 2, 8, "192.0.2.92", ["agent-built"]],
	["media-01", "debian", ["lan"], "Running", 4, 8, "192.0.2.93", []],
	["sbx-alpha-01", "rocky", ["agents-alpha"], "Running", 1, 2, "203.0.113.11", ["sandbox", "owner:alpha", "agent-built"]],
	["sbx-alpha-02", "arch", ["agents-alpha"], "Running", 1, 2, "203.0.113.12", ["sandbox", "owner:alpha", "agent-built"]],
	["sbx-alpha-03", "rocky", ["agents-alpha"], "Paused", 1, 2, "203.0.113.13", ["sandbox", "owner:alpha", "agent-built", "contained"]],
];
const FAMILY = {
	rocky: { pretty: "Rocky Linux 10.1 (Red Quartz)", distro: "rocky", manager: "dnf", kernel: "6.12.0-124.8.1.el10_1.x86_64", next: "6.12.0-124.13.1.el10_1.x86_64", pkgs: ["openssl-libs", "glibc", "systemd", "curl", "kernel-core", "python3", "libxml2", "sudo", "vim-minimal", "tzdata"] },
	rhel: { pretty: "Red Hat Enterprise Linux 9.7 (Plow)", distro: "rhel", manager: "dnf", kernel: "5.14.0-611.5.1.el9_7.x86_64", next: "5.14.0-611.9.1.el9_7.x86_64", pkgs: ["openssl", "glibc", "postfix", "kernel", "bind-libs", "nss", "rsync", "tzdata"] },
	alma: { pretty: "AlmaLinux 10.1 (Heliotrope Lion)", distro: "almalinux", manager: "dnf", kernel: "6.12.0-124.8.1.el10_1.x86_64", next: "6.12.0-124.8.1.el10_1.x86_64", pkgs: ["git", "podman", "kernel-core", "glibc"] },
	arch: { pretty: "Arch Linux", distro: "arch", manager: "pacman", kernel: "6.17.9-arch1-1", next: "6.17.9-arch1-1", pkgs: ["linux", "openssl", "systemd", "pacman-contrib", "glibc", "nodejs", "python"] },
	debian: { pretty: "Debian GNU/Linux 13 (trixie)", distro: "debian", manager: "apt", kernel: "6.12.57+deb13-amd64", next: "6.12.57+deb13-amd64", pkgs: ["libssl3t64", "openssh-server", "libc6", "bind9-libs", "tzdata", "curl"] },
	windows: { pretty: "Microsoft Windows Server 2022 Standard", distro: null, manager: "windows-update", kernel: null, next: null, pkgs: ["2026-11 Cumulative Update for Microsoft server operating system (KB5070000)", "Security Intelligence Update for Microsoft Defender Antivirus (KB2267602)", "2026-11 .NET Framework security update (KB5070011)"] },
};
// Watched units the owner would list in remediation.json: services[vm] (restartable) and watch_units[vm] (watch only).
const SERVICES = { "web-01": ["nginx.service"], "web-02": ["nginx.service"], "web-03": ["nginx.service"], "web-04": ["nginx.service"], "cache-01": ["redis.service"], "dns-01": ["unbound.service"], "mon-01": ["prometheus.service", "grafana-server.service"], "vpn-01": ["wg-quick@wg0.service"], "log-01": ["rsyslog.service"] };
const WATCH_ONLY = { "web-01": ["php-fpm.service"], "web-02": ["php-fpm.service"], "web-03": ["php-fpm.service"], "web-04": ["php-fpm.service"], "db-01": ["postgresql.service"], "db-02": ["postgresql.service"], "mail-01": ["postfix.service", "dovecot.service"], "orch-01": ["xo-server.service"], "nas-proxy-01": ["nfs-server.service"] };

/** Per-VM inventory overrides that create the interesting states. */
const STATE = {
	"web-02": { security: 3, pending: 12 },
	"web-03": { down: { "nginx.service": ["failed", "failed"] }, pending: 2 },
	"db-01": { reboot: true, kernelBehind: true, pending: 0, security: 0, lastUpdate: 52 },
	"db-02": { security: 1, pending: 4 },
	"mail-01": { security: 5, pending: 9, monthly: ["failed", "dnf exited 1: conflicting requests for postfix"] },
	"win-app-01": { security: 2, pending: 3, sourceAge: 30 },
	"win-dc-01": { winReboot: true, pending: 1, security: 0, sourceAge: 50, defender: 6 },
	"cache-01": { down: { "redis.service": ["inactive", "dead"] } },
	"mon-01": { failed: ["fwupd-refresh.service"] },
	"ci-runner-02": { kernelBehind: true, reboot: true },
	"build-arch-02": { monthly: ["news_wait", "an Arch news item since the last run needs a manual step"], pending: null, security: null },
	"vpn-01": { monthly: ["retried_ok", "first run failed: mirror timeout"] },
	"orch-01": { policy: "manual", monthly: ["not_targeted", null] },
	"dev-01": { monthly: ["failed", "guest did not come back after the reboot within 10 min"], pending: 7 },
	"log-01": { unreachable: "ssh: connect timed out after 8 s" },
	"media-01": { stale: 9.5 },
};

const procs = (r, fam) => {
	const cmds = fam === "windows" ? ["sqlservr.exe", "w3wp.exe", "MsMpEng.exe", "svchost.exe", "lsass.exe", "dns.exe"] : ["nginx", "php-fpm", "postgres", "node", "systemd-journald", "sshd", "redis-server", "python3", "prometheus", "containerd"];
	return Array.from({ length: 5 }, (_, i) => ({ pid: 400 + Math.floor(r() * 30000), user: fam === "windows" ? "SYSTEM" : ["root", "nginx", "postgres", "ops", "redis"][i % 5], cpu: +(r() * (i ? 8 : 40)).toFixed(1), mem: +(r() * 12).toFixed(1), etime: `${Math.floor(r() * 30)}-0${Math.floor(r() * 9)}:1${Math.floor(r() * 9)}:0${Math.floor(r() * 9)}`, command: cmds[Math.floor(r() * cmds.length)] }))
		.sort((a, b) => b.cpu - a.cpu);
};

function invEntry(spec, vmUuid) {
	const [name, fam, , power, , gibs, , tags] = spec;
	const F = FAMILY[fam], r = rng(name), s = STATE[name] ?? {};
	const sandbox = tags.includes("sandbox");
	const policy = s.policy ?? (sandbox ? "sandbox" : tags.includes("no-auto-patch") ? "no-auto-patch" : "auto");
	const base = { vm: name, uuid: vmUuid, kind: fam === "windows" ? "windows" : "linux", policy };
	if (sandbox) return { ...base, status: "skipped", skipped_why: "sandbox (untrusted; it trusts only the sandbox key)", collected_at: null, stale: false, ...emptyData() };
	const collectedH = s.stale ?? 1.2 + r() * 0.5;
	const pending = s.pending === undefined ? Math.floor(r() * 5) : s.pending;
	const security = s.security === undefined ? (pending && r() > 0.8 ? 1 : 0) : s.security;
	const watched = [...(SERVICES[name] ?? []).map((u) => [u, true]), ...(WATCH_ONLY[name] ?? []).map((u) => [u, false])].map(([unit, restartable]) => {
		const d = s.down?.[unit];
		return { unit, active: d ? d[0] : "active", sub: d ? d[1] : "running", enabled: "enabled", since: d ? iso(3.4) : iso(200 + r() * 300), restartable };
	});
	const pendingList = pending === null ? [] : Array.from({ length: Math.min(pending, 50) }, (_, i) => ({ name: F.pkgs[i % F.pkgs.length] + (i >= F.pkgs.length ? `-${i}` : ""), version: fam === "windows" ? "—" : `${1 + Math.floor(r() * 3)}.${Math.floor(r() * 20)}.${Math.floor(r() * 9)}-${1 + Math.floor(r() * 4)}`, security: i < (security ?? 0) }));
	const month = new Date(NOW).toISOString().slice(0, 7);
	const up = 86400 * (3 + Math.floor(r() * 40));
	const data = {
		...base, status: "ok", collected_at: iso(collectedH), stale: collectedH > 7,
		os: { pretty: F.pretty, kernel_running: s.kernelBehind ? F.kernel : F.next ?? F.kernel, kernel_installed: F.next, kernel_current: fam === "windows" ? null : !s.kernelBehind, ...(fam === "windows" ? { build: "20348.4405" } : {}) },
		patch: { manager: F.manager, pending, security, reboot_needed: fam === "windows" ? Boolean(s.winReboot) : Boolean(s.reboot), last_update: iso(s.lastUpdate ?? 24 * (2 + Math.floor(r() * 20))), pending_list: pendingList,
			source_age_h: fam === "windows" ? s.sourceAge ?? 20 : F.manager === "apt" ? +(5 + r() * 30).toFixed(1) : null,
			monthly: { month, result: s.monthly ? s.monthly[0] : policy === "no-auto-patch" ? "not_targeted" : "ok", detail: s.monthly ? s.monthly[1] : null } },
		uptime_s: up, load: [+(r() * 2).toFixed(2), +(r() * 1.5).toFixed(2), +(r() * 1.2).toFixed(2)],
		memory: { total_mib: gibs * 1024 - 180, available_mib: Math.floor((gibs * 1024 - 180) * (0.15 + r() * 0.6)) },
		disks: fam === "windows" ? [{ mount: "C:", size_gib: 120, used_pct: 40 + Math.floor(r() * 50) }, { mount: "D:", size_gib: 200, used_pct: 20 + Math.floor(r() * 40) }]
			: [{ mount: "/", size_gib: 40, used_pct: 25 + Math.floor(r() * 60) }, { mount: "/boot", size_gib: 1, used_pct: 30 + Math.floor(r() * 40) }, ...(gibs >= 16 ? [{ mount: "/var/lib", size_gib: 200, used_pct: 50 + Math.floor(r() * 45) }] : [])],
		processes: { top_cpu: procs(r, fam), top_mem: procs(r, fam).sort((a, b) => b.mem - a.mem) },
		units: { failed: s.failed ?? (s.down ? Object.entries(s.down).filter(([, v]) => v[0] === "failed").map(([u]) => u) : []), watched },
		ports: fam === "windows" ? [{ proto: "tcp", local: "0.0.0.0:22", process: "sshd" }, { proto: "tcp", local: "0.0.0.0:3389", process: "TermService" }, { proto: "tcp", local: "0.0.0.0:443", process: "w3wp" }, { proto: "udp", local: "0.0.0.0:53", process: "dns" }]
			: [{ proto: "tcp", local: "0.0.0.0:22", process: "sshd" }, ...(SERVICES[name]?.[0]?.startsWith("nginx") ? [{ proto: "tcp", local: "0.0.0.0:443", process: "nginx" }, { proto: "tcp", local: "127.0.0.1:9000", process: "php-fpm" }] : []), ...(name.startsWith("db") ? [{ proto: "tcp", local: `${spec[6]}:5432`, process: "postgres" }] : []), { proto: "udp", local: "127.0.0.1:323", process: "chronyd" }],
		...(fam === "windows" ? { windows: { reboot_pending: Boolean(s.winReboot), defender_sig_age_days: s.defender ?? 0, last_hotfix: iso(24 * 21), stopped_auto_services: s.winReboot ? ["sppsvc", "RemoteRegistry"] : ["sppsvc"] } } : {}),
	};
	if (power !== "Running") {
		const last = { ...data, collected_at: iso(24 * 6), stale: true };
		return { ...base, status: "skipped", skipped_why: "not running (halted)", collected_at: null, stale: name === "legacy-app-01", ...emptyData(), ...(name === "legacy-app-01" ? { last_ok: last } : {}) };
	}
	if (s.unreachable) return { ...base, status: "unreachable", detail: s.unreachable, collected_at: iso(0.9), stale: true, ...emptyData(), last_ok: { ...data, collected_at: iso(6.9), stale: false } };
	return data;
}
function emptyData() {
	return { os: { pretty: null, kernel_running: null, kernel_installed: null, kernel_current: null }, patch: { manager: null, pending: null, security: null, reboot_needed: null, last_update: null, pending_list: [], monthly: { month: null, result: null, detail: null } },
		uptime_s: null, load: null, memory: null, disks: [], processes: { top_cpu: [], top_mem: [] }, units: { failed: [], watched: [] }, ports: [] };
}

const uuidOf = (i) => `${(0x1000 + i).toString(16).padStart(8, "0")}-0000-4000-8000-${(0x200 + i).toString(16).padStart(12, "0")}`;
// Atlas Task 17: the roles the agent's vms view sets (src/ui.ts consoleVms: the guest's address equals the site's Xen Orchestra
// or sandbox gateway address). The mock-up serves them as the agent would; the scene draws these roles from nothing else.
const ROLES = { "orch-01": "xo", "gw-01": "gateway" };
export const MOCK_VMS = SPEC.map((spec, i) => {
	const [name, fam, nets, power, vcpus, gibs, ip, tags] = spec;
	const F = FAMILY[fam], r = rng(`${name}-xo`), s = STATE[name] ?? {};
	return {
		networks: nets.map((k, d) => ({ device: d, network: NETS[k].name, network_uuid: NETS[k].uuid })),
		name, uuid: uuidOf(i), power_state: power, ip: power === "Halted" ? null : ip, role: ROLES[name] ?? null,
		os: fam === "windows" ? "windows-server-2022" : F.pretty, os_source: fam === "windows" ? "tag" : "guest agent", distro: F.distro,
		vcpus, memory_gib: gibs, tags,
		kernel: fam === "windows" || power === "Halted" ? null : s.kernelBehind ? F.kernel : F.next ?? F.kernel,
		up_since: power === "Running" ? isoS(24 * (2 + Math.floor(r() * 45))) : null, guest_agent: fam !== "windows" && power !== "Halted",
	};
});
export const MOCK_INV_VMS = SPEC.map((spec, i) => invEntry(spec, uuidOf(i)));
export const MOCK_NETWORKS = Object.values(NETS);

const issues = (e) => e.last_ok && e.status !== "ok" ? e.last_ok : e;
export const MOCK_INVENTORY = {
	generated_at: iso(1.2), next_run: new Date(NOW + 4.8 * 3600_000).toISOString(), running: false, schedule: "every 6 h, and after each monthly patch run",
	summary: (() => {
		const v = MOCK_INV_VMS, eff = v.map(issues);
		return { vms: v.length, collected: v.filter((e) => e.status === "ok").length, unreachable: v.filter((e) => e.status === "unreachable" || e.status === "failed").length, skipped: v.filter((e) => e.status === "skipped").length,
			patched_this_month: eff.filter((e) => ["ok", "retried_ok"].includes(e.patch?.monthly?.result)).length, patch_failed: eff.filter((e) => e.patch?.monthly?.result === "failed").length,
			pending_updates: eff.reduce((n, e) => n + (e.patch?.pending ?? 0), 0), security_updates: eff.reduce((n, e) => n + (e.patch?.security ?? 0), 0),
			reboot_pending: eff.filter((e) => e.patch?.reboot_needed || e.windows?.reboot_pending).length, kernel_behind: eff.filter((e) => e.os?.kernel_current === false).length,
			failed_units: eff.reduce((n, e) => n + (e.units?.failed?.length ?? 0), 0), watched_down: eff.filter((e) => e.units?.watched?.some((u) => u.active !== "active")).length };
	})(),
	vms: MOCK_INV_VMS,
};

/** The broker's answer before its first collection (broker/inventory.ts emptyEntry, views, summaryOf): every guest is listed as skipped, "not
 *  collected yet", with no figures, and the summary counts zeros. The console must not read those zeros as "all is well". */
export const MOCK_NEVER = {
	generated_at: null, next_run: new Date(NOW + 240_000).toISOString(), running: false, schedule: "every 6 h, and after each monthly patch run",
	summary: { vms: SPEC.length, collected: 0, unreachable: 0, skipped: SPEC.length, patched_this_month: 0, patch_failed: 0, pending_updates: 0, security_updates: 0, reboot_pending: 0, kernel_behind: 0, failed_units: 0, watched_down: 0 },
	vms: MOCK_INV_VMS.map((e) => ({ vm: e.vm, uuid: e.uuid, kind: e.kind, status: "skipped", skipped_why: "not collected yet", collected_at: null, stale: true, policy: e.policy, ...emptyData(), patch: { ...emptyData().patch, manager: e.kind === "windows" ? "windows-update" : "dnf" }, arc: "unknown" })),
};

export function mockStats(name) {
	const v = MOCK_VMS.find((x) => x.name === name), r = rng(`${name}-${Math.floor(Date.now() / 10_000)}`);
	if (!v) return null;
	if (v.power_state !== "Running") return { vm: name, power_state: v.power_state, note: "not running: no stats" };
	const m = (avg, peakX = 2.5) => { const a = +(avg * (0.6 + r() * 0.8)).toFixed(2); return { last_min_avg: a, window_peak: +(a * (1 + r() * peakX)).toFixed(2) }; };
	return { vm: name, interval_s: 5, window_min: 10, cpu_pct_all_vcpus: m(v.vcpus * 12), net_tx_mib_s: m(0.8), net_rx_mib_s: m(1.6), disk_write_mib_s: m(2.4), disk_read_mib_s: m(0.9), iops_total: m(40), memory_free_mib: m(v.memory_gib * 1024 * 0.35, 0.3) };
}

const PLANS = [
	{ id: "p-7f31aa00bb", verb: "vm_clean_reboot", status: "pending", summary: "Reboot db-01 to finish the kernel update (running kernel is older than the installed one).", created: iso(0.2), finished: null, vm: "db-01" },
	{ id: "p-7e02", verb: "patch_vm", status: "done", summary: "Patch web-02 (dnf upgrade, 9 packages).", created: iso(26), finished: iso(25.8), vm: "web-02" },
	{ id: "p-7d88", verb: "snapshot_create", status: "done", summary: "Snapshot db-01 before the schema change.", created: iso(50), finished: iso(49.9), vm: "db-01" },
	{ id: "p-7c10", verb: "vm_contain", status: "done", summary: "EMERGENCY STOP sbx-alpha-03: probing the backend network.", created: iso(3.1), finished: iso(3.1), vm: "sbx-alpha-03" },
	{ id: "p-7b55", verb: "vm_clean_shutdown", status: "denied", summary: "Shut down legacy-app-01.", created: iso(120), finished: iso(119), vm: "legacy-app-01" },
	{ id: "p-7a90", verb: "vm_clean_reboot", status: "failed", summary: "Reboot dev-01 after the monthly patch run.", created: iso(160), finished: iso(159.8), vm: "dev-01" },
];
// Task 9: running host plans (placeholder text only). The firmware card has no Stop.
const HOST_RUNNING = [
	{ id: "p-hm9run0001", verb: "host_maintenance", status: "executing", summary: "Host maintenance: power off, all guests clean-shut first.", created: iso(2000), finished: null, key: "agent-ops-90" },
	{ id: "p-hm9run0002", verb: "host_firmware", status: "executing", summary: "Firmware: System ROM update.", created: iso(1990), finished: null, key: "agent-ops-91" },
];
export const MOCK_JOB_OUTPUT = { "p-hm9run0001": "host_off at 2026-12-11T10:00:00Z\nwaiting for the iLO to read On <img src=x onerror=\"window.__xss=1\"> power-on needed", "p-hm9run0002": "flashing component" };
// Roadmap 3.6 (Explain this, Task 6): fixed times for the chart's marks and the feed lines that go with them. Unusual runs
// start and end on whole hours (the broker's detector judges hourly means); the fast rise is a trend marker 100 minutes ago and
// its "hardware watch trend:ctrl" feed line 30 s later (Ruling L: the line resolves to the marker within 2 minutes).
const H0 = Math.floor(NOW / 3600_000) * 3600_000;
export const MOCK_MARKS = { slot: { since: H0 - 3 * 3600_000, until: H0 - 3600_000 }, inlet: { since: H0 - 5 * 3600_000, until: H0 - 3 * 3600_000 }, riseAt: Math.floor(NOW / 60_000) * 60_000 - 100 * 60_000 };
const WATCH_ITEMS = [
	{ at: iso(0.4), duty: "inventory", level: "info", text: "observe: db-01 has a reboot pending for 2 d; would alert after 3 d" },
	// Explain this: an alert with no answer yet ([?], queued then answered), a recovery (no control), the fast-rise line (its
	// answer is kept under the rise: key) and another hardware watch line whose kept answer is stale.
	{ at: iso(1.9), duty: "backups", level: "recovered", text: "backups: the nightly job ran again and succeeded" },
	{ at: iso(2.0), duty: "backups", level: "alert", text: "backup job nightly-vms failed: 1 of 6 VMs not backed up" },
	{ at: new Date(MOCK_MARKS.riseAt + 30_000).toISOString(), duty: "hardware", level: "info", text: "hardware watch trend:ctrl: controller +11 C in 14 min (peak 71 C)" },
	{ at: iso(2.6), duty: "hardware", level: "info", text: "hardware watch ctrl.slot: 66 C, over the watch line (65 C)" },
	{ at: iso(1.1), duty: "inventory", level: "info", text: "observe: web-03 watched unit nginx.service is failed" },
	{ at: iso(1.2), duty: "inventory", level: "info", text: "observe: log-01 unreachable at the last collection (1 of 2 before an alert)" },
	{ at: iso(3.1), duty: "guard", level: "alert", text: "sbx-alpha-03 probed 14 ports on the backend network; contained (paused)" },
	// W0.6: a triage report keeps its lines (real newlines in the feed text; the console shows them with pre-wrap).
	{ at: iso(3.0), duty: "triage", level: "info", text: "SUMMARY: the guard contained a sandbox that scanned ports\nEVIDENCE: 14 ports probed in 30 s\nCAUSE: probably a test tool left running\nACTION: none needed; the owner decides on release" },
	{ at: iso(5.5), duty: "health", level: "info", text: "all 11 host checks pass" },
	{ at: iso(8), duty: "autopilot", level: "info", text: "cache-01 redis.service is inactive; not in services list, so not restarted" },
	{ at: iso(30), duty: "backups", level: "info", text: "2 jobs: last runs succeeded" },
];
// Task 4b: the Watch tab's Incidents block (agent src/incidents-wire.ts incidentsView), placeholder names only. Four
// windows: open (observe), checked in observe, re-investigated (on) and all clear (on). The "why" of the third carries
// markup, which the console must show as text. Incon item 7: the agent's lock/plan reads have failed for 15 ticks.
const INCIDENTS = { mode: "observe", counts: { open: 1, pending: 0, checked: 3 }, reads: { since: iso(0.25), fails: 15 }, windows: [
	{ id: "plan:p-7f31aa00bb", scope: "db-01", why: "vm_clean_reboot", from: iso(0.1), to: null, folded: 1, duties: { health: 1 }, mode: "observe", outcome: "would have folded (observe); check after the window" },
	{ id: "plan:p-7e02aa00bb", scope: "web-02", why: "patch_vm", from: iso(26), to: iso(25.8), folded: 2, duties: { health: 1, inventory: 1 }, mode: "observe", outcome: "would have folded (observe); would post all clear" },
	{ id: "lock:2026-12-09T03:30:00.000Z", scope: "web-02, dev-01", why: "<b>kernel</b> work", from: iso(50), to: iso(49), folded: 3, duties: { health: 2, autopilot: 1 }, mode: "on", outcome: "re-investigated (1)" },
	{ id: "lock:2026-12-08T22:00:00.000Z", scope: "host", why: "BIOS update", from: iso(70), to: iso(69), folded: 4, duties: { health: 3, backups: 1 }, mode: "on", outcome: "all clear" },
] };
// Incident reports (roadmap 2.3, Task 6): GET /api/view/reports and /api/view/report/<id> as the agent serves them
// (src/reports-view.ts reportsListView / reportDetailView). Placeholder names only (lab-a, lab-b, lab-c). A: closed on two
// VMs with every kind of timeline mark (two alerts, one recovery, a plan, two actions, an unplanned and a planned outage, two
// temperature series) and a next step with a verb; B: open on the host, no facts yet; C: a closed known pattern with no
// verb and incomplete facts. Guest-derived text carries markup on purpose: the console must set it as text.
const MIN = 60_000;
const atMin = (base, m) => new Date(Date.parse(base) + m * MIN).toISOString();
const A_OPEN = iso(26), B_OPEN = iso(0.3), C_OPEN = iso(50);
const REPORT_ROWS = {
	a: { id: "r-mio0a1b20", kind: "standard", status: "closed", scope: ["lab-a", "lab-b"], opened: A_OPEN, closed: atMin(A_OPEN, 22), minutes: 22, alerts: 2, guestsDown: 1,
		spoken: "VM incident closed after 22 minutes: health and autopilot, one guest down, seen two times before.", knownPattern: false },
	b: { id: "r-mio0z9y80", kind: "serious", status: "open", scope: "host", opened: B_OPEN, closed: null, minutes: null, alerts: 1, guestsDown: null, spoken: null, knownPattern: false },
	c: { id: "r-mio000010", kind: "standard", status: "closed", scope: ["lab-c"], opened: C_OPEN, closed: atMin(C_OPEN, 12), minutes: 12, alerts: 1, guestsDown: null,
		spoken: "VM incident closed after 12 minutes: log sweep, guest state unknown, known pattern.", knownPattern: true },
};
/** One reading a minute over A's 30-minute span, rising from `min` to `max` and back (a placeholder curve). */
const tempPoints = (min, max) => Array.from({ length: 31 }, (_, i) => [Date.parse(atMin(A_OPEN, -5 + i)), Math.round((min + (max - min) * Math.sin((i / 30) * Math.PI)) * 10) / 10]);
export const MOCK_REPORTS = {
	list: { mode: "observe", reports: [REPORT_ROWS.b, REPORT_ROWS.a, REPORT_ROWS.c] },
	detail: {
		[REPORT_ROWS.a.id]: { mode: "observe", ...REPORT_ROWS.a, links: [], serious: null, itemsDropped: 4,
			items: [
				{ at: atMin(A_OPEN, 0), duty: "health", level: "alert", scope: "lab-a", text: "lab-a does not answer <img src=x onerror=\"window.__xss=1\">" },
				{ at: atMin(A_OPEN, 3), duty: "autopilot", level: "alert", scope: "lab-b", text: "autopilot restarted lab-b <b>bold</b>" },
				{ at: atMin(A_OPEN, 12), duty: "health", level: "recovered", scope: "lab-a", text: "lab-a answers again" },
			],
			facts: { span: { from: atMin(A_OPEN, -5), to: atMin(A_OPEN, 25) }, complete: true, missing: [],
				plans: [{ id: "p-abcdefghij", verb: "vm_start", status: "done", at: atMin(A_OPEN, 6), vm: "lab-a" }],
				actions: [{ at: atMin(A_OPEN, 3), source: "autopilot", text: "restarted lab-b (rb_restart)" }, { at: atMin(A_OPEN, 4), source: "guard", text: "guard note <b>not markup</b>" }],
				iloLines: [{ at: atMin(A_OPEN, 1), log: "IML", text: "Warning: fan 3 speed low <img src=x onerror=\"window.__xss=1\">" }],
				temps: [{ series: "hw.inlet", min: 20, max: 24, points: tempPoints(20, 24) }, { series: "hw.cpu1", min: 41, max: 58, points: tempPoints(41, 58) }],
				outages: [{ vm: "lab-a", from: atMin(A_OPEN, 0), to: atMin(A_OPEN, 9), minutes: 9, cls: "unplanned", cause: "no answer to the health probe" },
					{ vm: "lab-b", from: atMin(A_OPEN, 6), to: atMin(A_OPEN, 8), minutes: 2, cls: "planned", cause: "plan p-abcdefghij" }],
				guestsDown: [{ vm: "lab-a", minutes: 9 }, { vm: "lab-b", minutes: 0 }] },
			memory: { seen: 2, knownPattern: false, last: { id: "r-mhzzzzzz0", at: iso(26 + 72), minutes: 14, resolvedBy: "autopilot", cause: "probably the disk on lab-a filled" } },
			next: { line: "a clean reboot worked 3 of 3 times on this kind of episode", verb: "vm_clean_reboot", record: { verb: "vm_clean_reboot", ok: 3, of: 3 } },
			// Roadmap 3.3: the confirmed memory entries this report's triage answer cited (links to the Memory tab).
			memoryCited: [{ id: "m4", how: "matches" }, { id: "m2", how: "contradicts" }],
			cause: { lines: ["probably <b>x</b> the disk on lab-a filled", "the autopilot restart of lab-b followed it"], dropped: 1, why: ["named a VM outside this incident"] } },
		[REPORT_ROWS.b.id]: { mode: "observe", ...REPORT_ROWS.b, links: [], serious: { kind: "hw-critical", at: B_OPEN }, itemsDropped: 0,
			items: [{ at: B_OPEN, duty: "hardware", level: "alert", text: "inlet 41 C (critical 42 C)" }], facts: null, memory: null, next: null, cause: { lines: [], dropped: 0, why: [] } },
		[REPORT_ROWS.c.id]: { mode: "observe", ...REPORT_ROWS.c, links: [], serious: null, itemsDropped: 0,
			items: [{ at: C_OPEN, duty: "logs", level: "alert", scope: "lab-c", text: "lab-c: sshd noise" }],
			facts: { span: { from: atMin(C_OPEN, -5), to: atMin(C_OPEN, 17) }, complete: false, missing: ["availability"], plans: [], actions: [], iloLines: [], temps: [], outages: [], guestsDown: [] },
			memory: { seen: 4, knownPattern: true }, next: null, cause: { lines: [], dropped: 2, why: [] } },
	},
};
const LOG = [
	{ day: iso(0).slice(0, 10), text: "**" + new Date(NOW - 0.2 * 3600_000).toTimeString().slice(0, 5) + " Reboot requested for db-01** (agent): plan p-7f31aa00bb waits for the owner's Touch ID." },
	{ day: iso(3).slice(0, 10), text: "**" + new Date(NOW - 3.1 * 3600_000).toTimeString().slice(0, 5) + " Guard contained sbx-alpha-03** (broker): port probing on the backend network; paused, memory kept." },
	{ day: iso(26).slice(0, 10), text: "**10:12 Patched web-02** (agent): 9 packages, no reboot needed. `dnf` reported 0 failures." },
	{ day: iso(50).slice(0, 10), text: "**09:40 Snapshot of db-01** (agent): `pre-schema-change`, kept 14 days." },
	{ day: iso(160).slice(0, 10), text: "**03:41 Monthly patch run** (patch-monthly): dev-01 FAILED (guest did not come back); mail-01 FAILED (dnf conflict); 21 VMs patched." },
];
const mentions = (text, name) => new RegExp(`(^|[^A-Za-z0-9_-])${name.replace(/[-.]/g, "\\$&")}($|[^A-Za-z0-9_-])`).test(text);
export function mockActivity(name) {
	// Phase 10 stage 4: two activity records (one in a window, one by Touch ID that failed) and the window. The window's
	// command and output carry markup, which the console must show as text, never as elements.
	const actions = [
		{ at: iso(2), plan: "p-mockact0001", verb: "vm_exec", vm: name, uuid: "u-mock", status: "done", exit: 0, approval: { via: "policy", by: "delegation w-mock01", window: "w-mock01" },
			asked_by: "dev-work", what: "as root in /root, limit 30 min:\ndnf -y install git <img src=x onerror=\"window.__xss=1\">", route: "gate", snapshot: "window", snapshot_deleted: null,
			payload_sha256: ["ab".repeat(32)], output: "out: Complete!\nout: <b class=\"planted\">bold</b>", result: `VMEXEC_OK ${name}` },
		{ at: iso(30), plan: "p-mockact0002", verb: "vm_setup", vm: name, uuid: "u-mock", status: "failed", exit: 1, approval: { via: "passkey", by: "owner passkey", window: null },
			asked_by: "ops", what: `Set up ${name}: packages git, tmux`, route: "gate", snapshot: "00000000-0000-4000-8000-000000000001", snapshot_deleted: false,
			payload_sha256: ["cd".repeat(32)], output: "guest: error: target not found: tmuxx", result: `VMSETUP_FAILED ${name}: the set-up stopped (exit 1) (snapshot kept)` },
	];
	const windows = [{ id: "w-mock01", plan: "p-mockwin001", conversation: "dev-work", start: iso(3), end: iso(1), ended: { at: iso(1), reason: "time up" }, note: "", approved_by: "owner passkey", snapshot: "00000000-0000-4000-8000-000000000002" }];
	return { vm: name, uuid: "u-mock", plans: PLANS.filter((p) => p.vm === name).map(({ vm, ...p }) => p), log: LOG.filter((l) => mentions(l.text, name)), watch: WATCH_ITEMS.filter((w) => mentions(w.text, name)), actions, windows };
}
export function mockVm(name) {
	const v = MOCK_VMS.find((x) => x.name === name);
	if (!v) return null;
	const r = rng(`${name}-snap`);
	const n = name.startsWith("db") ? 3 : Math.floor(r() * 2.4);
	return { ...v, snapshots: Array.from({ length: n }, (_, i) => ({ name: ["pre-schema-change", "agent-2026-11-monthly", "before-upgrade"][i % 3], taken: iso(24 * (2 + i * 5)) })) };
}

/** Ruling M: the mock-up's boot screenshot (a placeholder console capture, 320x180 grey PNG made for the fixture). */
export const MOCK_RESTORE_SHOT = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAAAAADAj6rNAAAEtElEQVR42u3af0zUdRzH8df35Cg8wMCtcvWHq81aCaytKUNErUhzsHOutag5i5iHq61BN8/m+jF0wnUKpqvAMJ2rP9rCOKo5Qj3A+wNFN8lfzInjj6z+EaJBghf37Y/v9wvnLKu5uZ09X3/d3ef1/X62xz6723f3NtJFbiUuCAAEEEAACYAAAgggARDA5AcM66Yfhf+u9Ne5SfFFTuCtpeyOAExJPC3fPWYGf5HmVnkOtsyqyozVTr6RndLUL5XPz9wXzfanXd02JGVVZ/wkZVhL4ejFrzWrKjNW6/KnXd02FA7PT98fXfWc2XzJrttFq3RPledgi7XR8rRgIOyVwl6FoxcP2a2kBnRf2P3M+vckb/PgnpbK7iMr1qa0nr93s0/ukeoHQ9HKSEexr1bydR5etEzr7KXICamy+8iKtZ5IR7GvNmWkek59dM2a2S89a9ftolVS8+CeFnuj1YGpjSMn3rJbSQ1oRtXlk/Tp0vyZemK7vj/a/IB0tytutOtHj/JC6qyQlLddPXE9aS3FT0pW97OQOivkatfPHh0LtAW/tOt20SqZS/NnTm8kSTKk+MmpVnIDxqWYpHe7W0vlMhQfm7HxmpETV2xUMmU450UyJHtp0pSsrrVsVT/IXf2UU7eLVqmuu7V0eiMZUrpbmjSnWkn9IzJjoZackjSvKzVV/QVaWXG2UAvKJFOSdKpIRX2Szhao0JC9JElW11o2JclTf65u4VTdLvYXaGXFvK7UVGcjw9DYXD1t3Tzxdkl7Aq8tfmF0my6Xte0cGHU3+r1jwbTqksl6Z7nJXzIe0uWyTwKrzsb0ccJSo987FrzLXzIest6P9exyfX7UrjvFRr93LPjHzoFRd8za6PSWTR+982t/TJKuu11SxUj4TyTsvU2b3raNeBJJrhNIOIEAAgggARBAAAEkAAIIIIAEQAABBJAACCCAABIAby+gM9nnqfmwxiOlb2i7ceBvbimA/9h4+Yc3T5dJWy6YN64NfgPg9Mt996nudeVtyng71PCopHU7Gu6XtCCiSL5U0+r0src2bM3O2rxj4wEpLIXL63cXqu7/CpgwG9Obe8j1sHKPO5N/9rRg1pCuZElDU73KSEexz+w8vGiJdYeR6jn10RoA1Vs4cPGhmbnfllujemZUXb5Xcw7ccEleSJ0V8e3qsabRrInA3wFU32uPn5nIcw/bo3pmXIrtlV7JvjJ7OPESQ3KGBCVnIpDvQGliuPDMmef7nFE9Z1rw+DItO5Z4yakiFfVZQ4KSg5fGCZR6V/52PmevM6pnDfFJXwQWjwSnS5fLmvwl46HUwKpz4wnXvh8Q01n/JRu+uvRIZdX1ny1fLrW3A/ivMm/9hHvXIA8izAfyLAwggAASAAEEEEACIIAAAkgABBBAAAmAAAIIIAEQQAABJAACCCCABEAAAQSQAAgggAASAAEEEEACIIAAAgggARBAAAEkAAIIIIAEQAABBJAACCCAABIAAQQQQAIggAACSAAEEEAACYAAAgggARBAAAEkAAIIIIAEQAABBBBAAiCAAAJIAAQQQAAJgAACCCABEEAAASQAAggggARAAAEEkAAIIIAAEgABBBBAAiCAAN4h+ROoSpIatqthowAAAABJRU5ErkJggg==";
export const MOCK_MISC = {
	status: { model: "local-llm:27b", llm: "local model on this Mac (fixture)", busy: false },
	host: { name: "lab-host-01", product: "XCP-ng 8.3.0", power_state: "Running", up_since: iso(24 * 23), cpu: { model: "Intel Xeon (fixture)", threads: 24, sockets: 1 }, memory_gib: { total: 128, used: 86.4 } },
	srs: [{ name: "Local storage", uuid: "sr-0001", type: "lvm", size_gib: 3576, allocated_gib: 2410, physical_used_gib: 1980, physical_used_pct: 55.4 }],
	health: { failures: 0, checked_at: iso(0.1), checks: [["PASS", "xo api", "answers in 120 ms"], ["PASS", "storage", "55 % used"], ["PASS", "raid", "logical drive OK"], ["PASS", "dom0 memory", "4.1 GiB free"], ["PASS", "backups", "last run succeeded"], ["INFO", "uptime", "23 d"]].map(([result, check, detail]) => ({ result, check, detail })) },
	lock: { held: false },
	// Phase 13: GET /v1/firmware as the broker serves it. Placeholder versions only. The third row has no published
	// version and a running version carrying markup, which the console must show as plain text.
	firmware: {
		latest: { at: iso(2), components: [
			{ component: "ilo4", running: "2.82", published: "2.99", catalogue_key: "ilo4-2.99", state: "update-catalogued" },
			{ component: "h240", running: "7.00", published: "7.00", catalogue_key: null, state: "current" },
			{ component: "system-rom", running: "U19 2.84 <b>not markup</b>", published: null, catalogue_key: null, state: "not-published" },
		] },
		schedule: null,
	},
	// Phase 12: GET /v1/hardware as the broker serves it (hardware.ts status()). Placeholder values only. The controller reads
	// 45 C against its fixed 80 C limit (56.25 %); Fan 6 reads nothing (missing) and Fan 7 is a known-missing bay.
	hardware: {
		running: true, enabled: true, config_error: null,
		config: { enabled: true, overheat: "observe", hung: "observe", ctrl: { watch: 65, alert: 75, critical: 80 }, pct: { watch: 75, alert: 85, critical: 90, powerbutton: 95 } },
		scopes: { overheat: { mode: "observe", observedTicks: 2880, observedHours: 24 }, hung: { mode: "act", observedTicks: 5760, observedHours: 48 } },
		readings: {
			at: iso(0.01), power: { state: "On", post: "FinishedPost", health: "OK" },
			psus: [{ name: "PSU 1", present: true, health: "OK" }, { name: "PSU 2", present: true, health: "OK" }],
			sensors: [["01-Inlet Ambient", 22, 42], ["02-CPU 1", 51, 70], ["04-P1 DIMM 1-3", 38, 87], ["07-PS 1 Inlet", 31, 100], ["08-PCI 1", 60, 100], ["09-PCI 2 Zone", 62, 100], ["12-HD Max", 40, 60], ["13-Chipset", 55, 105], ["14-Offline", null, 80]].map(([name, c, critical]) => ({ name, c, critical })),
			fans: [["Fan 1", 32, "OK"], ["Fan 2", 32, "OK"], ["Fan 3", 33, "OK"], ["Fan 4", 33, "OK"], ["Fan 5", 31, "OK"], ["Fan 6", null, "OK"]].map(([name, pct, health]) => ({ name, pct, health })),
			ctrl: { slot: 1, status: "OK", tempC: 45, firmware: "7.00", arrays: [{ name: "array A", status: "OK" }], disks: [["1I:1:1", "OK"], ["1I:1:2", "OK"], ["1I:1:3", "OK"], ["1I:1:4", "Failed"]].map(([bay, status]) => ({ bay, status })) },
			iml: Array.from({ length: 7 }, (_, i) => ({ id: String(i + 1), created: iso(60 - i * 8), severity: i === 6 ? "Warning" : "OK", message: i === 6 ? "Fixture warning <b>not markup</b> " + "x".repeat(400) : `Fixture IML entry ${i + 1}`, updated: iso(60 - i * 8), number: i + 1, event: null })),
			iel: [], xen: [], stale: [],
		},
		findings: [{ key: "fan-missing:Fan 7", level: "info", text: "Fan 7 is still missing (known since the first reading)" }],
		baseline: { fansMissing: ["Fan 7"], psus: { "PSU 1": "OK", "PSU 2": "OK" }, health: "OK", firmware: "7.00", ctrlSlot: 1 },
		a1: null, a2: null, lastResetAt: iso(24 * 9), breaker: false, silentSince: null, wouldAct: [{ at: iso(30), scope: "overheat", what: "would stop guests" }],
		stale: [], pending: [], vm_names: {}, last_tick: iso(0.01), last_complete_tick: iso(0.01), state_lost: false,
	},
	"patch-status": { schedule: "second Tuesday, 03:30", launch_agent_loaded: true, patch_run_in_progress: false, latest_log: "logs/patch-2026-11.log", latest_log_summary: ["=== 2026-11-10 03:30 start", "ok: 21 VMs", "failed: dev-01, mail-01", "=== 2026-11-10 04:41 result {\"failed\":[\"dev-01\",\"mail-01\"]}"], next_run_day: "2026-12-09T03:30:00", overdue: false, last_month_done: "2026-11" },
	// Roadmap 2.7 (restore proofs): the agent's /api/view/restores (ui.ts consoleRestores: the broker's GET /v1/restores read by
	// restores-view.ts, with each VM's proof state). Placeholder names and uuids only. web-01 proven 3 days ago with 12 runs (one
	// failed in the middle: a gap in the sparkline) and a boot screenshot; db-01's last run failed at boot and left a recorded
	// copy behind; a never-proven VM whose name carries markup (it must stay text). The next test is wide-01.
	restores: { policy: "owner", off: false, error: false, max_age_days: 35, next: { vm: "wide-01", due_at: "2026-12-16T11:00:00.000Z", state: "scheduled", plan: null, plan_status: null },
		vms: [
			{ vm: "web-01", uuid: "00000011-0000-4000-8000-000000000011", last_ok_at: iso(72), age_days: 3, rpo_s: 30000, rto_s: 720, proof: "ok", last_run: { at: iso(72), outcome: "ok", step: null, plan: "p-mockrst001" },
				runs: Array.from({ length: 12 }, (_, k) => ({ at: iso(72 + (11 - k) * 168), plan: `p-mockrst1${String(k).padStart(2, "0")}`, outcome: k === 5 ? "failed" : "ok", step: k === 5 ? "import" : null, approval: "owner",
					rpo_s: 30000, import_s: k === 5 ? null : 600 + k * 5, boot_s: k === 5 ? null : 60, shutdown_s: k === 5 ? null : 25, rto_s: k === 5 ? null : 660 + k * 5, throughput_gib_min: 2.4,
					screenshot: k === 11, chain: { points: 7, newest_age_s: 30000, gaps_7d: 0 } })) },
			{ vm: "db-01", uuid: "00000012-0000-4000-8000-000000000012", last_ok_at: iso(24 * 20), age_days: 20, rpo_s: 28000, rto_s: 900, proof: "ok", last_run: { at: iso(26), outcome: "failed", step: "boot", plan: "p-mockrst002" },
				runs: [{ at: iso(24 * 20), plan: "p-mockrst020", outcome: "ok", step: null, approval: "owner", rpo_s: 28000, import_s: 840, boot_s: 60, shutdown_s: 30, rto_s: 900, throughput_gib_min: 2.1, screenshot: false, chain: { points: 6, newest_age_s: 28000, gaps_7d: 1 } },
					{ at: iso(26), plan: "p-mockrst002", outcome: "failed", step: "boot", approval: "owner", rpo_s: 27000, import_s: 820, boot_s: null, shutdown_s: null, rto_s: null, throughput_gib_min: 2.2, screenshot: false, chain: null }] },
			{ vm: "wide-01 <b>x</b>", uuid: "00000013-0000-4000-8000-000000000013", last_ok_at: null, age_days: null, rpo_s: null, rto_s: null, proof: "none", last_run: null, runs: [] },
		],
		leftovers: [{ uuid: "00000099-0000-4000-8000-000000000099", source: "db-01", since: iso(26), power_state: "Halted", contained: false, recorded: true }] },
	backups: { jobs: [{ kind: "vm", name: "nightly-vms", mode: "delta" }, { kind: "metadata", name: "pool-metadata", mode: null }], recent_runs: [{ status: "success", job: "nightly-vms", started: iso(20), minutes: 41 }, { status: "success", job: "pool-metadata", started: iso(21), minutes: 1 }, { status: "failure", job: "nightly-vms", started: iso(44), minutes: 12 }] },
	log: { file: "LOG.md", entries: LOG.slice().reverse() },
	watch: { status: { autopilot: { ok: true, summary: "4 VMs kept running", last: iso(0.02), next: iso(-0.02) }, backups: { ok: true, summary: "2 jobs ok", last: iso(5), next: iso(-19) }, guard: { ok: false, summary: "sbx-alpha-03 contained", last: iso(0.01), next: iso(-0.01) }, health: { ok: true, summary: "11/11", last: iso(0.5), next: iso(-0.5) }, inventory: { ok: true, summary: "observe mode: 4 findings", last: iso(0.4), next: iso(-0.1) }, logs: { ok: true, summary: "no new kinds", last: iso(0.7), next: iso(-0.3) }, firmware: { ok: true, pending: true, summary: "no firmware check has completed yet", last: iso(0.2), next: iso(-5.8) } }, items: WATCH_ITEMS, incidents: INCIDENTS },
	// `digest` (W0.3): the broker's planDigest of the plan's content, shown on the card (first 8 hex); a placeholder here.
	approvals: { pending: PLANS.filter((p) => p.status === "pending").map((p) => ({ ...p, key: "agent-ops-41", expires: new Date(NOW + 38 * 60_000).toISOString(), resolved: { vm: p.vm, uuid: MOCK_VMS.find((v) => v.name === p.vm).uuid, power_state: "Running" }, digest: "5e0d2c7a" + "41b9".repeat(14) })),
		// 12 decisions: the broker lists the 10 newest only, and a running host plan must still show (a power-off can wait days).
		recent: [...PLANS.filter((p) => p.status !== "pending"), ...Array.from({ length: 7 }, (_, i) => ({ id: `p-8a0${i}`, verb: "snapshot_create", status: "done", summary: `Snapshot web-0${i + 1} before patching.`, created: iso(10 + i), finished: iso(9.9 + i), vm: "web-02" }))]
			.map((p) => ({ ...p, decision: { at: p.finished } })).slice(0, 10),
		// Executing host plans, created EARLIER than every decision above. The job output holds markup on purpose: it must stay text.
		running: HOST_RUNNING },
	conversations: { ops: 41, "lab-03-setup": 7, triage: 12 },
	// Phase 10 stage 3: one open delegated window (placeholder names), so the console's window card and Revoke are exercised.
	delegations: [{ id: "w-mock0001", plan: "p-mockwindow01", conversation: "lab-03-setup", vms: [{ name: "web-01", uuid: "00000000-0000-4000-8000-000000000001" }],
		start: new Date(NOW - 20 * 60_000).toISOString(), end: new Date(NOW + 100 * 60_000).toISOString(), note: "toolchain set-up", approved_by: "owner passkey", snapshots: [] }],
};
export const MOCK_TRANSCRIPT = [
	{ id: 1, role: "user", text: "Which VMs still need security updates, and is anything waiting on a reboot?" },
	{ id: 2, role: "assistant", text: "", tool_calls: [{ name: "vm_inventory", arguments: {} }] },
	{ id: 3, role: "toolResult", tool: "vm_inventory", text: JSON.stringify({ summary: MOCK_INVENTORY.summary }) },
	{ id: 4, role: "assistant", text: "From the inventory collected 1 h ago:\n\n| VM | security | reboot |\n|---|---|---|\n| web-02 | 3 | no |\n| mail-01 | 5 | no |\n| win-app-01 | 2 | no |\n| db-02 | 1 | no |\n| db-01 | 0 | **yes** (kernel behind) |\n| win-dc-01 | 0 | **yes** |\n\n**mail-01** also failed this month's patch run (`dnf` conflict on postfix). I can ask to reboot **db-01**: that needs your Touch ID." },
	{ id: 5, role: "user", text: "Yes, reboot db-01." },
	{ id: 6, role: "assistant", text: "Plan p-7f31aa00bb is waiting for your approval above.", tool_calls: [{ name: "vm_clean_reboot", arguments: { name: "db-01" } }] },
	// A compaction summary as pi-durable stores it (kind pi.compaction, role user, the summary wrapped in a fixed prefix
	// and <summary> tags). The console shows it as a markdown block, not as the owner's own message. The <img> line checks
	// that markdown is rendered from escaped text only (it must appear as text, never as an element).
	{ id: 7, kind: "pi.compaction", role: "user", text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\n- Patch **db-01** and check `web-02`\n\n## Progress\n### Done\n- [x] Rebooted db-01 (approved with Touch ID)\n- [ ] Re-read the inventory\n\n> waiting for the 6-hourly collection\n\n<img src=x onerror=alert(1)>\n</summary>" },
];

/** Atlas phase 2 Task 8: the "long-run" conversation, 450 entries (ids 1..450), so the console's long-conversation paths
 *  can be exercised: the stream opens on the newest 200 with a "gap" event, and older pages come from
 *  GET …/entries?before=. Built deterministically (no clock, no random), in rounds of four entries: the owner's question,
 *  the agent's tool call, the tool's result and the agent's answer; the last round is cut short at 450. Invented guest
 *  names from the fleet fixture only, and no addresses at all. */
export const MOCK_LONG_RUN = (() => {
	const vms = ["web-01", "db-01", "mail-01", "cache-01", "dns-01", "web-02", "db-02"];
	const asks = [
		["vm_inventory", (vm) => `Is ${vm} up to date with its security updates?`, (vm, n) => `${vm} has ${n % 4} security update${n % 4 === 1 ? "" : "s"} pending and does not need a reboot.`],
		["vm_get", (vm) => `What state is ${vm} in right now?`, (vm) => `${vm} is running; its guest agent answered a minute ago.`],
		["metrics_query", (vm) => `Has ${vm}'s CPU load changed over the last six hours?`, (vm, n) => `${vm} averaged ${10 + (n % 30)} % CPU over the last six hours, with no stretch out of the ordinary.`],
		["vm_availability", (vm) => `How available has ${vm} been this week?`, (vm, n) => `${vm} was up ${(99 + (n % 10) / 10).toFixed(1)} % of the week; the only outage was planned (the monthly patch run).`],
	];
	const out = [];
	for (let round = 0; out.length < 450; round++) {
		const vm = vms[round % vms.length], [tool, q, a] = asks[round % asks.length];
		const steps = [
			{ role: "user", text: `${q(vm)} (question ${round + 1})` },
			{ role: "assistant", text: "", tool_calls: [{ name: tool, arguments: { name: vm } }] },
			{ role: "toolResult", tool, text: JSON.stringify({ vm, round: round + 1, ok: true }) },
			{ role: "assistant", text: a(vm, round) },
		];
		for (const s of steps) if (out.length < 450) out.push({ id: out.length + 1, ...s });
	}
	return out;
})();

/** The usual live case between fresh dom0 reads: no tempC on this tick, the last real ssacli sample (52 C) taken 3 minutes
 *  ago in ctrl_last, which the panel shows with its age. */
export function mockHardwareBetween() {
	const h = structuredClone(MOCK_MISC.hardware);
	h.readings.ctrl.tempC = null;
	h.ctrl_last = { tempC: 52, at: new Date(Date.now() - 3 * 60_000).toISOString() };
	return h;
}

/** The critical variant of the hardware fixture: the controller at 82 C (past its 80 C limit), an overheat action under way
 *  and a critical finding, so the console shows its alert style. */
export function mockHardwareCritical() {
	const h = structuredClone(MOCK_MISC.hardware);
	h.readings.ctrl.tempC = 82;
	h.findings = [{ key: "temp:ctrl", level: "critical", text: "RAID controller at 82 C (limits 65/75/80 C)" }, ...h.findings];
	h.a1 = { at: iso(0.05), stopped: ["vm-uuid-0001"], phase: "shutting" };
	h.vm_names = { "vm-uuid-0001": "web-01" };
	return h;
}

// Wave 1.1: the metrics store's series names for two placeholder VMs (uuid-keyed, as the broker keys them) and the hardware set.
// The second VM's name carries markup, which the picker and the legend must show as plain text.
// The third VM ("wide-01") is answered with a THIRD unit (net_rx_bps beside cpu and memory), to show the two-unit note.
export const MOCK_METRIC_UUIDS = ["00000011-0000-4000-8000-000000000011", "00000012-0000-4000-8000-000000000012", "00000013-0000-4000-8000-000000000013"];
export const MOCK_METRIC_VM_NAMES = ["web-01", "db-01 <i>x</i>", "wide-01"];
export const MOCK_METRIC_NAMES = [
	"hw.inlet", "hw.cpu1", "hw.cpu2", "hw.ctrl", "hw.ctrl.slot", "hw.pcizone.max", "hw.psu.watts", ...[1, 2, 3, 4, 5, 6].map((n) => `hw.fan.${n}`),
	...MOCK_METRIC_UUIDS.flatMap((u) => ["cpu", "mem_used_mib", "disk_read_bps", "disk_write_bps", "net_rx_bps", "net_tx_bps"].map((m) => `vm.${u}.${m}`)),
];

// ---- VM history and availability (roadmap 2.5 / 2.6): GET /v1/availability, /outages, /arc-gaps ---------------------
// Shaped as the broker's availability-wire.ts answers them. Placeholder VMs only. web-01 has an OPEN unplanned outage
// (badge "down N min, unplanned") and three recorded outages, one re-classed by the owner and one whose cause ref carries
// markup (it must stay text); db-01 is back after a planned outage (the "back since" badge); web-02 has no outage; the
// sandboxes are not in the answer (the broker leaves them out), so their column reads "—".
const AV_MIN = 60_000;
const avUuid = (name) => MOCK_VMS.find((v) => v.name === name)?.uuid;
const AV_OUTAGES = () => {
	const t = Date.now();
	const o = (id, name, startMin, endMin, cause, over = {}) => ({ id, uuid: avUuid(name), name, start: t - startMin * AV_MIN, end: endMin === null ? null : t - endMin * AV_MIN, startExact: true, endExact: endMin !== null,
		endKind: endMin === null ? null : "started", notWatchedMs: 0, cause, source: "live", mark: null, ...over });
	return [
		o(7, "web-01", 12, null, { cls: "unplanned", kind: "autopilot", ref: "restart web-01", text: "restarted by the autopilot after it stopped answering" }),
		o(6, "web-01", 3 * 24 * 60 + 30, 3 * 24 * 60, { cls: "unexplained", kind: "none", ref: "", text: "no plan, lock or patch run covers it" },
			{ mark: { cls: "planned", why: "owner rebooted it for a kernel test <i>by hand</i>", at: t - 2 * 24 * 60 * AV_MIN } }),
		o(5, "web-01", 5 * 24 * 60 + 8, 5 * 24 * 60, { cls: "planned", kind: "plan", ref: "p-<b>mock</b>0001", text: "plan p-<b>mock</b>0001: clean reboot" }),
		o(4, "db-01", 95, 90, { cls: "planned", kind: "patch", ref: "patch-2026-12", text: "monthly patch run" }),
		o(3, "web-02", 20 * 24 * 60 + 15, 20 * 24 * 60, { cls: "unplanned", kind: "host-restart", ref: "host", text: "the host restarted" }, { source: "backfill", startExact: false, endExact: false }),
	];
};
const avFigures = (name, days, variant = "ok") => {
	const down = { planned: 0, unplanned: 0, unexplained: 0 };
	let up = 100;
	// Variant "low" (final review M3): two VMs at the same 98.2 %, one down for planned work only (its cell stays ink), one
	// for unplanned time (its cell turns the error colour).
	if (variant === "low" && name === "db-01") return { uuid: avUuid(name), days, upPct: 98.2, downMs: { ...down, planned: 181 * AV_MIN }, notWatchedMs: 0, haltedSince: null };
	if (variant === "low" && name === "web-01") return { uuid: avUuid(name), days, upPct: 98.2, downMs: { ...down, unplanned: 181 * AV_MIN }, notWatchedMs: 0, haltedSince: null };
	if (name === "web-01") { down.unplanned = 12 * AV_MIN; down.planned = 8 * AV_MIN; up = days === 7 ? 99.87 : 99.71; }
	if (name === "db-01") { down.planned = 5 * AV_MIN; up = 99.95; }
	return { uuid: avUuid(name), days, upPct: up, downMs: down, notWatchedMs: 0, haltedSince: null };
};
/** GET /api/view/availability?vm=&days= */
export function mockAvailability(vm, days = 7, variant = "ok") {
	const outs = AV_OUTAGES();
	const vms = MOCK_VMS.filter((v) => !v.tags.includes("sandbox") && (!vm || v.name === vm || v.uuid === vm)).map((v) => {
		const mine = outs.filter((o) => o.uuid === v.uuid && Date.now() - o.start <= days * 86400_000);
		const open = mine.find((o) => o.end === null) ?? null, last = mine.find((o) => o.end !== null) ?? null;
		const cls = (o) => o.mark?.cls ?? o.cause.cls;
		const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
		const badge = open ? `down ${Math.round((Date.now() - open.start) / AV_MIN)} min, ${cls(open)}`
			: last && Date.now() - last.end <= 3 * 3600_000 ? `back since ${hhmm(last.end)}, down ${Math.round((last.end - last.start) / AV_MIN)} min, ${cls(last)}` : null;
		return { uuid: v.uuid, name: v.name, figures: avFigures(v.name, days, variant), open, last, badge };
	});
	return { vms };
}
/** GET /api/view/outages?vm=&from=&to= : newest first. */
export function mockOutages(vm) {
	const uuid = vm ? MOCK_VMS.find((v) => v.name === vm || v.uuid === vm)?.uuid : null;
	return { outages: AV_OUTAGES().filter((o) => !uuid || o.uuid === uuid) };
}
/** GET /api/view/arc-gaps?format=&from=&to= : rows, or {format:"csv", csv}. One cause carries markup (it must stay text). */
export function mockArcGaps(format) {
	const iso0 = (h) => new Date(Date.now() - h * 3600_000).toISOString();
	const rows = [
		{ vm: "web-01", uuid: avUuid("web-01"), from: iso0(72), to: iso0(71.5), minutes: 30, cls: "planned", cause: "owner rebooted it for a kernel test", source: "outage" },
		{ vm: "db-01", uuid: avUuid("db-01"), from: iso0(40), to: iso0(30), minutes: 600, cls: "unexplained", cause: "Arc agent not Connected (Expired x2); bounds are the inventory reads around it <b>x</b>", source: "arc-disconnected" },
		{ vm: "web-02", uuid: avUuid("web-02"), from: iso0(5), to: "", minutes: 300, cls: "unexplained", cause: "Arc agent not Connected (Disconnected x3); bounds are the inventory reads around it", source: "arc-disconnected" },
	];
	if (format !== "csv") return { rows };
	const head = "vm,uuid,from,to,minutes,cls,cause,source";
	const q = (s) => (/[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
	return { format: "csv", csv: [head, ...rows.map((r) => [r.vm, r.uuid, r.from, r.to, r.minutes, r.cls, r.cause, r.source].map((x) => q(String(x))).join(","))].join("\n") + "\n" };
}

// ---- Digest tab (roadmap 2.4 + 2.8, Task 5): the agent's /api/view/digest answers (src/digest-view.ts digestConsoleView), a
// stored daily (two in the picker), a stored weekly, the live "since" view, and /v1/capacity for the capacity tables.
// Fixed windows (Saturday 12 Dec 2026 09:00 London = 09:00Z); placeholder names only. One line carries markup and a script
// attribute to prove it stays text; the unusual section uses Task 6b's { text, mark } line shape; serious is null ("unknown").
const DG_T = Date.UTC(2026, 11, 12, 9, 0), DG_DAY = 86_400_000;
const dgIso = (ms) => new Date(ms).toISOString();
const dgLocal = (ms) => dgIso(ms).slice(0, 16).replace("T", " ").replace(/-/g, "."); // London is on GMT in December
const dgSections = (kind) => [
	{ key: "incidents", label: "Incidents", lines: [{ text: "Incident r-mio0a1b20 on lab-a and lab-b: closed after 22 minutes." }, { text: "Incident r-mio0b2c30 on the host: still open after 41 minutes <img src=x onerror=\"window.__xss=1\">." }] },
	{ key: "changes", label: "Changes", lines: [{ text: "Plan p-abcdefghij vm_clean_reboot lab-a succeeded (owner)." }, { text: "Autopilot: start web-02." }], note: "plans before 11 Dec 10:00 not kept" },
	{ key: "waiting", label: "Waiting for you", lines: [{ text: "Plan p-mock000001 (vm_snapshot) waits for your Touch ID", ...dgMark(kind, "new") }, { text: "Duties not ok now: backups", ...dgMark(kind, "open") },
		...(kind === "since" ? [] : [{ text: "Plan p-mock000000 (vm_start) waits for your Touch ID", mark: "resolved" }])] },
	{ key: "guests", label: "Guests", lines: [{ text: "web-02: 99.2 % up; one unplanned outage, 11 minutes." }, { text: "No outages recorded for the other 6 guests." }] },
	{ key: "backups", label: "Backups", lines: [{ text: "Backup job nightly-vms failed at 02:14.", ...dgMark(kind, "open") }, { text: "Backup job meta-copy: no recent result.", ...dgMark(kind, "new") }, { text: "1 other job fine." }] },
	{ key: "capacity", label: "Capacity", lines: [{ text: "Temperature, mean and highest: inlet 21.4 and 23.0 C; CPU 1 41.2 and 55.0 C." }, { text: "RAM: 96 of 128 GiB configured, 88.5 GiB in use, 39.5 GiB headroom." }, { text: "Power: no meter: iLO reports 0 W." }] },
	{ key: "coming_up", label: "Coming up", lines: [{ text: "Next monthly patch: Wed 16 Dec." }, { text: "Sandbox sbx-alpha-02 expires 14 Dec 18:00." }] },
	// Task 6b: the ambitions' sections (digest-extra.ts wording). Markers on standing items of stored digests only (Ruling N:
	// runway, handled and trends describe the period and carry none; the live view has no previous view to compare with).
	{ key: "unusual", label: "Unusual", lines: [{ text: "web-01 CPU: high, z 4.6, since 12 Dec 03:00 (6 h)", ...dgMark(kind, "new") }, { text: "Inlet temperature: low, z -3.4, since at least 10 Dec 09:00 (48 h or more)", ...dgMark(kind, "open") }] },
	{ key: "runway", label: "Runway", lines: [{ text: "Storage Local storage: full around Wed 3 Feb 2027 at this period's rate." }, { text: "Storage Fast pool: no fill date (not enough history)." },
		{ text: "Room for 5 more VMs of the median size (8 GiB, 2 vCPUs), RAM-bound." }, { text: "Thermal margin 10 C: CPU 1 at 70 C (95th percentile) against a limit of 80 C; 2 C less than over the previous 4 weeks." }] },
	{ key: "handled", label: "Handled without you", lines: [{ text: "Autopilot fixed 2 things on its own (VM starts, reboots, service restarts)." }, { text: "Retried 1 failed job on its own (backup re-runs, patch retries)." },
		{ text: "1 incident report closed with no action from you." }, { text: "1 thing needed you (plans you approved, reports open over 24 hours)." }] },
	...(kind === "weekly" ? [{ key: "trends", label: "Trends", lines: [{ text: "Incidents a week (12 weeks, oldest first): -, -, -, -, -, -, -, -, 1, 0, 3, 2." }, { text: "Mean time to close, minutes: -, -, -, -, -, -, -, -, 40, -, 22, 31." },
		{ text: "Known-pattern share, %: -, -, -, -, -, -, -, -, 0, -, 33, 50." }, { text: "Unplanned downtime over 12 weeks: web-02 83 min, db-01 12 min." }] }] : []),
	{ key: "decisions", label: "Decisions due", lines: [{ text: "Overdue (was due Thu 10 Dec): Choose the NAS model [d-mock0001]", ...dgMark(kind, "open") }, { text: "Due Tue 15 Dec: Hardware act-mode review [d-hwactmode]", ...dgMark(kind, "open") }], note: "1 later decision not listed" },
];
/** A line's marker on a stored digest; the live view is never marked (there is no previous live view to compare with). */
const dgMark = (kind, mark) => (kind === "since" ? {} : { mark });
/** The numbers behind the unusual lines (digest-view.ts `unusual`): one VM series, one hardware series cut by the look-back. */
const dgUnusual = () => [{ series: `vm.${MOCK_METRIC_UUIDS[0]}.cpu`, label: "web-01 CPU", z: 4.6, since: dgIso(DG_T - 6 * 3600_000), direction: "up", hours: 6, since_clamped: false },
	{ series: "hw.inlet", label: "Inlet temperature", z: -3.4, since: dgIso(DG_T - 48 * 3600_000), direction: "down", hours: 48, since_clamped: true }];
/** The numbers behind the weekly trends (digest-view.ts `trends`): 12 weeks, the first eight before the records begin (null). */
const dgTrends = (to) => ({ weeks: Array.from({ length: 12 }, (_, i) => ({ from: dgIso(to - (12 - i) * 7 * DG_DAY), to: dgIso(to - (11 - i) * 7 * DG_DAY),
	incidents: [null, null, null, null, null, null, null, null, 1, 0, 3, 2][i], mttc_min: [null, null, null, null, null, null, null, null, 40, null, 22, 31][i], known_pct: [null, null, null, null, null, null, null, null, 0, null, 33, 50][i] })),
	vms: [{ vm: "web-02", minutes: [null, null, null, null, null, null, null, null, 0, 71, 0, 12] }, { vm: "db-01", minutes: [null, null, null, null, null, null, null, null, 12, 0, 0, 0] }] });
/** The capacity figures a stored digest carries (digest-wire.ts capacity_raw): as /v1/capacity answered at build time. Used
 *  1,100 GiB then, where the live answer below says 1,210.5 GiB now: the ui-test proves a stored digest draws its own. */
const dgStoredCapacity = (from, to) => { const c = MOCK_DIGEST_CAPACITY(from, to); c.storage[0] = { ...c.storage[0], used_gib: 1100, used_pct: 31.4 }; return c; };
const dgView = (kind, id, from, to, label, extra = {}) => ({ mode: "on", kind, id, label, window: { from: dgIso(from), to: dgIso(to), local_from: dgLocal(from), local_to: dgLocal(to) },
	built: kind === "since" ? dgIso(to) : dgIso(to + 4 * 60_000), headline: { incidents_opened: 2, incidents_closed: 1, serious: null, approvals_waiting: 1, due_soon: 2 },
	spoken: `${kind === "weekly" ? "This week" : kind === "daily" ? "Since yesterday" : "Since you last looked"}: two incidents, one still open; one approval waiting; one backup job failed; storage fine for thirty days.`,
	sections: dgSections(kind), capacity: kind === "since" ? null : dgStoredCapacity(from, to), unusual: dgUnusual(), trends: kind === "weekly" ? dgTrends(to) : null,
	...(kind === "since" ? { start_here: ["Plan p-mock000001 (vm_snapshot) waits for your Touch ID", "Overdue (was due Thu 10 Dec): Choose the NAS model [d-mock0001]", "Unusual: web-01 CPU: high, z 4.6, since 12 Dec 03:00 (6 h)"] } : {}), summary: kind === "since" ? null : { lines: ["Two incidents: one closed, one still open on the host.", "Backup job nightly-vms failed; nightly-meta succeeded."], dropped: { count: 1, reasons: ["named a number the facts do not hold"] } }, ...extra });
export const MOCK_DIGEST = {
	daily: { "2026-12-12": dgView("daily", "2026-12-12", DG_T - DG_DAY, DG_T, "day to 2026.12.12 09:00"), "2026-12-11": dgView("daily", "2026-12-11", DG_T - 2 * DG_DAY, DG_T - DG_DAY, "day to 2026.12.11 09:00", { headline: { incidents_opened: 0, incidents_closed: 0, serious: 0, approvals_waiting: 0, due_soon: 1 }, capacity: null }) },
	weekly: { "2026-W51": dgView("weekly", "2026-W51", DG_T + 2 * DG_DAY - 7 * DG_DAY, DG_T + 2 * DG_DAY, "week to Monday 2026.12.14") },
	list: { daily: [{ id: "2026-12-12", label: "day to 2026.12.12 09:00" }, { id: "2026-12-11", label: "day to 2026.12.11 09:00" }], weekly: [{ id: "2026-W51", label: "week to Monday 2026.12.14" }] },
	/** The live view from `from` (epoch ms) to the fixed end; `note` when the agent changed the window. */
	since: (from, note) => dgView("since", null, from, DG_T, `since ${dgLocal(from)}`, note ? { note } : {}),
	defaultFrom: DG_T - DG_DAY,
	capacity: (from, to) => MOCK_DIGEST_CAPACITY(from, to),
};
/** /v1/capacity for any window (broker capacity.ts shape): growth in bytes a day; one repository without enough history. */
function MOCK_DIGEST_CAPACITY(from, to) {
	return { version: 1, from, to,
		temperature: { inlet: { min: 20.1, max: 23.0, mean: 21.4, prev_mean: 21.0, change: 0.4 }, cpu1: { min: 34.0, max: 55.0, mean: 41.2, prev_mean: null, change: null, note: "no earlier data" },
			cpu2: { min: 33.5, max: 52.5, mean: 40.6, prev_mean: 40.9, change: -0.3 }, ctrl: { min: 48.0, max: 61.0, mean: 53.3, prev_mean: 52.0, change: 1.3 } },
		ram: { total_gib: 128, configured_gib: 96, measured_gib: 88.5, headroom_gib: 39.5 },
		vcpu: { host_threads: 32, vm_vcpus: 44, ratio: 1.4, cpu_p95: 23.5 },
		storage: [{ name: "Local storage", uuid: "00000021-0000-4000-8000-000000000021", size_gib: 3500, used_gib: 1210.5, used_pct: 34.6, allocated_gib: 2400, forecast: { growth_per_day: 2.5 * 1024 ** 3, days_to_full: 915.8 } },
			{ name: "ISO <b>library</b>", uuid: "00000022-0000-4000-8000-000000000022", size_gib: 200, used_gib: 41, used_pct: 20.5, allocated_gib: null, forecast: { growth_per_day: null, days_to_full: null, note: "not enough history" } }],
		watts: { meter: null, why: "no meter: iLO reports 0 W" } };
}

// ---- Roadmap 2.2 (host_bios): the agent's /api/view/bios (ui.ts consoleBios: bios-view.ts facts) --------------------------
// Placeholder plan ids only. Three experiments by plan and the two hand runs of the seed: a backed-out OptimalCooling run
// yesterday (controller 62 -> 71 C in 7 minutes, so the rule tripped on two readings at or over 70), a kept OptimalCooling run
// three days ago (a full 30-minute watch, quieter, within limits), a failed MaxCooling run with no report, the hand
// restore and the hand trial (fans read by hand, nothing else recorded). `running` is a watch 12 minutes in.
const SAMPLING = "Watch figures come from the job's own readings every 30 s; the before and 7-day figures come from the stored series, sampled more sparsely (the controller about every 5 min), so their peaks are not like for like.";
const S = (hoursAgo) => Math.round((NOW - hoursAgo * 3600_000) / 1000);
function biosRun(plan, hoursAgo, n, ctrl, slot, o = {}) {
	const started = S(hoursAgo), first = started + 20 * 60; // the host cycle takes about 20 minutes
	const readings = Array.from({ length: n }, (_, i) => [first + i * 30, ctrl(i), slot(i)]);
	const wFrom = first * 1000, wTo = (first + (n - 1) * 30) * 1000, len = Math.max(wTo - wFrom, 10 * 60_000);
	const peak = (k) => Math.max(...readings.map((r) => r[k])), mean = (k) => Math.round((readings.reduce((a, r) => a + r[k], 0) / n) * 100) / 100;
	const fans = (v) => Object.fromEntries([1, 2, 3, 4, 5, 6].map((f) => [`hw.fan.${f}`, v + f]));
	return { plan, by: "plan", setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", started: new Date(started * 1000).toISOString(), ended: new Date((first + n * 30 + 1200) * 1000).toISOString(),
		outcome: "ok", reason: null, quiet_hours_backout: false, restore: false, readings, watched_s: (n - 1) * 30, cycle_s: [1180], fans_pct: null, inlet: null,
		report: { watch: { from: wFrom, to: wTo, ctrl: { peak: peak(1), mean: mean(1) }, slot: { peak: peak(2), mean: mean(2) }, inlet: 22.4, fans: fans(o.fanWatch ?? 24), rise_ctrl: 1.2, rise_slot: 1 },
			before: { from: started * 1000 - len, to: started * 1000, ctrl: { peak: 61, mean: 59.6 }, slot: { peak: 52, mean: 50.8 }, inlet: 22.1, fans: fans(o.fanBefore ?? 34) },
			band7: { from: wFrom - 7 * 86_400_000, to: wFrom - 86_400_000 + len, days: 7, ctrl: { peak: 62, mean: 59.1 }, slot: { peak: 53, mean: 50.2 }, inlet: 21.8, fans: fans(o.fanBefore ?? 34) },
			fan_delta: (o.fanWatch ?? 24) - (o.fanBefore ?? 34), inlet_delta: 0.3, verdict: o.verdict ?? "quieter and within limits", sampling: SAMPLING },
		...o.run };
}
export function mockBios(variant = "ok") {
	const backed = biosRun("p-mockbios0001", 26, 15, (i) => 62 + Math.round(i * 0.65), (i) => 55 + Math.round(i * 0.75), { verdict: "quieter but hotter (ctrl): backed out", fanWatch: 22, run: { outcome: "backed_out", reason: "ctrl" } });
	const kept = biosRun("p-mockbios0002", 74, 61, (i) => 60 + (i % 5 === 0 ? 2 : 1) + Math.round(Math.sin(i / 6) * 1.5), (i) => 52 + Math.round(Math.cos(i / 7)), { fanWatch: 26, fanBefore: 34 });
	const failed = { ...biosRun("p-mockbios0003", 120, 1, () => 60, () => 52), to: "MaxCooling", outcome: "failed", reason: null, readings: [], watched_s: null, report: null };
	const hand = [
		{ plan: "hand-2026-12-10-increased", by: "hand", setting: "ThermalConfig", from: "OptimalCooling", to: "IncreasedCooling", started: "2026-12-10T12:31:00.000Z", ended: "2026-12-10T12:45:00.000Z", outcome: "ok", reason: null,
			quiet_hours_backout: false, restore: true, readings: [], watched_s: null, cycle_s: [], fans_pct: null, inlet: null, report: null },
		{ plan: "hand-2026-12-10-optimal", by: "hand", setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", started: "2026-12-10T12:17:00.000Z", ended: "2026-12-10T12:31:00.000Z", outcome: "backed_out", reason: "ctrl",
			quiet_hours_backout: false, restore: false, readings: [[Date.UTC(2026, 11, 10, 12, 29) / 1000, 67, 64], [Date.UTC(2026, 11, 10, 12, 31) / 1000, 70, 67]], watched_s: 120, cycle_s: [], fans_pct: [11, 8, 6], inlet: null, report: null }];
	const ws = S(0.2);
	const running = variant === "idle" ? null : variant === "cycle"
		? { plan: "p-mockbiosrun1", status: "executing", setting: "ThermalConfig", value: "OptimalCooling", phase: "experiment", watch_started: null, readings_tail: [] }
		: { plan: "p-mockbiosrun1", status: "executing", setting: "ThermalConfig", value: "OptimalCooling", phase: "watch", watch_started: ws, readings_tail: Array.from({ length: 20 }, (_, i) => [ws + 120 + i * 30, 60 + Math.round(i / 5), 52 + Math.round(i / 7)]) };
	return { error: false, active: "IncreasedCooling", pending: "IncreasedCooling", readable: true,
		catalogue: { ThermalConfig: { values: ["OptimalCooling", "IncreasedCooling", "MaxCooling"], backout: { watch_min: 30, ctrl_c: 70, slot_c: 67, consecutive: 2, blind_min: 5 } } },
		running, experiments: [backed, kept, failed, ...hand], budget_ms: 1_200_000, latest_start_today: "before 20:20" };
}

// ---- Roadmap 3.2: the agent's /api/view/audit?verify=1 (ui.ts consoleAudit: audit-view.ts facts) ------------------------------
// Placeholder plan ids and hashes only. Eight records, newest first: an owner passkey approval, a refused one (approved, then
// refused at run time: nothing ran), a policy sandbox, a late record, an unproven one (approved before the trail began), an
// expired card, a gap and the genesis record. A summary carries markup on purpose: it must stay text. Variants: "ok", "fail"
// (the broker's check names a failing seq), "nokey" (no audit key: nothing appended), "error" (the broker could not give it),
// "missing" (an older agent: 404), "approval" and "integrity" (the two failure kinds, final review I2b; "approval" is now the
// broker before the split), "proof-failed" (one NOT proven and one that cannot be checked) and "key-missing" (approval
// follow-up F1), "retired" (OK, two approvals on retired passkeys, and a retired file the broker could not read: F3).
const AH = (c) => c.repeat(8); // 16 hex: the console view cuts a hash to the anchor's form
const auditRec = (seq, hoursAgo, o) => ({ seq, at: iso(hoursAgo), plan: null, verb: null, outcome: "done", exit: 0, finished_at: iso(hoursAgo), late: false, via: "none", refused: false, rule: null, passkey: null, origin: null, digest: "5e0d2c7a", summary: "", final_line: "", ...o });
export function mockAudit(variant = "ok") {
	if (variant === "nokey") return { error: false, key: false, appending: false, note: "no audit key (BROKER_AUDIT_KEY is not in the Keychain: scripts/audit-key.sh create, with the owner's OK)", notes: [], head: null, count: 0, torn: null, verify: { ok: true, head: null, counts: { records: 0, passkey: 0, policy: 0, none: 0, refused: 0, unproven: 0, late: 0, genesis: 0, gap: 0 }, anchors: 0 }, records: [], approve_at: "http://localhost:8471/approve/" };
	const records = [
		auditRec(41, 0.5, { plan: "p-mockaud0041", verb: "vm_clean_reboot", via: "passkey", passkey: "Zm9vYmFy", origin: "http://localhost:8471", summary: "Reboot db-01 to finish the kernel update.", final_line: "REBOOT_OK db-01 new boot id" }),
		auditRec(40, 2, { plan: "p-mockaud0040", verb: "vm_exec", outcome: "denied", exit: null, via: "passkey", refused: true, passkey: "Zm9vYmFy", origin: "http://localhost:8470", summary: "Run a command in dev-01 <b>planted</b>." }),
		auditRec(39, 3, { plan: "p-mockaud0039", verb: "sandbox_create", via: "policy", rule_id: "sandbox-quota", rule: "within the owner's quota", summary: "Create sbx-alpha-04 (profile dev)." }),
		auditRec(38, 5, { plan: "p-mockaud0038", verb: "snapshot_create", late: true, via: "passkey", passkey: "Zm9vYmFy", origin: "http://localhost:8470", summary: "Snapshot web-01 before patching." }),
		auditRec(37, 9, { plan: "p-mockaud0037", verb: "patch_vm", outcome: "failed", exit: 1, via: "unproven", summary: "Patch dev-01 (dnf upgrade).", final_line: "PATCH_FAILED dev-01 (exit 1)" }),
		auditRec(36, 20, { plan: "p-mockaud0036", verb: "vm_start", outcome: "expired", exit: null, summary: "Start legacy-app-01." }),
		auditRec(35, 30, { outcome: "gap", exit: null, digest: null }),
		// Final review I3: incident memory records (outcome memory, no plan): a Claude Code write (admin token) and an owner's
		// batch (Touch ID on the broker page), each with the light view's memory facts.
		auditRec(34, 40, { verb: "memory", outcome: "memory", exit: null, via: "claude-code", summary: "memory: m3 written by Claude Code", memory: { author: "claude-code", first: "m3", last: "m3", count: 1 } }),
		auditRec(33, 50, { verb: "memory", outcome: "memory", exit: null, via: "passkey", passkey: "Zm9vYmFy", origin: "http://localhost:8471", summary: "memory: m1-m2 written by the owner (Touch ID)", memory: { author: "owner", first: "m1", last: "m2", count: 2 } }),
		auditRec(0, 200, { outcome: "genesis", exit: null, digest: null }),
	];
	// "approval" and "integrity" (final review I2b): the broker's failure kinds, as audit-view.ts reads them.
	const verify = variant === "fail" ? { ok: false, seq: 38, why: "the owner's passkey signature does not verify for this plan's digest" }
		: variant === "approval" ? { ok: false, kind: "approval", seq: 38, why: "the approving passkey is not registered and not in the retired file", approval_failures: { count: 2, seqs: [38, 41] } }
		: variant === "integrity" ? { ok: false, kind: "integrity", seq: 40, why: "prev is not the previous record's hash", approval_failures: { count: 1, seqs: [38] } }
		: variant === "proof-failed" ? { ok: false, kind: "proof-failed", seq: 41, why: "the approval's purpose is not approve:<plan>:<digest> of this record (a swapped or moved approval)", approval_failures: { count: 2, seqs: [38, 41], key_missing: 1, proof_failed: 1 } }
		: variant === "key-missing" ? { ok: false, kind: "key-missing", seq: 38, why: "the approving passkey is not registered and not in the retired file", approval_failures: { count: 1, seqs: [38], key_missing: 1, proof_failed: 0 } }
		: variant === "retired" ? { ok: true, head: { seq: 41, hash: AH("9c") }, counts: { records: 42, passkey: 19, policy: 15, none: 4, refused: 1, unproven: 1, late: 1, genesis: 1, gap: 1, retired: 2 }, anchors: 12, retired_error: "the retired passkey file (passkeys-retired.json) is unreadable or damaged" }
		: { ok: true, head: { seq: 41, hash: AH("9c") }, counts: { records: 42, passkey: 19, policy: 15, none: 4, refused: 1, unproven: 1, late: 1, genesis: 1, gap: 1, memory: 2, memory_owner: 1, claude_code: 1 }, anchors: 12, memory_file: "checked" };
	return { error: false, key: true, appending: true, note: null, notes: ["late replay at start: 1 record(s) for plans that ended without one"], head: { seq: 41, hash: AH("9c") }, count: 42, torn: null, verify, records, approve_at: "http://localhost:8471/approve/" };
}

/** Roadmap 3.3: the Memory tab's fixture, as the agent's /api/view/memory serves it (ui.ts consoleMemory: entries newest first,
 *  drafts as a count, the broker page). Placeholder names and RFC 5737 thinking only. "empty": no entries, no drafts. Entry m2's
 *  cause carries markup to prove it stays text. */
/** Final review I4: an entry's chain as the agent's /api/view/memory?history=<id> serves it (ui.ts: memory-view.ts
 *  memoryHistoryFacts), oldest first. m1/m4: the owner's entry and the owner's supersede of it. m5/m6: a Claude Code entry
 *  retracted by Claude Code (not current: reached only from a citation), its reason carrying markup to prove it stays text.
 *  Any other id: no history. Placeholder text only. */
export function mockMemoryHistory(id) {
	const day = (h) => new Date(Date.now() - h * 3600_000).toISOString();
	const row = (o) => ({ target: null, reason: "", cause: "", fix: "", ...o, date: o.at.slice(0, 10) });
	if (id === "m1" || id === "m4") return { error: false, history: [
		row({ id: "m1", kind: "entry", author: "owner", at: day(90), title: "Controller reads hot after a flash", cause: "The controller sensor reads high after a flash.", fix: "Wait." }),
		row({ id: "m4", kind: "supersede", target: "m1", author: "owner", at: day(3), title: "Controller reads hot after a firmware flash", reason: "the slot sensor is the one to trust", cause: "The controller's own sensor reads about 8 C above the slot sensor.", fix: "Wait an hour." })] };
	if (id === "m5" || id === "m6") return { error: false, history: [
		row({ id: "m5", kind: "entry", author: "claude-code", at: day(20), title: "Backup job slow on Sundays", cause: "The weekly full run overlaps the scrub.", fix: "Move the scrub." }),
		row({ id: "m6", kind: "retract", target: "m5", author: "claude-code", at: day(2), title: "Backup job slow on Sundays", reason: "proved wrong <b>not markup</b>: the scrub was not running" })] };
	return { error: false, history: [] };
}
export function mockMemory(variant = "ok") {
	if (variant === "empty") return { entries: [], drafts_open: 0, error: false, approve_at: "http://localhost:8471/approve/memory" };
	const day = (h) => new Date(Date.now() - h * 3600_000).toISOString();
	const entries = [
		{ id: "m4", kind: "supersede", target: "m1", author: "owner", at: day(3), date: day(3).slice(0, 10),
			match: { fingerprints: ["0123456789abcdef"], duty: "hardware", pattern: "controller * C", subject: "host" },
			title: "Controller reads hot after a firmware flash", cause: "The controller's own sensor reads about 8 C above the slot sensor for an hour after a flash; the slot sensor is the one to trust.",
			fix: "None needed: wait an hour and compare with the slot sensor before acting.", plans: ["p-mockfw0001"], refs: ["2026-12-10 16:40"],
			// RSI R1 Task 5: the newest lesson-trial verdict (the broker's word and night).
			trial: { verdict: "helps", night: "2026-12-16", origin_unknown: false } },
		{ id: "m3", kind: "entry", target: null, author: "claude-code", at: day(30), date: day(30).slice(0, 10),
			match: { fingerprints: [], duty: "logs", pattern: "authorized principal", subject: "gw-01" },
			title: "Gateway sshd principal lines paired with a jump login", cause: "Each jump login writes one principal line before the certificate is accepted; routine.",
			fix: "None: the log sweep treats paired lines as routine.", plans: [], refs: ["commit abc1234"] },
		{ id: "m2", kind: "entry", target: null, author: "owner", at: day(60), date: day(60).slice(0, 10),
			match: { fingerprints: ["fedcba9876543210"], duty: null, pattern: null, subject: null },
			title: "XO reports managementAgentDetected false", cause: "A stale XO reading <b>not markup</b> after a guest tools update; the guest is fine.",
			fix: "Restart the guest tools service, or wait for the next XO poll.", plans: ["p-mockxo0002"], refs: [],
			// Roadmap 3.3 Task 5: the computed figures (ui.ts consoleMemory, from memory-insight.ts): a fix that may not hold and a
			// contradiction in one report.
			insight: { verdict: "may-not-hold", before14d: 9, since: 3, fixed_at: day(200), words: "fix check (computed from the kept reports): fired 3 times since the fix (2026-12-01), 9 in the 14 days before the fix (2026-12-01): the fix may not hold",
				obsolete: false, contradicted_in: ["rep-mock-0007"], cited_in: 2, supersede_filed: true } },
	];
	// RSI R1 Task 5: one entry suspended by the broker's trial rule (its own group in the tab), with an origin-unknown floor.
	const suspended = [{ id: "m7", kind: "entry", target: null, author: "claude-code", at: day(12), date: day(12).slice(0, 10),
		match: { fingerprints: [], duty: "health", pattern: "web-01 disk * full", subject: null }, title: "Disk alerts on web-01 are log growth <b>not markup</b>",
		cause: "The access log grows overnight.", fix: "Rotate the log.", plans: [], refs: [], trial: { verdict: "floor", night: "2026-12-16", origin_unknown: true } }];
	return { entries, suspended, drafts_open: 2, error: false, approve_at: "http://localhost:8471/approve/memory", insight_at: day(0.2) };
}

// ---- Explain this (roadmap 3.6, Task 6): kept answers as the agent's /api/explain routes give them -----------------------
// web-dev/mock-api.js serves these. Feed answers are keyed by the item's TEXT here (mock-api computes the feed: key from the
// item, as the agent does); stretches and rises by their key. Placeholder text only. The guard alert's answer carries markup
// and a markdown link in its cause and evidence: the console must show them as literal text (no element, no script).
const hmOf = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const exBase = (o) => ({ snapshot: {}, verdict: null, cause: "", evidence: [], memory_cited: [], flags: [], model: "mock", prompt_version: "explain-1", asks: [], ...o });
export const MOCK_EXPLAIN = {
	byText: {
		"sbx-alpha-03 probed 14 ports on the backend network; contained (paused)": exBase({ kind: "feed", at: iso(3.05), verdict: "act", conv: "explain-0a1b2c3d4e",
			snapshot: { duty: "guard", level: "alert", fp: "0a1b2c3d4e5f6071", scope: "sbx-alpha-03" },
			cause: "probably a port scanner left running in the sandbox <img src=x onerror=alert(1)> see [the guide](http://example.invalid/x)",
			evidence: [{ text: "14 ports probed in 30 s <img src=x onerror=\"window.__xss=3\"> [click](http://example.invalid/y)", ref: `hw.inlet@${hmOf(NOW - 3.1 * 3600_000)}`, ok: true },
				{ text: "the same drill as last week", ref: "memory m3", ok: true }, { text: "an entry it was never given", ref: "memory m9", ok: false },
				{ text: "the containment plan ran", ref: "plan p-mockexpl0001", ok: true }],
			memory_cited: ["m3"], flags: ["memory_struck:1"], pre: true, pre_at: iso(3.04), next: "Release sbx-alpha-03 once the scanner is removed",
			asks: [{ at: iso(2.9), text: "was anything on the backend reached?", answer: "probably not: no backend VM logged a connection <b>then</b>" }] }),
		"hardware watch ctrl.slot: 66 C, over the watch line (65 C)": exBase({ kind: "feed", at: iso(2.55), verdict: "watch", conv: "explain-5566778899",
			snapshot: { duty: "hardware", level: "info" }, cause: "probably the afternoon load on the backup target", evidence: [{ text: "a memory entry on the slot sensor", ref: "memory m2", ok: true }],
			memory_cited: ["m2"], stale: "a memory entry it cited (m2) has since been superseded" }),
		// No kept answer: queued (2 ahead) until the test says it is ready (window.__mock.explainReady), then this answer.
		"backup job nightly-vms failed: 1 of 6 VMs not backed up": exBase({ kind: "feed", at: iso(1.95), verdict: "watch", conv: "explain-a1a2a3a4a5", queue: true,
			snapshot: { duty: "backups", level: "alert" }, cause: "probably the backup target was full for one VM", evidence: [{ text: "the target's free space fell under 5 %", ref: `hw.inlet@${hmOf(NOW - 2 * 3600_000)}`, ok: true }] }),
	},
	byKey: {
		[`rise:${MOCK_MARKS.riseAt}:trend:ctrl`]: exBase({ kind: "rise", at: iso(1.6), verdict: "nothing", conv: "explain-77aa88bb99",
			snapshot: { at: MOCK_MARKS.riseAt, trend: "trend:ctrl", series: "hw.ctrl.slot" }, cause: "probably the nightly backup's disk load", evidence: [{ text: "the slot sensor rose with the backup", ref: `hw.ctrl.slot@${hmOf(MOCK_MARKS.riseAt)}`, ok: true }] }),
		[`unusual:hw.ctrl.slot:up:${MOCK_MARKS.slot.since}`]: exBase({ kind: "unusual", at: iso(1.2), verdict: "watch", conv: "explain-c0c1c2c3c4",
			snapshot: { series: "hw.ctrl.slot", direction: "up", since: MOCK_MARKS.slot.since, until: MOCK_MARKS.slot.until - 2 * 3600_000 },
			cause: "probably the fans ran slower in the afternoon", evidence: [{ text: "the slot sensor ran 4 C over its usual", ref: `hw.ctrl.slot@${hmOf(MOCK_MARKS.slot.since + 3600_000)}`, ok: true },
				{ text: "the fast rise came first", ref: `marker@${hmOf(MOCK_MARKS.riseAt)}`, ok: true }, { text: "the room was steady", ref: `hw.inlet@${hmOf(MOCK_MARKS.slot.until - 900_000)}`, ok: true }],
			// The inlet reading is cited at slot.until - 15 min (build hour - 1 h 15 min), NOT inside the stretch's first hour:
			// mock-api.js mockMetrics gives hw.inlet a gap over the middle 10 % of the asked window (page time - 3.3 h to - 2.7 h),
			// and "build hour - 2.5 h" fell into it whenever the test reached the chart 12 to 48 minutes past the build's hour, so
			// the chart had no reading to dot and two ui-test checks failed by the clock (final fix wave, fx). - 1 h 15 min stays
			// after the gap's end for up to about 1 h 25 min past the build's hour.
			stale: "the stretch has grown since: explain again" }),
		[`unusual:hw.inlet:down:${MOCK_MARKS.inlet.since}`]: exBase({ kind: "unusual", at: iso(1), verdict: "nothing", conv: "explain-d0d1d2d3d4", queue: true,
			snapshot: { series: "hw.inlet", direction: "down", since: MOCK_MARKS.inlet.since, until: MOCK_MARKS.inlet.until }, cause: "probably the room cooled with the window open" }),
	},
	// The guard answer's "last time" (Status.last): earlier answers of the same fingerprint.
	last: { "sbx-alpha-03 probed 14 ports on the backend network; contained (paused)": [
		{ key: "feed:aaaaaaaaaaaa", at: iso(80), verdict: "act", cause: "probably the same scanner test", rating: "right" },
		{ key: "feed:bbbbbbbbbbbb", at: iso(200), verdict: "nothing", cause: "probably a planned drill", rating: "wrong", rating_note: "it was not planned <i>at all</i>" }] },
	// Unusual runs served with &unusual=1 (Task 1's shape); hw.ctrl is judged but not scored ("not enough history").
	runs: [{ series: "hw.inlet", label: "Inlet", since: MOCK_MARKS.inlet.since, until: MOCK_MARKS.inlet.until, direction: "down", z: -3.6, hours: 2 },
		{ series: "hw.ctrl.slot", label: "Controller slot", since: MOCK_MARKS.slot.since, until: MOCK_MARKS.slot.until, direction: "up", z: 4.2, hours: 2 }],
	scored: ["hw.inlet", "hw.ctrl.slot", "hw.cpu1", "hw.cpu2", "hw.pcizone.max"],
	rise: { at: MOCK_MARKS.riseAt, kind: "trend", label: "controller +11 C in 14 min (peak 71 C)" },
};
