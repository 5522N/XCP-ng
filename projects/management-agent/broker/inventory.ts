// inventory.ts: the VM inventory (PLAN.md phase 9, P9-CONTRACT "Broker"): patch level, kernel, processes, disks,
// listening ports and watched units of every running, non-sandbox guest, collected by the broker every 6 hours and
// once after each monthly patch run, kept in STATE_DIR/inventory/latest.json.
//
// Read-only on the guests, so it takes no operation lock, makes no plan and needs no approval:
//   - each guest runs ONE fixed, argument-free script (INV_DNF / INV_PACMAN / INV_APT for Linux, INV_WINDOWS for
//     PowerShell over the Windows guest's OpenSSH), like guest_diag's GUEST_DIAG. Nothing from a guest, from XO or from
//     remediation.json is ever written into a script: the watched units are resolved here, on the Mac, from the full
//     unit listing the script prints;
//   - each script prints tagged sections ("== <name>") and ends with "== end"; the PURE parsers below turn the text into
//     the contract's InventoryVm (the self-test, inventory-selftest.ts, feeds them captured text with placeholders);
//   - every string that came from a guest goes through `clean` (the broker's scrubCut + printable, with a length cap)
//     per field, after parsing and before it is stored; the HTTP layer scrubs the whole answer again (send()).
// What a read can change on a guest: `dnf check-update` refreshes the dnf metadata cache (accepted in the owner's
// scope), and on RHEL dnf's subscription-manager plugin may also rewrite /etc/yum.repos.d/redhat.repo from the
// system's entitlements while it runs (as any dnf call there does). `apt update` is never run: the Debian count comes
// from the lists already on the guest.
//
// The collector never runs while the monthly patch run holds patch.lock (patching reboots guests): the 5-minute check
// skips and tries again; a manual refresh is refused with 409 and says why.
//
// This file must NOT import broker.ts: that module starts the broker (guard, autopilot, server) at import. Everything
// that touches XO, ssh, the Keychain-backed scrubber or the plan store is injected (InventoryDeps), so the self-test
// and the calibration driver can run it without XO or guests.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRestoreCopy } from "./vmtags.ts";

// ---------------------------------------------------------------------------------------------------
// Types (the contract's JSON shapes)
// ---------------------------------------------------------------------------------------------------
export type Proc = { pid: number; user: string | null; cpu: number; mem: number; etime: string; command: string };
export type Watched = { unit: string; active: string; sub: string; enabled: string | null; since: string | null; restartable: boolean };
export type Monthly = { month: string | null; result: "ok" | "failed" | "retried_ok" | "news_wait" | "not_targeted" | null; detail: string | null };
/** The Azure Arc agent's state: only the three words `azcmagent show` prints for "Agent Status", "absent" (no agent
 *  installed) or "unknown" (anything else, or not read). Guest text never reaches the entry beyond these words. */
export type InventoryArc = "Connected" | "Disconnected" | "Expired" | "absent" | "unknown";
export type Manager = "dnf" | "pacman" | "apt" | "windows-update";
export type InventoryVm = {
	vm: string; uuid: string; kind: "linux" | "windows";
	status: "ok" | "unreachable" | "failed" | "incomplete" | "skipped"; skipped_why?: string; detail?: string;
	collected_at: string | null; stale: boolean;
	policy: "auto" | "no-auto-patch" | "manual" | "sandbox";
	os: { pretty: string | null; kernel_running: string | null; kernel_installed: string | null; kernel_current: boolean | null; build?: string | null };
	patch: {
		manager: Manager | null; pending: number | null; security: number | null; reboot_needed: boolean | null; last_update: string | null;
		pending_list: { name: string; version: string; security: boolean }[]; source_age_h?: number | null; monthly: Monthly;
	};
	uptime_s: number | null; load: [number, number, number] | null; memory: { total_mib: number; available_mib: number } | null;
	disks: { mount: string; size_gib: number; used_pct: number }[];
	processes: { top_cpu: Proc[]; top_mem: Proc[] };
	units: { failed: string[]; watched: Watched[] };
	ports: { proto: "tcp" | "udp"; local: string; process: string | null }[];
	windows?: { reboot_pending: boolean | null; defender_sig_age_days: number | null; last_hotfix: string | null; stopped_auto_services: string[] };
	/** Azure Arc agent status (an entry stored before this field existed has none: read it as "unknown"). */
	arc: InventoryArc;
	last_ok?: InventoryVm;
};
/** One unit's state as the guest reported it (systemd unit, or Windows service), kept per VM so the watched list can be
 *  re-resolved against remediation.json at READ time: a unit the owner adds shows at once, not after the next run. */
export type UnitState = { active: string; sub: string; enabled: string | null; since: string | null };
/** A map keyed by text a guest or XO chose (unit names, VM names): no prototype, so a key such as "__proto__" or
 *  "constructor" is an ordinary entry and never reaches Object.prototype. Read it only through own(). */
export function dict<T>(): Record<string, T> { return Object.create(null) as Record<string, T>; }
/** An own entry of a map, or undefined (never an inherited property such as Object.prototype.constructor). */
export function own<T>(m: Record<string, T> | undefined, k: string): T | undefined { return m && Object.prototype.hasOwnProperty.call(m, k) ? m[k] : undefined; }
/** What is kept per VM in latest.json: the entry as collected, its unit states, and the last good collection. */
export type StoredVm = { entry: InventoryVm; unit_states?: Record<string, UnitState>; last_ok?: { entry: InventoryVm; unit_states?: Record<string, UnitState> } };
export type Store = { version: 1; generated_at: string | null; last_full_start: string | null; vms: Record<string, StoredVm> };
/** The VM fields the inventory needs (a subset of the broker's /v1/vms entries). */
export type InvVmInfo = { name: string; uuid: string; power_state: string; ip: string | null; tags: string[]; distro: string | null };
export type RunResult = { code: number; out: string; err: string; incomplete?: string };
export type Family = "dnf" | "pacman" | "apt" | "windows";

// Limits (the contract's caps, and ours on what a guest can make us hold).
export const PENDING_LIST_MAX = 50;
export const PORTS_MAX = 30;
export const PROCS_MAX = 5;
export const FAILED_MAX = 50;
export const DISKS_MAX = 30;
export const STOPPED_MAX = 50;
export const UNIT_STATES_MAX = 4000;
export const STALE_MS = 7 * 3600_000;
export const EVERY_MS = 6 * 3600_000;
export const CHECK_MS = 5 * 60_000;
export const FIRST_DELAY_MS = 3 * 60_000;
export const REFRESH_GAP_MS = 2 * 60_000;
export const READ_TIMEOUT_MS = 90_000;
/** Processes younger than this are left out of the top lists: the collector's own session (sshd, the login's systemd, bash,
 *  rpm or powershell) lives at most READ_TIMEOUT_MS and would otherwise top the CPU list (ps's %CPU is a lifetime average). */
export const MIN_PROC_AGE_S = 120;
export const SCHEDULE_TEXT = "every 6 h, and after each monthly patch run";

// ---------------------------------------------------------------------------------------------------
// The fixed guest scripts. Bash ones run as `bash -s` through the admin login (guestSshArgs: ops / xoadmin / root);
// S() is `sudo -n` for a non-root login (as GUEST_DIAG does) and nothing for root. Each command's output is caught in
// a variable and its OWN exit status printed as "RC|<n>" (piping into head would report head's status). The cheap,
// local sections come first and the package-manager sections last, so a read cut off by the 90 s limit still has the
// system sections ("incomplete", with what was read).
// Written with String.raw so backslashes reach the guest as typed; no "${" appears in them (template interpolation).
// ---------------------------------------------------------------------------------------------------
const BASH_HEAD = String.raw`export LC_ALL=C
S() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
echo "== os"; ( . /etc/os-release 2>/dev/null && printf '%s\n' "$PRETTY_NAME" )
echo "== kernel"; uname -r
echo "== tz"; date +%z
echo "== uptime"; cut -d' ' -f1 /proc/uptime
echo "== loadavg"; cut -d' ' -f1-3 /proc/loadavg
echo "== meminfo"; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
echo "== df"; df -P -k -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null | tail -n +2 | head -30
echo "== ps_cpu"; ps -eo pid=,user=,pcpu=,pmem=,etimes=,etime=,comm= --sort=-pcpu 2>/dev/null | head -20
echo "== ps_mem"; ps -eo pid=,user=,pcpu=,pmem=,etimes=,etime=,comm= --sort=-pmem 2>/dev/null | head -20
echo "== failed"; systemctl --failed --no-legend --plain 2>/dev/null | head -50
echo "== units"; systemctl show --timestamp=unix -p Id,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp '*' 2>/dev/null | head -24000
echo "== unit_files"; systemctl list-unit-files --no-legend --plain 2>/dev/null | head -4000
echo "== ports"; S ss -H -tulnp 2>/dev/null | head -120
echo "== arc"; if command -v azcmagent >/dev/null 2>&1; then S timeout -k 5 20 azcmagent show 2>/dev/null | grep -m1 'Agent Status' | cut -c1-200; else echo absent; fi
`;
// The Arc line (final review M2): `azcmagent show` asks the agent's local service, which can hang; coreutils `timeout`
// bounds it (TERM at 20 s, KILL 5 s later), so a stuck agent costs at most 25 s and an "unknown" Arc word, never the whole
// 90 s read (which would turn the VM's entry "incomplete"). `timeout` runs UNDER sudo (S), as root, so it can KILL a root
// command that ignores TERM; from outside sudo it could not, and the orphaned command would hold the pipe to grep open
// (tested in a throwaway Linux container, sudo 1.9.17: outside sudo a TERM-ignoring command ran its full 40 s; under
// sudo it ended at TERM + KILL). The admin logins have full sudo (ops: NOPASSWD ALL; root needs none), so `timeout` is
// allowed. A missing `timeout` gives no line: "unknown".
// The ps lines carry etimes (seconds) so the parser can drop processes only seconds old: the collector's own ssh
// session (sshd, the login's systemd, bash) otherwise tops the CPU list, since ps's %CPU is a lifetime average.
// comm (the executable's name, at most 15 characters), never args: a command line can carry a credential.

/** dnf distributions (rocky, rhel, almalinux; checked on Rocky 10 and RHEL 9, both dnf 4.x, 2026-12-01).
 *  check-update refreshes the metadata if it is older than dnf's own expiry (the only write: dnf's cache); the
 *  security list and needs-restarting then read the cache only (-C), which keeps the three calls to a few seconds
 *  after the first. check-update exits 100 when updates are pending, 0 when none, 1 on error. */
export const INV_DNF = String.raw`echo "== manager dnf"
` + BASH_HEAD + String.raw`echo "== kernel_installed"; rpm -q kernel-core kernel --qf '%{INSTALLTIME} %{VERSION}-%{RELEASE}.%{ARCH}\n' 2>/dev/null | grep -E '^[0-9]+ ' | sort -n | tail -1 | cut -d' ' -f2
echo "== last_update"; rpm -qa --qf '%{INSTALLTIME}\n' 2>/dev/null | sort -n | tail -1
o=$(S dnf -q check-update 2>&1); rc=$?; echo "== updates"; echo "RC|$rc"; printf '%s\n' "$o" | head -800
o=$(S dnf -q -C check-update --security 2>&1); rc=$?; echo "== security"; echo "RC|$rc"; printf '%s\n' "$o" | head -800
S dnf -q -C needs-restarting -r >/dev/null 2>&1; rc=$?; echo "== reboot"; echo "RC|$rc"
echo "== end"
`;
/** Arch (pacman). The pending count needs `checkupdates` (pacman-contrib: it syncs a private copy of the database and
 *  never touches the system's); without it the count is unknown, never a guess from the stale sync database.
 *  checkupdates exits 0 with updates, 2 with none, 1 on error. The kernel is "current" when the running kernel's modules
 *  directory still holds its vmlinuz (patch-linux.sh's own test). SET, NOT TESTED: no Arch guest was running on
 *  2026-12-01; the parser is tested on a synthetic capture only. */
export const INV_PACMAN = String.raw`echo "== manager pacman"
` + BASH_HEAD + String.raw`echo "== kernels"; for f in /usr/lib/modules/*/vmlinuz; do [ -e "$f" ] && basename "$(dirname "$f")"; done
echo "== last_update"; grep -E 'starting full system upgrade' /var/log/pacman.log 2>/dev/null | tail -1 | sed -E 's/^\[([^]]+)\].*/\1/'
if command -v checkupdates >/dev/null 2>&1; then o=$(checkupdates 2>&1); rc=$?; else o=; rc=absent; fi; echo "== updates"; echo "RC|$rc"; printf '%s\n' "$o" | head -800
echo "== end"
`;
/** Debian and Ubuntu (apt). The dpkg-query format names its fields as a dollar sign and a brace, which a template
 *  literal would take for an interpolation, so that line is joined from pieces; the guest receives it as typed.
 *  NEVER `apt update`: `apt list --upgradable` reads the package lists already on the guest
 *  (refreshed by the guest's own apt timers or unattended-upgrades), and the lists' age is reported beside the count.
 *  A package is a security update when one of its suites ends in "-security". Checked on Debian 12, 2026-12-01. */
export const INV_APT = String.raw`echo "== manager apt"
` + BASH_HEAD + String.raw`echo "== kernel_installed"; dpkg-query -W -f '$` + String.raw`{db:Status-Abbrev}|$` + String.raw`{Package}\n' 'linux-image-[0-9]*' 2>/dev/null | awk -F'|' '$1 ~ /^ii/ {sub(/^linux-image-/, "", $2); print $2}' | grep -v -- '-unsigned$' | sort -V | tail -1
echo "== last_update"; grep -hE ' (upgrade|install) ' /var/log/dpkg.log 2>/dev/null | tail -1 | cut -c1-19
echo "== lists_age"; find /var/lib/apt/lists -maxdepth 1 -name '*Release' -printf '%T@\n' 2>/dev/null | sort -n | tail -1
o=$(apt list --upgradable 2>/dev/null); rc=$?; echo "== updates"; echo "RC|$rc"; printf '%s\n' "$o" | head -800
echo "== reboot"; if [ -e /var/run/reboot-required ]; then echo yes; else echo no; fi
echo "== end"
`;
/** Windows (PowerShell 5.1 over OpenSSH, `powershell -NoProfile -NonInteractive -Command -`, as patch-windows.sh).
 *  Standard input is run line by line, so EVERY statement is on one line. Each section prints one compressed JSON line
 *  (or "ERR <message>"), so one failing part does not lose the others. Dates leave the guest as ISO strings in UTC (a
 *  default PowerShell date is in the guest's locale). No Windows Update search is run (minutes long): the result file
 *  of the last patch run (win/wu-run.ps1) is read with its write time. Checked on Windows Server 2019, 2026-12-01. */
export const INV_WINDOWS = String.raw`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
function J($n, [scriptblock]$b) { "== $n"; try { ConvertTo-Json -Compress -Depth 4 -InputObject (& $b) } catch { 'ERR ' + ($_.Exception.Message -replace '\s+', ' ') } }
"== manager windows-update"
J 'os' { $k = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'; $o = Get-CimInstance Win32_OperatingSystem; [ordered]@{ pretty = [string]$k.ProductName; build = "$($k.CurrentBuild).$($k.UBR)"; boot = $o.LastBootUpTime.ToUniversalTime().ToString('o'); now = (Get-Date).ToUniversalTime().ToString('o'); total_kb = [int64]$o.TotalVisibleMemorySize; free_kb = [int64]$o.FreePhysicalMemory } }
J 'wu' { $f = 'C:\Windows\vmh000\wu-result.json'; if (Test-Path $f) { [ordered]@{ written = (Get-Item $f).LastWriteTimeUtc.ToString('o'); text = [string](Get-Content -Raw $f) } } else { $null } }
J 'reboot' { [ordered]@{ wu = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'); cbs = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') } }
J 'defender' { $m = Get-MpComputerStatus; [ordered]@{ updated = $m.AntivirusSignatureLastUpdated.ToUniversalTime().ToString('o'); age = [int]$m.AntivirusSignatureAge } }
J 'hotfix' { $h = Get-HotFix | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn | Select-Object -Last 1; if ($h) { [ordered]@{ id = [string]$h.HotFixID; on = $h.InstalledOn.ToString('yyyy-MM-dd') } } else { $null } }
J 'stopped' { @(Get-CimInstance Win32_Service -Filter "StartMode='Auto' AND State<>'Running'" | ForEach-Object { [string]$_.Name } | Select-Object -First 60) }
J 'services' { @(Get-CimInstance Win32_Service | ForEach-Object { '{0}|{1}|{2}' -f $_.Name, $_.State, $_.StartMode } | Select-Object -First 1500) }
J 'procs' { $cores = [math]::Max(1, [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors); $tot = [double](Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize * 1024; $now = Get-Date; $perf = @{}; Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.IDProcess -gt 0 } | ForEach-Object { $perf[[int]$_.IDProcess] = [double]$_.PercentProcessorTime }; $all = @(Get-Process -IncludeUserName | Where-Object { $_.Id -gt 4 } | ForEach-Object { $age = if ($_.StartTime) { [int]($now - $_.StartTime).TotalSeconds } else { -1 }; $e = if ($age -ge 0) { $t = New-TimeSpan -Seconds $age; '{0}-{1:00}:{2:00}:{3:00}' -f $t.Days, $t.Hours, $t.Minutes, $t.Seconds } else { '' }; [ordered]@{ pid = $_.Id; user = [string]$_.UserName; cpu = [math]::Round($(if ($perf.ContainsKey($_.Id)) { $perf[$_.Id] } else { 0 }) / $cores, 1); mem = [math]::Round($_.WorkingSet64 / $tot * 100, 1); age = $age; etime = $e; command = [string]$_.ProcessName } }); [ordered]@{ cpu = @($all | Sort-Object { $_.cpu } -Descending | Select-Object -First 20); mem = @($all | Sort-Object { $_.mem } -Descending | Select-Object -First 20) } }
J 'ports' { $pn = @{}; Get-Process | ForEach-Object { $pn[[int]$_.Id] = $_.ProcessName }; $f = { param($a, $p) if ($a -like '*:*') { "[$a]:$p" } else { "$($a):$p" } }; @(@(Get-NetTCPConnection -State Listen | ForEach-Object { 'tcp|' + (& $f $_.LocalAddress $_.LocalPort) + '|' + $pn[[int]$_.OwningProcess] }) + @(Get-NetUDPEndpoint | ForEach-Object { 'udp|' + (& $f $_.LocalAddress $_.LocalPort) + '|' + $pn[[int]$_.OwningProcess] }) | Sort-Object -Unique | Select-Object -First 120) }
"== arc"; try { $a = (Get-Command azcmagent -ErrorAction SilentlyContinue).Source; if (-not $a) { $f = "$env:ProgramFiles\AzureConnectedMachineAgent\azcmagent.exe"; if (Test-Path $f) { $a = $f } }; if ($a) { $j = Start-Job -ScriptBlock { param($p) & $p show 2>$null } -ArgumentList $a; $o = $null; if (Wait-Job $j -Timeout 20) { $o = Receive-Job $j }; Remove-Job $j -Force; ([string]($o | Select-String 'Agent Status' | Select-Object -First 1)).Trim() } else { 'absent' } } catch { 'unknown' }
J 'disks' { @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [ordered]@{ mount = [string]$_.DeviceID; size = [int64]$_.Size; free = [int64]$_.FreeSpace } }) }
"== end"
`;

// The Windows Arc line (final review M2): `azcmagent show` runs in a background job given 20 s (Wait-Job -Timeout); a hung
// agent's job is ended by Remove-Job -Force and gives no line ("unknown"), so it never costs the whole read. The line stays ONE statement (standard
// input is run line by line).
/** The Windows guest's login, as patch-windows.sh makes it: Administrator with the admin key, the vmh000 known-hosts
 *  file, and PowerShell reading the script from standard input. (Linux guests use the broker's guestSshArgs, shared
 *  with guest_diag and the log sweep: it ends in "bash -s" and fits no Windows guest.) */
export function windowsSshArgs(ip: string, home: string): string[] {
	return ["-o", "BatchMode=yes", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10", "-o", `UserKnownHostsFile=${join(home, ".ssh/known_hosts_vmh000")}`,
		"-i", join(home, ".ssh/vmh000_xcpng_ed25519"), `Administrator@${ip}`, "powershell -NoProfile -NonInteractive -Command -"];
}
/** The package family of a Linux guest from XO's guest-agent distro (the same names patch-monthly.sh and patch-linux.sh
 *  use), or null when the inventory has no script for it. */
export function familyOf(distro: string | null): "dnf" | "pacman" | "apt" | null {
	const d = (distro ?? "").toLowerCase();
	// Only the distributions the scripts were written for (the contract's list; dnf 4, Debian's apt). Others (Fedora's
	// dnf5, Ubuntu) are skipped with their name until a script is checked on them.
	if (/^(rocky|rhel|almalinux)$/.test(d)) return "dnf";
	if (d === "arch") return "pacman";
	if (d === "debian") return "apt";
	return null;
}
export function scriptFor(f: Family): string {
	return f === "dnf" ? INV_DNF : f === "pacman" ? INV_PACMAN : f === "apt" ? INV_APT : INV_WINDOWS;
}

// ---------------------------------------------------------------------------------------------------
// Pure parsers. `clean(s, n)` makes one guest string safe to keep: scrubbed, control characters made visible, at most
// n characters. The default only does the printable part (for the self-test); the broker passes its scrubber.
// ---------------------------------------------------------------------------------------------------
export type Clean = (s: string, n: number, side?: "head" | "tail") => string;
export const plainClean: Clean = (s, n, side = "head") => { const t = String(s).replace(/\s+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).trim(); return side === "tail" ? t.slice(-n) : t.slice(0, n); };

/** Split a script's output into its sections ("== name" or "== name value" header lines). The first section of a name
 *  wins (a guest that prints a header twice does not get to replace an earlier one). The header's value (as in
 *  "== manager dnf") is kept under `value`. Lines before the first header are ignored. */
export function sections(text: string): Map<string, { value: string; lines: string[] }> {
	const out = new Map<string, { value: string; lines: string[] }>();
	let cur: { value: string; lines: string[] } | undefined;
	for (const raw of text.replace(/\r/g, "").split("\n")) {
		const m = raw.match(/^== ([a-z_]{1,30})(?: (.{0,60}))?$/);
		if (m) { if (out.has(m[1])) cur = undefined; else { cur = { value: (m[2] ?? "").trim(), lines: [] }; out.set(m[1], cur); } continue; }
		if (cur && cur.lines.length < 30_000) cur.lines.push(raw);
	}
	return out;
}
/** The "RC|<n>" line a section starts with, as a string ("absent" for a missing tool), and the rest of its lines. */
function rcOf(sec: { lines: string[] } | undefined): { rc: string | null; body: string[] } {
	if (!sec) return { rc: null, body: [] };
	const i = sec.lines.findIndex((l) => /^RC\|/.test(l));
	if (i < 0) return { rc: null, body: sec.lines };
	return { rc: sec.lines[i].slice(3).trim(), body: sec.lines.slice(i + 1) };
}
const first = (sec: { lines: string[] } | undefined) => (sec?.lines.find((l) => l.trim() !== "") ?? "").trim();
/** A number from a guest field, or null when the field is missing: an empty or blank string, null, a list, a boolean
 *  (Number("") and Number([]) are 0, which would report a missing uptime as 0 s). */
const num = (s: unknown): number | null => {
	if (typeof s === "number") return Number.isFinite(s) ? s : null;
	if (typeof s !== "string" || s.trim() === "") return null;
	const n = Number(s); return Number.isFinite(n) ? n : null;
};
const iso = (ms: number | null) => (ms !== null && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
const round1 = (n: number) => Math.round(n * 10) / 10;

/** dnf `check-update` lines ("name.arch  [epoch:]version-release  repo") into {name, version}. Handles the leading blank
 *  line, a long "name.arch" that dnf wraps onto its own line (the rest follows on the next, indented), and stops at the
 *  "Obsoleting Packages" block (those packages are also listed above it). Other lines (warnings, "Security: …" notices)
 *  are skipped: only a line whose first word ends in ".<arch>" counts. */
export function parseDnfList(lines: string[]): { name: string; version: string }[] {
	const out: { name: string; version: string }[] = [];
	let carry: string[] = [];
	for (const raw of lines) {
		if (/^Obsoleting Packages/i.test(raw.trim())) break;
		const t = raw.trim().split(/\s+/).filter(Boolean);
		if (!t.length) { carry = []; continue; }
		const toks = carry.length && /^\s/.test(raw) ? [...carry, ...t] : t;
		carry = [];
		if (toks.length === 1 && /^[^\s]+\.[A-Za-z0-9_]+$/.test(toks[0]) && !/^\s/.test(raw)) { carry = toks; continue; }
		if (toks.length !== 3) continue;
		const m = toks[0].match(/^(.+)\.(noarch|x86_64|i686|aarch64|src|ppc64le|s390x|[a-z0-9_]+)$/);
		if (!m || !/^[0-9]/.test(toks[1])) continue;
		out.push({ name: m[1], version: toks[1] });
	}
	return out;
}
/** pacman `checkupdates` lines ("name old -> new"). */
export function parsePacmanList(lines: string[]): { name: string; version: string }[] {
	return lines.map((l) => l.trim().match(/^(\S+)\s+(\S+)\s+->\s+(\S+)$/)).filter((m): m is RegExpMatchArray => !!m).map((m) => ({ name: m[1], version: m[3] }));
}
/** apt `list --upgradable` lines ("name/suite[,suite] version arch [upgradable from: old]"); "Listing..." is skipped.
 *  security: one of its suites ends in "-security" (Debian's "bookworm-security", "oldstable-security"; Ubuntu's
 *  "noble-security"). */
export function parseAptList(lines: string[]): { name: string; version: string; security: boolean }[] {
	const out: { name: string; version: string; security: boolean }[] = [];
	for (const l of lines) {
		const m = l.trim().match(/^([^/\s]+)\/(\S+)\s+(\S+)\s+\S+(?:\s+\[.*\])?$/);
		if (m) out.push({ name: m[1], version: m[3], security: m[2].split(",").some((s) => /-security$/.test(s)) });
	}
	return out;
}
/** A guest-local time "YYYY-MM-DD HH:MM[:SS]" with the guest's `date +%z` offset ("+0100"), or an ISO time with an
 *  offset as pacman.log writes it ("2026-12-01T10:00:00+0200"), into ISO UTC. A time without any offset is taken as
 *  UTC. Null when it does not look like a time. */
export function guestTime(t: string, tz: string): string | null {
	const m = t.trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/);
	if (!m) return null;
	let off = m[4] ?? (/^[+-]\d{4}$/.test(tz.trim()) ? tz.trim() : "Z");
	if (off !== "Z" && !off.includes(":")) off = `${off.slice(0, 3)}:${off.slice(3)}`;
	const ms = Date.parse(`${m[1]}T${m[2]}${m[3] ?? ":00"}${off}`);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
/** ps lines "pid user pcpu pmem etimes etime comm…" into Proc, dropping processes younger than `minAgeS` seconds (the
 *  collector's own ssh session) and keeping the first PROCS_MAX. */
export function parsePs(lines: string[], clean: Clean, minAgeS = MIN_PROC_AGE_S): Proc[] {
	const out: Proc[] = [];
	for (const l of lines) {
		const t = l.trim().split(/\s+/);
		if (t.length < 7 || !/^\d+$/.test(t[0])) continue;
		const age = Number(t[4]);
		if (Number.isFinite(age) && age < minAgeS) continue;
		out.push({ pid: Number(t[0]), user: clean(t[1], 32), cpu: num(t[2]) ?? 0, mem: num(t[3]) ?? 0, etime: clean(t[5], 20), command: clean(t.slice(6).join(" "), 64) });
		if (out.length >= PROCS_MAX) break;
	}
	return out;
}
/** `systemctl show -p Id,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp '*'` blocks (blank-line separated) and
 *  `systemctl list-unit-files` lines into unit states keyed by unit name. A unit file that is not loaded is "inactive"
 *  / "dead" with its file state. The time is "@<epoch>" (--timestamp=unix); empty or 0 is null. */
export function parseUnits(showLines: string[], fileLines: string[], clean: Clean): Record<string, UnitState> {
	const out = dict<UnitState>();
	let n = 0;
	const ok = (u: string) => /^[A-Za-z0-9@._:\\_-]{1,120}$/.test(u);
	for (const l of fileLines) {
		const t = l.trim().split(/\s+/);
		if (t.length >= 2 && ok(t[0]) && n < UNIT_STATES_MAX && !own(out, t[0])) { out[t[0]] = { active: "inactive", sub: "dead", enabled: clean(t[1], 24), since: null }; n++; }
	}
	let cur = dict<string>();
	const flush = () => {
		const id = own(cur, "Id");
		if (id && ok(id) && (own(out, id) || n < UNIT_STATES_MAX)) {
			if (!own(out, id)) n++;
			const ts = (cur.ActiveEnterTimestamp ?? "").match(/^@(\d{1,12})$/);
			out[id] = { active: clean(cur.ActiveState || "unknown", 24), sub: clean(cur.SubState || "unknown", 24),
				enabled: cur.UnitFileState ? clean(cur.UnitFileState, 24) : own(out, id)?.enabled ?? null, since: ts && Number(ts[1]) > 0 ? iso(Number(ts[1]) * 1000) : null };
		}
		cur = dict<string>();
	};
	for (const l of showLines) {
		if (l.trim() === "") { flush(); continue; }
		const i = l.indexOf("=");
		if (i > 0) cur[l.slice(0, i)] = l.slice(i + 1).trim();
	}
	flush();
	return out;
}
/** `ss -H -tulnp` lines ("netid state recv-q send-q local peer [users:((\"name\",pid=…))]") into listening ports. */
export function parseSs(lines: string[], clean: Clean): InventoryVm["ports"] {
	const out: InventoryVm["ports"] = [];
	for (const l of lines) {
		const t = l.trim().split(/\s+/);
		if (t.length < 6 || (t[0] !== "tcp" && t[0] !== "udp")) continue;
		const p = l.match(/users:\(\("([^"]{1,64})"/);
		out.push({ proto: t[0], local: clean(t[4], 64), process: p ? clean(p[1], 40) : null });
		if (out.length >= PORTS_MAX) break;
	}
	return out;
}

/** What a parser returns: the InventoryVm fields it can fill, the unit states, notes for `detail`, and whether the
 *  script's end marker arrived (a read without it was cut off). */
export type Parsed = {
	os: InventoryVm["os"]; patch: Omit<InventoryVm["patch"], "monthly">; uptime_s: number | null; load: InventoryVm["load"]; memory: InventoryVm["memory"];
	disks: InventoryVm["disks"]; processes: InventoryVm["processes"]; failed: string[]; ports: InventoryVm["ports"];
	/** undefined when the unit (or service) listing was not read whole: then the watched units resolve "unknown",
	 *  never "not-found" (a failed listing is not evidence that a unit is missing). */
	windows?: InventoryVm["windows"]; arc: InventoryArc; unit_states: Record<string, UnitState> | undefined; notes: string[]; complete: boolean;
};

/** The Arc agent's status from the text of the `== arc` section. Guest text is untrusted: the first non-empty line is
 *  cut to 200 characters and accepted only as "absent" or as an "Agent Status : <word>" line whose word is one of
 *  Connected, Disconnected, Expired; anything else (or no section) is "unknown", and the line itself is never kept. */
export function parseArcStatus(section: string): InventoryArc {
	const line = String(section ?? "").replace(/\r/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "");
	if (line === undefined) return "unknown";
	const t = line.slice(0, 200);
	if (t === "absent") return "absent";
	const m = t.match(/^Agent Status\s*:\s*(Connected|Disconnected|Expired)$/);
	return m ? (m[1] as InventoryArc) : "unknown";
}

/** Parse a Linux script's output (INV_DNF / INV_PACMAN / INV_APT). `now` (ms) dates the apt lists' age. */
export function parseLinux(text: string, clean: Clean = plainClean, now = Date.now()): Parsed {
	const s = sections(text);
	const notes: string[] = [];
	const mgr = s.get("manager")?.value;
	const manager = mgr === "dnf" || mgr === "pacman" || mgr === "apt" ? mgr : null;
	const tz = first(s.get("tz"));
	const kernel = first(s.get("kernel")) ? clean(first(s.get("kernel")), 80) : null;
	// Kernels: dnf and apt print the newest installed one; pacman prints every kernel whose vmlinuz is installed.
	let kInst: string | null = null, kCur: boolean | null = null;
	if (manager === "pacman") {
		const ks = (s.get("kernels")?.lines ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 20);
		if (ks.length) { kCur = kernel !== null && ks.includes(kernel); kInst = clean(kCur ? kernel! : ks.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1)!, 80); }
	} else {
		const k = first(s.get("kernel_installed"));
		if (k) { kInst = clean(k, 80); kCur = kernel !== null ? kInst === kernel : null; }
	}
	// Pending updates and the security subset.
	const up = rcOf(s.get("updates"));
	let pending: number | null = null, security: number | null = null;
	let list: { name: string; version: string; security: boolean }[] = [];
	if (manager === "dnf") {
		if (up.rc === "100" || up.rc === "0") {
			const all = up.rc === "0" ? [] : parseDnfList(up.body);
			const sec = rcOf(s.get("security"));
			const secNames = sec.rc === "100" ? new Set(parseDnfList(sec.body).map((p) => p.name)) : sec.rc === "0" ? new Set<string>() : null;
			if (!secNames) notes.push(`security list unavailable (${sec.rc === null ? "not read" : `dnf exit ${clean(sec.rc, 12)}`})`);
			list = all.map((p) => ({ ...p, security: !!secNames?.has(p.name) }));
			pending = all.length; security = secNames ? list.filter((p) => p.security).length : null;
			if (up.rc === "100" && !all.length) { pending = null; notes.push("dnf said updates are pending but none could be read"); }
		} else notes.push(up.rc === null ? "update list not read" : `dnf check-update failed (exit ${clean(up.rc, 12)}): ${clean(up.body.find((l) => l.trim()) ?? "", 160)}`);
	} else if (manager === "pacman") {
		if (up.rc === "0" || up.rc === "2") { const all = up.rc === "2" ? [] : parsePacmanList(up.body); list = all.map((p) => ({ ...p, security: false })); pending = all.length; }
		else if (up.rc === "absent") notes.push("pending count unknown: checkupdates (pacman-contrib) is not installed");
		else notes.push(up.rc === null ? "update list not read" : `checkupdates failed (exit ${clean(up.rc, 12)})`);
		// Arch publishes no security metadata to pacman: the subset is unknown, never 0.
	} else if (manager === "apt") {
		if (up.rc === "0") { list = parseAptList(up.body); pending = list.length; security = list.filter((p) => p.security).length; }
		else notes.push(up.rc === null ? "update list not read" : `apt list failed (exit ${clean(up.rc, 12)})`);
	} else notes.push("no package manager section");
	// Reboot needed: dnf needs-restarting -r (1 = yes, 0 = no, anything else unknown); apt's reboot-required file;
	// Arch: the running kernel's modules are gone.
	let reboot: boolean | null = null;
	if (manager === "dnf") { const r = rcOf(s.get("reboot")).rc; reboot = r === "1" ? true : r === "0" ? false : null; }
	else if (manager === "apt") { const r = first(s.get("reboot")); reboot = r === "yes" ? true : r === "no" ? false : null; }
	else if (manager === "pacman") reboot = kCur === null ? null : !kCur;
	// Last update: rpm's newest install time (epoch s); pacman.log's last full upgrade; dpkg.log's last install/upgrade.
	const lu = first(s.get("last_update"));
	const last_update = manager === "dnf" ? (/^\d{9,11}$/.test(lu) ? iso(Number(lu) * 1000) : null) : lu ? guestTime(lu, tz) : null;
	let source_age_h: number | null | undefined;
	if (manager === "apt") { const a = num(first(s.get("lists_age"))); source_age_h = a ? round1(Math.max(0, now - a * 1000) / 3600_000) : null; }
	// The system sections.
	const up_s = num(first(s.get("uptime")));
	const la = first(s.get("loadavg")).split(/\s+/).map(Number);
	const mem = new Map((s.get("meminfo")?.lines ?? []).map((l) => l.match(/^(\w+):\s+(\d+)\s*kB/)).filter((m): m is RegExpMatchArray => !!m).map((m) => [m[1], Number(m[2])]));
	const disks: InventoryVm["disks"] = [];
	for (const l of s.get("df")?.lines ?? []) {
		const t = l.trim().split(/\s+/);
		if (t.length < 6 || !/^\d+$/.test(t[1]) || !/^\d+%$/.test(t[4])) continue;
		disks.push({ mount: clean(t.slice(5).join(" "), 120), size_gib: round1(Number(t[1]) / 2 ** 20), used_pct: Number(t[4].slice(0, -1)) });
		if (disks.length >= DISKS_MAX) break;
	}
	const failed = (s.get("failed")?.lines ?? []).map((l) => l.trim().replace(/^[●*]\s*/, "").split(/\s+/)[0]).filter((u) => /^[A-Za-z0-9@._:\\_-]{1,120}$/.test(u)).slice(0, FAILED_MAX).map((u) => clean(u, 120));
	const complete = s.has("end");
	// The unit listing counts only when it was read whole: some "Id=" line, the next section (unit_files) reached (so
	// the read was not cut off inside it), and neither list stopped at its head limit in the script.
	const unitLines = s.get("units")?.lines ?? [], fileLines = s.get("unit_files")?.lines ?? [];
	const unitsWhole = unitLines.some((l) => l.startsWith("Id=")) && s.has("unit_files") && unitLines.length < 24_000 && fileLines.length < 4000;
	if (!unitsWhole) notes.push("unit states not read whole: watched units unknown");
	return {
		os: { pretty: first(s.get("os")) ? clean(first(s.get("os")), 120) : null, kernel_running: kernel, kernel_installed: kInst, kernel_current: kCur },
		patch: { manager, pending, security, reboot_needed: reboot, last_update, pending_list: list.slice(0, PENDING_LIST_MAX).map((p) => ({ name: clean(p.name, 120), version: clean(p.version, 80), security: p.security })),
			...(source_age_h !== undefined ? { source_age_h } : {}) },
		uptime_s: up_s !== null ? Math.round(up_s) : null,
		load: la.length === 3 && la.every((x) => Number.isFinite(x)) ? [la[0], la[1], la[2]] : null,
		memory: mem.has("MemTotal") && mem.has("MemAvailable") ? { total_mib: Math.round(mem.get("MemTotal")! / 1024), available_mib: Math.round(mem.get("MemAvailable")! / 1024) } : null,
		disks, processes: { top_cpu: parsePs(s.get("ps_cpu")?.lines ?? [], clean), top_mem: parsePs(s.get("ps_mem")?.lines ?? [], clean) },
		failed, ports: parseSs(s.get("ports")?.lines ?? [], clean), arc: parseArcStatus((s.get("arc")?.lines ?? []).join("\n")),
		unit_states: unitsWhole ? parseUnits(unitLines, fileLines, clean) : undefined, notes, complete,
	};
}

/** One JSON section of the Windows script: the parsed value, or undefined with a note when it failed ("ERR …"). */
function jsonSection(s: Map<string, { value: string; lines: string[] }>, name: string, notes: string[], clean: Clean): any {
	const l = first(s.get(name));
	if (!l) { notes.push(`${name}: not read`); return undefined; }
	if (l.startsWith("ERR ")) { notes.push(`${name}: ${clean(l.slice(4), 120)}`); return undefined; }
	try { return JSON.parse(l); } catch { notes.push(`${name}: not JSON`); return undefined; }
}
/** PowerShell 5.1 writes a one-element array as the element itself: always read a list as a list. */
const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** Parse the Windows script's output (INV_WINDOWS). Pending updates come from wu-result.json (win/wu-run.ps1): its
 *  `found`/`titles` are what was STILL MISSING when it ran in search mode (patch-windows.sh's after-check), so only a
 *  search-mode file gives a count; an install-mode file (a run that stopped after installing) gives none. Windows Update
 *  titles say nothing reliable about security (Defender's daily "Security Intelligence Update" would count), so
 *  `security` is null. */
export function parseWindows(text: string, clean: Clean = plainClean, now = Date.now()): Parsed {
	const s = sections(text);
	const notes: string[] = [];
	const os = jsonSection(s, "os", notes, clean) ?? {};
	const wu = jsonSection(s, "wu", notes, clean);
	const rb = jsonSection(s, "reboot", notes, clean);
	const def = jsonSection(s, "defender", notes, clean);
	const hf = jsonSection(s, "hotfix", notes, clean);
	const stopped = listOf(jsonSection(s, "stopped", notes, clean)).filter((x) => typeof x === "string").slice(0, STOPPED_MAX).map((x) => clean(x, 80));
	const services = listOf(jsonSection(s, "services", notes, clean));
	const procs = jsonSection(s, "procs", notes, clean) ?? {};
	const ports = listOf(jsonSection(s, "ports", notes, clean));
	const disks = listOf(jsonSection(s, "disks", notes, clean));
	// Windows Update's last result.
	let pending: number | null = null, list: { name: string; version: string; security: boolean }[] = [], source_age_h: number | null = null, wuReboot: boolean | null = null;
	if (wu && typeof wu === "object") {
		const w = Date.parse(String(wu.written ?? ""));
		source_age_h = Number.isFinite(w) ? round1(Math.max(0, now - w) / 3600_000) : null;
		let r: any;
		try { r = JSON.parse(String(wu.text ?? "").slice(0, 200_000)); } catch { notes.push("wu-result.json is not JSON"); }
		if (r && typeof r === "object") {
			if (r.ok === true && r.mode === "search" && Number.isInteger(r.found)) {
				pending = r.found;
				list = listOf(r.titles).filter((t) => typeof t === "string").slice(0, PENDING_LIST_MAX).map((t) => ({ name: clean(t, 160), version: "", security: false }));
			} else notes.push(r.ok === false ? `last Windows Update run failed: ${clean(String(r.error ?? ""), 120)}` : "last Windows Update result is not a search: pending count unknown");
			if (typeof r.pendingReboot === "boolean") wuReboot = r.pendingReboot;
		}
	} else if (wu === null) notes.push("no Windows Update result file yet (C:\\Windows\\vmh000\\wu-result.json)");
	// Reboot pending: the registry keys read now (the result file's flag is older; used only when the keys were not read).
	const reboot = rb && typeof rb === "object" ? Boolean(rb.wu) || Boolean(rb.cbs) : wuReboot;
	const boot = Date.parse(String(os.boot ?? "")), gnow = Date.parse(String(os.now ?? ""));
	const total = num(os.total_kb), free = num(os.free_kb);
	const proc = (p: any): Proc | null => (p && Number.isInteger(p.pid) ? { pid: p.pid, user: p.user ? clean(String(p.user), 64) : null, cpu: num(p.cpu) ?? 0, mem: num(p.mem) ?? 0, etime: clean(String(p.etime ?? ""), 20), command: clean(String(p.command ?? ""), 64) } : null);
	// Drop processes younger than MIN_PROC_AGE_S (the collector's own sshd and powershell), as on Linux.
	const top = (v: unknown) => listOf(v).filter((p) => !(Number.isFinite(p?.age) && p.age >= 0 && p.age < MIN_PROC_AGE_S)).map(proc).filter((p): p is Proc => !!p).slice(0, PROCS_MAX);
	// The service listing counts only when its section parsed as a list (not "ERR …", not missing) and did not stop at
	// the script's limit of 1500 (fix 1): otherwise the watched services are "unknown", not "not-found".
	const svcSec = first(s.get("services"));
	const svcWhole = svcSec.startsWith("[") && services.length > 0 && services.length < 1500;
	let unit_states: Record<string, UnitState> | undefined;
	if (svcWhole) {
		unit_states = dict<UnitState>();
		for (const x of services.slice(0, UNIT_STATES_MAX)) {
			const m = typeof x === "string" ? x.match(/^([^|]{1,120})\|([^|]{0,40})\|([^|]{0,40})$/) : null;
			if (m) unit_states[m[1].toLowerCase()] = { active: m[2] === "Running" ? "active" : "inactive", sub: clean(m[2].toLowerCase(), 24), enabled: m[3] ? clean(m[3].toLowerCase(), 24) : null, since: null };
		}
	}
	const lastHotfix = hf && typeof hf.on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(hf.on) ? `${hf.on}T00:00:00.000Z` : null;
	return {
		os: { pretty: os.pretty ? clean(String(os.pretty), 120) : null, kernel_running: null, kernel_installed: null, kernel_current: null, build: os.build ? clean(String(os.build), 40) : null },
		patch: { manager: "windows-update", pending, security: null, reboot_needed: reboot, last_update: lastHotfix, pending_list: list, source_age_h },
		uptime_s: Number.isFinite(boot) ? Math.round(((Number.isFinite(gnow) ? gnow : now) - boot) / 1000) : null,
		load: null,
		memory: total !== null && free !== null ? { total_mib: Math.round(total / 1024), available_mib: Math.round(free / 1024) } : null,
		disks: disks.filter((d) => d && num(d.size)).slice(0, DISKS_MAX).map((d) => ({ mount: clean(String(d.mount ?? ""), 40), size_gib: round1(Number(d.size) / 2 ** 30), used_pct: Math.round((1 - (num(d.free) ?? 0) / Number(d.size)) * 100) })),
		processes: { top_cpu: top(procs.cpu), top_mem: top(procs.mem) },
		failed: [],
		ports: ports.map((p) => (typeof p === "string" ? p.match(/^(tcp|udp)\|([^|]{1,80})\|([^|]{0,64})$/) : null)).filter((m): m is RegExpMatchArray => !!m).slice(0, PORTS_MAX)
			.map((m) => ({ proto: m[1] as "tcp" | "udp", local: clean(m[2], 64), process: m[3] ? clean(m[3], 40) : null })),
		arc: parseArcStatus((s.get("arc")?.lines ?? []).join("\n")),
		windows: { reboot_pending: reboot, defender_sig_age_days: def && Number.isInteger(def.age) ? def.age : null, last_hotfix: lastHotfix, stopped_auto_services: stopped },
		unit_states, notes, complete: s.has("end"),
	};
}

// ---------------------------------------------------------------------------------------------------
// Watched units (owner's decision 2): services[<vm>] (the autopilot may restart them: restartable) and the optional
// watch_units[<vm>] (watched only). The autopilot ignores watch_units (remediationProblem allows unknown keys). A
// missing, malformed or partly malformed key gives fewer units, never an error. Names follow the autopilot's pattern.
// ---------------------------------------------------------------------------------------------------
const UNIT_RE = /^[A-Za-z0-9@._-]{1,80}$/;
export function watchedUnitsFor(cfg: any, vm: string): { unit: string; restartable: boolean }[] {
	const listAt = (key: string): string[] => {
		const o = cfg && typeof cfg === "object" ? cfg[key] : undefined;
		const v = o && typeof o === "object" && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, vm) ? o[vm] : undefined;
		return Array.isArray(v) ? v.filter((u: unknown): u is string => typeof u === "string" && UNIT_RE.test(u)) : [];
	};
	const restart = new Set(listAt("services"));
	const out = [...restart].map((unit) => ({ unit, restartable: true }));
	for (const u of listAt("watch_units")) if (!restart.has(u) && !out.some((x) => x.unit === u)) out.push({ unit: u, restartable: false });
	return out;
}
/** Resolve the watched units against a VM's unit states. A name without a type suffix is a service (systemctl's own
 *  rule: "nginx" is nginx.service); Windows service names are matched without regard to case. A unit the guest does not
 *  know is "inactive" / "not-found"; with no unit states at all (skipped, unreachable) it is "unknown". */
export function resolveWatched(units: { unit: string; restartable: boolean }[], states: Record<string, UnitState> | undefined, kind: "linux" | "windows"): Watched[] {
	return units.map(({ unit, restartable }) => {
		if (!states) return { unit, active: "unknown", sub: "unknown", enabled: null, since: null, restartable };
		const st = kind === "windows" ? own(states, unit.toLowerCase()) : own(states, unit) ?? (/\.[a-z]+$/.test(unit) ? undefined : own(states, `${unit}.service`));
		return st ? { unit, ...st, restartable } : { unit, active: "inactive", sub: "not-found", enabled: null, since: null, restartable };
	});
}

// ---------------------------------------------------------------------------------------------------
// The monthly patch result per VM, from the latest logs/patch-YYYY-MM.log (patch-monthly.sh). Only the LAST run in the
// log that reached its target list counts (a month can hold a failed preflight, a stopped run and the real one). Per
// VM the run writes "--- HH:MM:SS <vm>" (Windows: "<vm> (windows)") and then patch-linux/-windows output indented by
// two spaces, whose last line is "PATCH_OK <vm> …", "PATCH_FAILED <vm>: why" or the Arch news stop ("… --news-read").
// The failed names come from the run's machine-readable result line (failedVmsFromPatchLog, injected), and a failed VM
// patched since (patchRetriedOk, injected) is "retried_ok". A VM with no block was not a target ("not_targeted").
// ---------------------------------------------------------------------------------------------------
// Since 2026-12-12 a VM patched OK by hand after the run (a patch-OK record, broker.ts readPatchOkRecords) also reads
// "retried_ok": a failed VM (uuid-matched where the run knew its uuid: failedUuids) and a VM the run left waiting on an
// Arch news review (by name: the log holds no uuid for it), the same rule as /v1/patch-status's news_cleared.
export type PatchOkRec = { at: string; vm: string; uuid: string };
export type MonthlyHelpers = { failedVms: (text: string) => string[]; resultAt: (text: string) => number;
	retriedOk: (plans: any[], failed: string[], since: number, okRecords?: PatchOkRec[], uuids?: Record<string, string | undefined>) => string[];
	/** The uuid each failed VM had in the run, by name (optional: without it records match by name). */
	failedUuids?: (text: string) => Record<string, string | undefined> };
/** The text of the last real run in a monthly log (from its "patch-monthly start" line to the next start), preferring
 *  the last one that reached its target list; null when the log holds no real run (dry runs only: "dry-run=1"). A dry
 *  run's section ends at the next start line, so it never mixes into a real run. */
export function lastRunOf(text: string): string | null {
	const starts: number[] = [], dry = new Set<number>();
	const lines = text.split("\n");
	lines.forEach((l, i) => { if (/^=== \S+ \S+ patch-monthly start/.test(l)) { starts.push(i); if (/dry-run=1/.test(l)) dry.add(i); } });
	const runs = starts.map((s, k) => ({ real: !dry.has(s), text: lines.slice(s, starts[k + 1] ?? lines.length).join("\n") })).filter((r) => r.real).map((r) => r.text);
	if (!runs.length) return null;
	return runs.filter((r) => /^targets: /m.test(r)).at(-1) ?? runs.at(-1)!;
}
export function monthlyFor(vm: string, logName: string | null, text: string, plans: any[], h: MonthlyHelpers, clean: Clean = plainClean, okRecords: PatchOkRec[] = []): Monthly {
	const mm = logName?.match(/^patch-(\d{4}-\d{2})\.log$/);
	if (!mm) return { month: null, result: null, detail: null };
	const run = lastRunOf(text);
	if (run === null) return { month: mm[1], result: null, detail: "no monthly run in this month's log yet (dry runs only)" };
	const lines = run.split("\n");
	let lastLine: string | null = null, seen = false;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^--- \d{2}:\d{2}:\d{2} (.+?)( \(windows\))?$/);
		if (!m || m[1] !== vm) continue;
		seen = true; lastLine = null;
		for (let j = i + 1; j < lines.length && /^ {2}/.test(lines[j]); j++) if (lines[j].trim()) lastLine = lines[j].trim();
	}
	const failed = h.failedVms(run);
	if (failed.includes(vm)) {
		const ok = h.retriedOk(plans, [vm], h.resultAt(run), okRecords, h.failedUuids?.(run) ?? {}).includes(vm);
		return { month: mm[1], result: ok ? "retried_ok" : "failed", detail: lastLine ? clean(lastLine, 200) : null };
	}
	if (!seen) return { month: mm[1], result: /^targets: /m.test(run) ? "not_targeted" : null, detail: /^targets: /m.test(run) ? null : "the latest run did not reach its target list" };
	if (lastLine?.startsWith(`PATCH_OK ${vm} `) || lastLine === `PATCH_OK ${vm}`) return { month: mm[1], result: "ok", detail: clean(lastLine, 200) };
	if (lastLine && /--news-read/.test(lastLine)) {
		// Patched OK since the run's result line (a patch-OK record; plans are not counted here, as before): retried_ok.
		const ok = h.retriedOk([], [vm], h.resultAt(run), okRecords).includes(vm);
		return { month: mm[1], result: ok ? "retried_ok" : "news_wait", detail: clean(lastLine, 200) };
	}
	if (lastLine?.startsWith(`PATCH_FAILED ${vm}`)) return { month: mm[1], result: "failed", detail: clean(lastLine, 200) };
	return { month: mm[1], result: null, detail: lastLine ? clean(`no result yet: ${lastLine}`, 200) : "no result yet" };
}

// ---------------------------------------------------------------------------------------------------
// Policy, activity and the whole-word rule.
// ---------------------------------------------------------------------------------------------------
/** The VM's patch policy: "sandbox" (tag), "manual" for the Xen Orchestra VM (found by its address, as guestSshArgs
 *  does: patch-monthly.sh leaves it to the owner) and for Linux guests whose distribution the monthly run does not
 *  patch (its linux_distros list), "no-auto-patch" (tag), otherwise "auto". */
export function policyOf(vm: { ip: string | null; tags: string[]; distro: string | null }, xoIp: string): InventoryVm["policy"] {
	if (vm.tags.includes("sandbox")) return "sandbox";
	if (vm.ip !== null && vm.ip === xoIp) return "manual";
	if (vm.tags.includes("no-auto-patch")) return "no-auto-patch";
	if (!vm.tags.includes("os:windows") && !/^(rocky|rhel|almalinux|arch)$/.test(vm.distro ?? "")) return "manual";
	return "auto";
}
/** Does `text` name `vm` as a whole word? A VM name counts only where it is not part of a longer name: the character
 *  before must not be a letter, digit, "_", "-" or "." and the character after must not be a letter, digit, "_" or "-",
 *  nor a "." or "/" followed by a letter or digit (so "xo" does not match "xo-api.sh", "xoadmin", "lab.xo" or "xo.sh",
 *  but does match "xo." at the end of a sentence, "`xo`" and "xo:"). Case-sensitive, as VM names are. The agent's
 *  Watch-feed merge uses the same rule (P9 contract). */
export function namesVm(text: string, vm: string): boolean {
	if (!vm) return false;
	const esc = vm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_.-])${esc}(?![A-Za-z0-9_-]|[./][A-Za-z0-9])`).test(text);
}
/** GET /v1/vms/<name>/activity from the plan records and LOG.md entries (`entries`: recentEntries' output, oldest
 *  first). Plans whose resolved.vm (or resolved.name, for builds and sandboxes) is the VM, newest first, at most 20;
 *  LOG.md entries that name the VM as a whole word, newest first, at most 10. */
export function activityFrom(vm: string, plans: any[], entries: { day: string | null; text: string }[], clean: Clean = plainClean) {
	const mine = plans.filter((p) => p && typeof p === "object" && p.resolved && (p.resolved.vm === vm || p.resolved.name === vm))
		.sort((a, b) => String(b.created ?? "").localeCompare(String(a.created ?? ""))).slice(0, 20)
		.map((p) => ({ id: String(p.id ?? ""), verb: String(p.verb ?? ""), status: String(p.status ?? ""), summary: clean(String(p.summary ?? ""), 400),
			created: String(p.created ?? ""), finished: typeof p.job?.finished === "string" ? p.job.finished : null }));
	const log: { day: string | null; text: string }[] = [];
	for (let i = entries.length - 1; i >= 0 && log.length < 10; i--) if (namesVm(entries[i].text, vm)) log.push({ day: entries[i].day, text: clean(entries[i].text, 2000) });
	return { vm, plans: mine, log };
}

// ---------------------------------------------------------------------------------------------------
// Entries: from a read to an InventoryVm, and the read-time view.
// ---------------------------------------------------------------------------------------------------
export function emptyEntry(vm: InvVmInfo, policy: InventoryVm["policy"], at: string | null): InventoryVm {
	const kind = vm.tags.includes("os:windows") ? "windows" : "linux";
	return { vm: vm.name, uuid: vm.uuid, kind, status: "skipped", collected_at: at, stale: true, policy,
		os: { pretty: null, kernel_running: null, kernel_installed: null, kernel_current: null, ...(kind === "windows" ? { build: null } : {}) },
		patch: { manager: kind === "windows" ? "windows-update" : familyOf(vm.distro), pending: null, security: null, reboot_needed: null, last_update: null, pending_list: [], monthly: { month: null, result: null, detail: null } },
		uptime_s: null, load: null, memory: null, disks: [], processes: { top_cpu: [], top_mem: [] }, units: { failed: [], watched: [] }, ports: [], arc: "unknown" };
}
/** Why a VM is not read, or "" when it is a target. Sandboxes trust only the sandbox key; a Linux guest whose
 *  distribution has no script is named. */
export function skipWhy(vm: InvVmInfo): string {
	if (vm.tags.includes("sandbox")) return "sandbox (untrusted; it trusts only the sandbox key)";
	if (vm.power_state !== "Running") return `not running (${String(vm.power_state).toLowerCase()})`;
	if (!vm.ip) return "no address reported";
	if (!vm.tags.includes("os:windows") && !familyOf(vm.distro)) return `no inventory script for this distribution (${vm.distro ?? "no guest agent data"})`;
	return "";
}
/** The VMs a patch plan is changing now (fix 6): an rb_patch (the autopilot's retry) or patch_vm (owner-approved) plan
 *  that is executing, or approved and about to start (it runs within minutes of approval). Such a VM reboots during
 *  the patch, so it is not read: it is skipped ("patching in progress") and keeps its last good collection. The monthly
 *  run itself is covered by patch.lock. */
export function patchingVms(plans: any[]): Set<string> {
	return new Set(plans.filter((p) => p && typeof p === "object" && (p.verb === "rb_patch" || p.verb === "patch_vm") && (p.status === "executing" || p.status === "approved")
		&& typeof p.resolved?.vm === "string").map((p) => p.resolved.vm as string));
}
export const PATCHING_WHY = "patching in progress (an rb_patch or patch_vm plan is running)";
export const NOT_IN_XO_WHY = "not in XO's list";
/** Judge one read: unreachable (ssh could not log in), failed (the script did not run or could not be parsed),
 *  incomplete (cut off by a limit, or no end marker: what was read is kept), or ok. */
export function entryFromRead(vm: InvVmInfo, policy: InventoryVm["policy"], at: string, r: RunResult, clean: Clean = plainClean, now = Date.now()): { entry: InventoryVm; unit_states?: Record<string, UnitState> } {
	const e = emptyEntry(vm, policy, at);
	e.stale = false;
	if (r.code === 255 || (r.code !== 0 && !r.out.trim())) {
		// The tail of ssh's standard error (where its reason is), scrubbed before it is cut (a secret across the cut).
		return { entry: { ...e, status: "unreachable", detail: `could not reach ${vm.name} over SSH: ${clean(r.err.trim(), 200, "tail")}` } };
	}
	let p: Parsed;
	try { p = e.kind === "windows" ? parseWindows(r.out, clean, now) : parseLinux(r.out, clean, now); }
	catch (x: any) {
		const kind = typeof x?.name === "string" && /^[A-Za-z]{1,40}$/.test(x.name) ? x.name : "error";
		return { entry: { ...e, status: "failed", detail: `could not parse the guest's inventory output (${kind})` } };
	}
	if (!p.patch.manager) return { entry: { ...e, status: "failed", detail: "the inventory script did not run (no manager section)" } };
	// A read with no system data at all (no OS name, kernel or build: the script's first sections) did not really run
	// (PowerShell could not define its helper, a shell that printed only the header): "failed", so it never replaces
	// the last good collection as if it were one.
	if (!p.os.pretty && !p.os.kernel_running && !p.os.build) return { entry: { ...e, status: "failed", detail: clean(["the inventory script printed no system data", ...p.notes].join("; "), 400) } };
	const cut = r.incomplete ? `read cut off by the ${r.incomplete}` : !p.complete ? "the script's end marker is missing (output cut short)" : "";
	const entry: InventoryVm = { ...e, status: cut ? "incomplete" : "ok", os: p.os, patch: { ...p.patch, monthly: e.patch.monthly },
		uptime_s: p.uptime_s, load: p.load, memory: p.memory, disks: p.disks, processes: p.processes, units: { failed: p.failed, watched: [] }, ports: p.ports, arc: p.arc,
		...(p.windows ? { windows: p.windows } : {}) };
	const detail = [cut, ...p.notes].filter(Boolean).join("; ");
	if (detail) entry.detail = clean(detail, 400);
	return { entry, unit_states: p.unit_states };
}
/** Store a new read for one VM: an ok read replaces everything; any other result keeps the last good one under last_ok. */
export function storeRead(prev: StoredVm | undefined, next: { entry: InventoryVm; unit_states?: Record<string, UnitState> }): StoredVm {
	if (next.entry.status === "ok") return { entry: next.entry, ...(next.unit_states ? { unit_states: next.unit_states } : {}) };
	const lastOk = prev?.entry.status === "ok" ? { entry: prev.entry, ...(prev.unit_states ? { unit_states: prev.unit_states } : {}) } : prev?.last_ok;
	return { entry: next.entry, ...(next.unit_states ? { unit_states: next.unit_states } : {}), ...(lastOk ? { last_ok: lastOk } : {}) };
}
/** The answer for one VM at read time: watched units re-resolved against remediation.json now, monthly result and
 *  policy now, `stale` now (collected over 7 h ago, never collected, or the last_ok copy). */
export function viewOf(rec: StoredVm, cfg: any, now: number, monthly: Monthly, policy: InventoryVm["policy"] | undefined): InventoryVm {
	const one = (e: InventoryVm, st: Record<string, UnitState> | undefined, isLastOk: boolean): InventoryVm => {
		const at = e.collected_at ? Date.parse(e.collected_at) : NaN;
		const units = watchedUnitsFor(cfg, e.vm);
		// `arc` is missing from an entry stored before the field existed: read it as "unknown".
		return { ...e, arc: e.arc ?? "unknown", policy: policy ?? e.policy, stale: isLastOk || !Number.isFinite(at) || now - at > STALE_MS,
			patch: { ...e.patch, monthly }, units: { failed: e.units.failed, watched: resolveWatched(units, st, e.kind) } };
	};
	const v = one(rec.entry, rec.unit_states, false);
	delete v.last_ok;
	if (rec.last_ok && rec.entry.status !== "ok") { const lo = one(rec.last_ok.entry, rec.last_ok.unit_states, true); delete lo.last_ok; v.last_ok = lo; }
	return v;
}
/** The summary counts. Every count is a number of VMs (not of packages or units), from the current entries only (a
 *  last_ok copy does not count): collected = ok, plus the VMs with that condition. */
export function summaryOf(list: InventoryVm[], month: string) {
	const cur = list.filter((v) => v.status === "ok" || v.status === "incomplete");
	return {
		vms: list.length, collected: list.filter((v) => v.status === "ok").length,
		unreachable: list.filter((v) => v.status === "unreachable").length, skipped: list.filter((v) => v.status === "skipped").length,
		patched_this_month: list.filter((v) => v.patch.monthly.month === month && (v.patch.monthly.result === "ok" || v.patch.monthly.result === "retried_ok")).length,
		patch_failed: list.filter((v) => v.patch.monthly.result === "failed").length,
		pending_updates: cur.filter((v) => (v.patch.pending ?? 0) > 0).length,
		security_updates: cur.filter((v) => (v.patch.security ?? 0) > 0).length,
		reboot_pending: cur.filter((v) => v.patch.reboot_needed === true || v.windows?.reboot_pending === true).length,
		kernel_behind: cur.filter((v) => v.os.kernel_current === false).length,
		failed_units: cur.filter((v) => v.units.failed.length > 0).length,
		watched_down: list.filter((v) => v.units.watched.some((w) => w.active !== "active" && w.active !== "unknown")).length,
	};
}

// ---------------------------------------------------------------------------------------------------
// The collector and its schedule.
// ---------------------------------------------------------------------------------------------------
export type InventoryDeps = {
	stateDir: string;
	now?: () => number;
	/** The VM list (the broker's vms(), cached by it). */
	listVms: () => Promise<InvVmInfo[]>;
	/** Run the fixed script on one guest (ssh, 90 s limit, output cap). */
	read: (vm: InvVmInfo, family: Family, script: string) => Promise<RunResult>;
	/** remediation.json, parsed; undefined when missing or unreadable (then no watched units). */
	remediation: () => any;
	/** The latest monthly patch log: its file name and text, or null when there is none. */
	patchLog: () => { name: string; text: string } | null;
	/** The plan records (for retried_ok). */
	plans: () => any[];
	/** The patch-OK records (patch-ok.jsonl; for retried_ok). Optional: without it only plans count. */
	okRecords?: () => PatchOkRec[];
	patchLockHeld: () => boolean;
	monthly: MonthlyHelpers;
	xoIp: string;
	clean: Clean;
	VerbError: new (status: number, message: string) => Error;
	log?: (line: string) => void;
};
export const emptyStore = (): Store => ({ version: 1, generated_at: null, last_full_start: null, vms: dict<StoredVm>() });
/** Write a whole file atomically (temporary file in the same folder, then rename), mode 0600, as autopilot.ts does. */
function writeAtomic(f: string, text: string) {
	const tmp = `${f}.tmp-${process.pid}`;
	try { writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, f); }
	catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}

export function createInventory(d: InventoryDeps) {
	const now = d.now ?? Date.now;
	const dir = join(d.stateDir, "inventory");
	const file = join(dir, "latest.json");
	const log = d.log ?? ((l: string) => console.log(`${new Date(now()).toISOString()} inventory: ${l}`));
	/** XO's VM list without restore-test copies (roadmap 2.7, R4). A copy is a restored backup booted with no network only
	 *  to prove it boots: it is not a guest, so it is never read (it has no address anyway, and its source's keys), never
	 *  stored and never shown, and a refresh by its name is 404 like any name XO does not know. Every list read below goes
	 *  through here, so no path can see one. Keyed on the tag the restore job sets before the first start, never the name. */
	const listVms = async (): Promise<InvVmInfo[]> => (await d.listVms()).filter((v) => !isRestoreCopy(v?.tags));
	// The stored collections. A file that cannot be read starts empty (it is a cache of reads, not a record) and is said.
	let store: Store = emptyStore();
	try {
		if (existsSync(file)) {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			if (raw && raw.version === 1 && raw.vms && typeof raw.vms === "object" && !Array.isArray(raw.vms)) {
				// Each record must be an object whose entry is an object with a string vm (fix 8): a damaged one is dropped
				// and named in the log, instead of making every later read answer 500.
				const vmsIn = dict<StoredVm>();
				let dropped = 0;
				for (const [k, r] of Object.entries(raw.vms as Record<string, any>)) {
					const okRec = r && typeof r === "object" && r.entry && typeof r.entry === "object" && !Array.isArray(r.entry) && typeof r.entry.vm === "string"
						&& (r.last_ok === undefined || (r.last_ok && typeof r.last_ok.entry === "object" && r.last_ok.entry && typeof r.last_ok.entry.vm === "string"));
					if (okRec) vmsIn[k] = r; else dropped++;
				}
				if (dropped) log(`latest.json: ${dropped} damaged record(s) dropped`);
				store = { ...emptyStore(), generated_at: typeof raw.generated_at === "string" ? raw.generated_at : null, last_full_start: typeof raw.last_full_start === "string" ? raw.last_full_start : null, vms: vmsIn };
			} else log("latest.json has an unknown shape: starting empty");
		}
	} catch (e: any) { log(`latest.json could not be read (${String(e?.code ?? e?.name ?? "error")}): starting empty`); }
	const save = () => { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeAtomic(file, JSON.stringify(store)); };
	let running = false;
	let started = now();
	const lastRun = dict<number>();      // scope ("all" or "vm:<name>") -> when it last started
	let timer: ReturnType<typeof setInterval> | undefined, firstTimer: ReturnType<typeof setTimeout> | undefined;
	let lastSkipNote = 0;

	/** When the next scheduled full run is due: 6 h after the last one; not before 3 min after start. */
	const nextRunAt = () => {
		const last = store.last_full_start ? Date.parse(store.last_full_start) : NaN;
		return Math.max(started + FIRST_DELAY_MS, Number.isFinite(last) ? last + EVERY_MS : 0);
	};
	/** Has a monthly run written its result line since the last full collection started? */
	const patchedSince = () => {
		const pl = d.patchLog();
		if (!pl) return false;
		const at = d.monthly.resultAt(pl.text);
		const last = store.last_full_start ? Date.parse(store.last_full_start) : NaN;
		return Number.isFinite(at) && (!Number.isFinite(last) || at > last);
	};
	/** Collect the given VMs (all when `only` is undefined). One guest's failure is that guest's status. */
	async function collect(only?: string, list?: InvVmInfo[]): Promise<void> {
		const startedAt = now(), at = new Date(startedAt).toISOString();
		try {
			const all = list ?? await listVms();
			const scope = only === undefined ? all : all.filter((v) => v.name === only);
			const fresh = dict<StoredVm>();
			// Read once per run: the VMs a patch plan is changing now (fix 6).
			let patching = new Set<string>();
			try { patching = patchingVms(d.plans()); } catch { /* unreadable plans: no VM is known to be patching */ }
			await Promise.all(scope.map(async (vm) => {
				const policy = policyOf(vm, d.xoIp);
				const why = skipWhy(vm) || (patching.has(vm.name) ? PATCHING_WHY : "");
				const prev = own(store.vms, vm.name);
				if (why) { fresh[vm.name] = storeRead(prev, { entry: { ...emptyEntry(vm, policy, at), skipped_why: why } }); return; }
				const fam: Family = vm.tags.includes("os:windows") ? "windows" : familyOf(vm.distro)!;
				let next: { entry: InventoryVm; unit_states?: Record<string, UnitState> };
				try { next = entryFromRead(vm, policy, at, await d.read(vm, fam, scriptFor(fam)), d.clean, now()); }
				catch (e: any) {
					// As sweepOne (H22): a read or scrub that throws is this guest's failure; the kind only, never the text.
					const kind = typeof e?.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "error";
					next = { entry: { ...emptyEntry(vm, policy, at), stale: false, status: "failed", detail: `could not read the guest's inventory (${kind})` } };
				}
				fresh[vm.name] = storeRead(prev, next);
			}));
			if (only === undefined) {
				// A full run (fix 7): a VM missing from XO's list is kept for ONE more full run, as skipped ("not in XO's
				// list") with its last good collection, so one short answer from XO does not wipe the history; a VM missing
				// twice in a row is dropped.
				for (const [name, prev] of Object.entries(store.vms)) {
					if (own(fresh, name) || prev.entry.skipped_why === NOT_IN_XO_WHY) continue;
					const ghost: InvVmInfo = { name, uuid: prev.entry.uuid, power_state: "unknown", ip: null, tags: prev.entry.kind === "windows" ? ["os:windows"] : [], distro: null };
					fresh[name] = storeRead(prev, { entry: { ...emptyEntry(ghost, prev.entry.policy, at), skipped_why: NOT_IN_XO_WHY } });
				}
				store = { ...store, generated_at: at, last_full_start: at, vms: fresh };
			} else store = { ...store, vms: Object.assign(dict<StoredVm>(), store.vms, fresh) };
			save();
			const st = Object.values(fresh).map((r) => r.entry.status);
			log(`${only === undefined ? "full run" : "one VM"}: ${scope.length} VM(s), ${st.filter((s) => s === "ok").length} ok, ${st.filter((s) => s === "skipped").length} skipped, ${st.filter((s) => s !== "ok" && s !== "skipped").length} not ok, ${Math.round((now() - startedAt) / 1000)} s`);
		} catch (e: any) {
			// The VM list itself could not be read (XO down): nothing is changed; the next check tries again.
			log(`run failed before any guest was read (${String(e?.message ?? e).slice(0, 160)})`);
		}
	}
	/** Run a collection (the only way one starts): one at a time, never while patch.lock is held. */
	async function runOnce(only?: string, list?: InvVmInfo[]): Promise<void> {
		running = true;
		lastRun[only === undefined ? "all" : `vm:${only}`] = now();
		try { await collect(only, list); } finally { running = false; }
	}
	/** The 5-minute check: start a full run when one is due (6 h, or a monthly run's result is newer than the last
	 *  collection), unless one is running or the monthly patch run holds patch.lock (then the next check tries again). */
	async function tick(): Promise<"ran" | "not due" | "running" | "patch run"> {
		if (running) return "running";
		const due = now() >= nextRunAt() || patchedSince();
		if (!due) return "not due";
		if (d.patchLockHeld()) {
			if (now() - lastSkipNote > 3600_000) { log("due, but the monthly patch run holds patch.lock: waiting"); lastSkipNote = now(); }
			return "patch run";
		}
		await runOnce();
		return "ran";
	}
	/** POST /v1/inventory/refresh: start a run now (all VMs, or one by name). 409 while a run is going or patch.lock is
	 *  held; 429 when the same scope started less than 2 min ago; 404 for an unknown VM. Returns before the run ends. */
	async function refresh(vm?: unknown): Promise<{ started: true; vms: string[] }> {
		if (vm !== undefined && vm !== null && (typeof vm !== "string" || !vm || vm.length > 200 || /[\u0000-\u001f\u007f/]/.test(vm))) throw new d.VerbError(400, "vm must be a VM name");
		const name = typeof vm === "string" ? vm : undefined;
		if (running) throw new d.VerbError(409, "an inventory collection is already running");
		if (d.patchLockHeld()) throw new d.VerbError(409, "the monthly patch run holds patch.lock (it reboots guests): the inventory waits until it ends");
		const scope = name === undefined ? "all" : `vm:${name}`;
		const ago = now() - (lastRun[scope] ?? -Infinity);
		if (ago < REFRESH_GAP_MS) throw new d.VerbError(429, `${name === undefined ? "a full inventory" : `the inventory of ${name}`} was started ${Math.round(ago / 1000)} s ago; try again in ${Math.ceil((REFRESH_GAP_MS - ago) / 1000)} s`);
		const list = await listVms();
		if (name !== undefined && !list.some((v) => v.name === name)) throw new d.VerbError(404, `no VM called ${name}`);
		if (name !== undefined) {
			let patching = new Set<string>();
			try { patching = patchingVms(d.plans()); } catch {}
			if (patching.has(name)) throw new d.VerbError(409, `${name} is being patched by a plan (rb_patch or patch_vm): the inventory waits until it ends`);
		}
		if (running) throw new d.VerbError(409, "an inventory collection is already running");
		const vms = (name === undefined ? list : list.filter((v) => v.name === name)).map((v) => v.name);
		runOnce(name, list).catch((e: any) => log(`refresh failed (${String(e?.message ?? e).slice(0, 160)})`));
		return { started: true, vms };
	}
	/** The read-time view of every VM: the current XO list when it can be read (VMs never collected show as skipped,
	 *  "not collected yet"), else the stored entries. */
	async function views(): Promise<InventoryVm[]> {
		let list: InvVmInfo[] | undefined;
		try { list = await listVms(); } catch { list = undefined; }
		let cfg: any; try { cfg = d.remediation(); } catch { cfg = undefined; }
		const pl = d.patchLog();
		let plans: any[] = [];
		try { plans = pl ? d.plans() : []; } catch { plans = []; }
		let okRecords: PatchOkRec[] = [];
		try { okRecords = pl && d.okRecords ? d.okRecords() : []; } catch { okRecords = []; } // read once per answer, not per VM
		const t = now();
		const mon = (name: string) => (pl ? monthlyFor(name, pl.name, pl.text, plans, d.monthly, d.clean, okRecords) : { month: null, result: null, detail: null });
		// XO's VMs, plus stored VMs kept after they left XO's list (fix 7: shown as skipped until the next full run).
		const names = list ? [...list.map((v) => v.name), ...Object.keys(store.vms).filter((n) => !list!.some((v) => v.name === n) && own(store.vms, n)?.entry.skipped_why === NOT_IN_XO_WHY)]
			: Object.keys(store.vms).sort();
		return names.map((name) => {
			const info = list?.find((v) => v.name === name);
			const pol = info ? policyOf(info, d.xoIp) : undefined;
			const rec = own(store.vms, name) ?? { entry: { ...emptyEntry(info!, pol!, null), skipped_why: "not collected yet" } };
			return viewOf(rec, cfg, t, mon(name), pol);
		});
	}
	return {
		tick, refresh, collect: runOnce,
		isRunning: () => running,
		/** GET /v1/inventory. */
		async status() {
			const vms = await views();
			const n = new Date(now());
			const month = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}`;
			// next_run: the scheduled time, or "now" (the next 5-minute check) when a monthly run's result is waiting.
			const next = patchedSince() ? Math.max(now(), started + FIRST_DELAY_MS) : nextRunAt();
			return { generated_at: store.generated_at, next_run: new Date(next).toISOString(), running, schedule: SCHEDULE_TEXT, summary: summaryOf(vms, month), vms };
		},
		/** GET /v1/vms/<name>/inventory: one VM, or undefined when the name is unknown (the route answers 404). */
		async one(name: string): Promise<InventoryVm | undefined> {
			return (await views()).find((v) => v.vm === name);
		},
		/** Start the schedule: a first check 3 min after start, then every 5 min. Timers are unref'd. */
		start() {
			started = now();
			const go = () => { tick().catch((e: any) => log(`check failed (${String(e?.message ?? e).slice(0, 160)})`)); };
			firstTimer = setTimeout(() => { go(); timer = setInterval(go, CHECK_MS); timer.unref?.(); }, FIRST_DELAY_MS);
			firstTimer.unref?.();
		},
		stop() { if (firstTimer) clearTimeout(firstTimer); if (timer) clearInterval(timer); },
		/** For the self-test: the stored data. */
		stored: () => store,
	};
}
