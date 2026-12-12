// inventory-selftest.ts: the VM inventory's parsers, rules and schedule (phase 9, inventory.ts), tested with captured
// guest output in which every host name, VM name, address, MAC and domain was replaced by a placeholder (RFC 5737
// addresses, names such as web-01). Called from broker.ts --selftest; prints through its check(). Never reaches a
// guest, XO or the live state directory: the collector runs with a scratch folder, a fake clock and fake reads.
//
// The monthly-log helpers (patchResultAt, patchRetriedOk in broker.ts; failedVmsFromPatchLog in autopilot.ts) and
// the autopilot's remediationProblem are passed in, so the checks use the real ones without importing broker.ts.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activityFrom, createInventory, entryFromRead, INV_APT, INV_DNF, INV_PACMAN, INV_WINDOWS, monthlyFor, namesVm, parseAptList, parseArcStatus, parseDnfList, parseLinux,
	parseWindows, patchingVms, policyOf, resolveWatched, sections, skipWhy, storeRead, summaryOf, viewOf, watchedUnitsFor, windowsSshArgs,
	type InvVmInfo, type MonthlyHelpers, type RunResult,
} from "./inventory.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

// ---------------------------------------------------------------------------------------------------
// Fixtures: shapes captured from the real guests on 2026-12-01 (Rocky 10 and RHEL 9 with dnf 4, Debian 12, Windows
// Server 2019), cut down and with placeholders. The Arch one is synthetic (no Arch guest was running).
// ---------------------------------------------------------------------------------------------------
const UNITS = `Id=sshd.service
ActiveState=active
SubState=running
UnitFileState=enabled
ActiveEnterTimestamp=@1796073323

Id=nginx.service
ActiveState=failed
SubState=failed
UnitFileState=enabled
ActiveEnterTimestamp=

Id=chronyd.service
ActiveState=active
SubState=running
UnitFileState=enabled
ActiveEnterTimestamp=@1796073300

Id=run-r4c9283f64de9423d80dfef4a7641caf8.scope
ActiveState=active
SubState=running
UnitFileState=transient
ActiveEnterTimestamp=@1795983627
`;
const UNIT_FILES = `sshd.service                                enabled         disabled
nginx.service                               enabled         disabled
backup-sync.timer                           disabled        disabled
-.mount                                     generated       -
`;
const COMMON = (extra: { failed?: string } = {}) => `== tz
+0000
== uptime
178495.94
== loadavg
0.10 0.04 0.06
== meminfo
MemTotal:        3735440 kB
MemAvailable:    2147180 kB
== df
/dev/mapper/vg-root    73334784 14505460  58829324      20% /
/dev/xvda1               983040   624828    358212      64% /boot
/dev/xvdb             514937088 92691572 422229132      19% /mnt/data store
== ps_cpu
 261687 root      5.0  0.3       1       00:01 sshd-session
   1137 root      0.8  4.6  178280  2-01:31:20 wdavdaemon
   4528 syslog    0.7  4.0  178164  2-01:29:24 mdsd
   6267 svc-app+  0.4  0.5  178093  2-01:28:13 Web Content
== ps_mem
   1137 root      0.8  4.6  178280  2-01:31:20 wdavdaemon
== failed
${extra.failed ?? "nginx.service loaded failed failed A web server"}
== units
${UNITS}== unit_files
${UNIT_FILES}== ports
tcp LISTEN 0      128      192.0.2.20:22    192.0.2.0:* users:(("sshd",pid=900,fd=3))
udp UNCONN 0      0        [::]:111       [::]:* users:(("rpcbind",pid=852,fd=7),("systemd",pid=1,fd=306))
tcp LISTEN 0      4096     [::1]:631      [::]:*
`;
// dnf: a wrapped long name, an "Obsoleting Packages" block, and a security list with the same format.
const DNF = `== manager dnf
== os
Rocky Linux 10.3 (Red Quartz)
== kernel
6.12.0-264.16.1.el10_3.x86_64
${COMMON()}== kernel_installed
6.12.0-264.16.1.el10_3.x86_64
== last_update
1796073326
== updates
RC|100

curl.x86_64                          8.12.1-9.el10_3                      baseos
kernel-core.x86_64                   6.12.0-264.21.1.el10_3               baseos
python3-a-really-long-package-name-for-wrapping.noarch
                                     1.2.3-4.el10_3                       appstream
vim-data.noarch                      2:9.1.083-26.el10_3                  baseos
Security: kernel-core-6.12.0-264.21.1.el10_3.x86_64 is an installed security update
Obsoleting Packages
old-thing.x86_64                     1.0-1.el10                           baseos
== security
RC|100

curl.x86_64                          8.12.1-9.el10_3                      baseos
kernel-core.x86_64                   6.12.0-264.21.1.el10_3               baseos
== reboot
RC|1
== end
`;
// apt (Debian 12): a newer kernel installed than the one running, and /var/run/reboot-required present.
const APT = `== manager apt
== os
Debian GNU/Linux 12 (bookworm)
== kernel
6.1.0-56-amd64
${COMMON({ failed: "" })}== kernel_installed
6.1.0-57-amd64
== last_update
2026-12-01 06:09:44
== lists_age
1796112707.0000000000
== updates
RC|0
Listing...
cifs-utils/oldstable-security 2:7.0-2+deb12u1 amd64 [upgradable from: 2:7.0-2]
libfoo1/bookworm-updates,bookworm 1.2-3 amd64 [upgradable from: 1.2-2]
== reboot
yes
== end
`;
// pacman (synthetic): checkupdates present; the running kernel's vmlinuz is gone (upgraded, not rebooted).
const PACMAN = `== manager pacman
== os
Arch Linux
== kernel
6.12.1-arch1-1
${COMMON({ failed: "" })}== kernels
6.12.4-arch1-1
6.6.60-1-lts
== last_update
2026-11-20T10:00:00+0200
== updates
RC|0
linux 6.12.4.arch1-1 -> 6.12.5.arch1-1
openssl 3.4.0-1 -> 3.4.1-1
== end
`;
const PACMAN_NO_TOOL = PACMAN.replace(/== updates\nRC\|0\n[^=]*/, "== updates\nRC|absent\n\n");
// Windows: one JSON line per section, as INV_WINDOWS prints them (PowerShell 5.1 shapes: a one-element list is a scalar).
const WIN = [
	"== manager windows-update",
	"== os", JSON.stringify({ pretty: "Windows Server 2019 Standard", build: "17763.9487", boot: "2026-11-29T14:00:00.0000000Z", now: "2026-12-01T14:00:00.0000000Z", total_kb: 8388608, free_kb: 4194304 }),
	"== wu", JSON.stringify({ written: "2026-11-29T22:57:31.0476059Z", text: JSON.stringify({ mode: "search", started: "2026-11-29T22:57:20", found: 2, titles: ["2026-11 Cumulative Update for Windows Server 2019", "Security Intelligence Update for Microsoft Defender Antivirus"], rebootRequired: false, pendingReboot: false, ok: true, finished: "2026-11-29T22:57:31" }) }),
	"== reboot", JSON.stringify({ wu: false, cbs: true }),
	"== defender", JSON.stringify({ updated: "2026-11-30T14:56:20.0000000Z", age: 1 }),
	"== hotfix", JSON.stringify({ id: "KB5000001", on: "2026-11-29" }),
	"== stopped", JSON.stringify("sppsvc"),
	"== services", JSON.stringify(["sshd|Running|Auto", "W3SVC|Stopped|Auto", "Spooler|Running|Auto"]),
	"== procs", JSON.stringify({ cpu: [{ pid: 4556, user: "NT AUTHORITY\\LOCAL SERVICE", cpu: 2.5, mem: 0.1, age: 3, etime: "0-00:00:03", command: "WmiPrvSE" },
		{ pid: 1588, user: "NT AUTHORITY\\NETWORK SERVICE", cpu: 1.2, mem: 0.4, age: 177949, etime: "2-01:25:49", command: "svchost" }], mem: { pid: 2000, user: "LAB\\svc", cpu: 0, mem: 12.5, age: 5000, etime: "0-01:23:20", command: "sqlservr" } }),
	"== ports", JSON.stringify(["tcp|[::]:22|sshd", "tcp|192.0.2.30:5985|System", "udp|[::]:123|svchost", "bogus"]),
	"== disks", JSON.stringify({ mount: "C:", size: 53041164288, free: 16544907264 }),
	"== end", "",
].join("\n");

const vmInfo = (name: string, extra: Partial<InvVmInfo> = {}): InvVmInfo => ({ name, uuid: `uuid-${name}`, power_state: "Running", ip: "192.0.2.20", tags: ["agent-built"], distro: "rocky", ...extra });

export async function inventorySelftest(check: Check, h: MonthlyHelpers, remediationProblem: (c: any) => string | undefined) {
	const NOW = Date.parse("2026-12-01T12:00:00Z");
	// --- Scripts: fixed, argument-free, read-only.
	{
		const all = [INV_DNF, INV_PACMAN, INV_APT, INV_WINDOWS];
		// Start-Job is exempt (final review M2: the Arc read runs `azcmagent show` in a background job bounded by Wait-Job, and
		// Remove-Job -Force ends it); every other Start-/Stop- cmdlet is still refused.
		const forbidden = /\b(install|remove|erase|upgrade --|apt(-get)? update|apt(-get)? upgrade|systemctl (start|stop|restart|enable|disable)|pacman -S|Restart-|Stop-|Start-(?!Job\b)|Set-|Remove-Item|New-Item|Install-)/;
		// The dpkg.log grep pattern names "install" as a word to look for, not a command: it is taken out first.
		const hits = all.map((s, i) => (forbidden.test(s.replace("' (upgrade|install) '", "")) ? i : -1)).filter((i) => i >= 0);
		check("inventory: the guest scripts carry no changing command (no install, update, restart, Set-/Remove-)", hits.length === 0, `scripts ${hits.join(",")}`);
		check("inventory: every script ends with its end marker and no interpolation leaked into one", all.every((s) => /== end"?$/.test(s.trimEnd()) && !/undefined|\[object /.test(s)));
		check("inventory: apt reads the existing lists (never apt update); dnf reads security and restart from the cache (-C)", !/apt(-get)? update/.test(INV_APT) && /check-update --security/.test(INV_DNF) && /-C needs-restarting -r/.test(INV_DNF) && /dpkg-query -W -f '\$\{db:Status-Abbrev\}\|\$\{Package\}/.test(INV_APT));
		const w = windowsSshArgs("192.0.2.30", "/home/x");
		check("inventory: the Windows login is Administrator with the vmh000 known-hosts file and PowerShell on stdin (as patch-windows.sh)",
			w.includes("Administrator@192.0.2.30") && w.some((a) => a.endsWith("known_hosts_vmh000")) && w.at(-1) === "powershell -NoProfile -NonInteractive -Command -" && w.includes("BatchMode=yes"));
		check("inventory: each PowerShell statement is on one line (standard input runs line by line)", INV_WINDOWS.split("\n").filter(Boolean).every((l) => (l.match(/\{/g) ?? []).length === (l.match(/\}/g) ?? []).length));
	}
	// --- Azure Arc agent status (constrained word only).
	{
		const L = (w: string) => `Agent Status                            : ${w}`;
		check("inventory: arc Connected / Disconnected / Expired parse from the Agent Status line",
			parseArcStatus(L("Connected")) === "Connected" && parseArcStatus(`${L("Disconnected")}\r\n`) === "Disconnected" && parseArcStatus(`\n${L("Expired")}\n`) === "Expired");
		check("inventory: no agent is absent", parseArcStatus("absent\n") === "absent" && parseLinux(`${DNF}== arc\nabsent\n`, undefined, NOW).arc === "absent");
		const evil = [L("Connected; rm -rf /"), L("connected"), `x ${L("Connected")}`, L("Connected") + " ".repeat(300) + "x", "Agent Status : <b>Connected</b>", "", "ERR boom", "== arc"];
		const got = evil.map((x) => parseArcStatus(x));
		check("inventory: an unexpected word or a long line is unknown, never echoed", got.every((g) => g === "unknown") && parseArcStatus(undefined as any) === "unknown"
			&& JSON.stringify(parseLinux(`${DNF}== arc\n${evil[0]}\n`, undefined, NOW)).indexOf("rm -rf") < 0, got.join());
		check("inventory: a Linux read with no arc section is unknown, and the section reads through parseLinux", parseLinux(DNF, undefined, NOW).arc === "unknown" && parseLinux(`${DNF}== arc\n${L("Expired")}\n`, undefined, NOW).arc === "Expired");
		check("inventory: the Linux script reads the agent status (bounded to one line)", /echo "== arc"; if command -v azcmagent/.test(INV_DNF) && /grep -m1 'Agent Status' \| cut -c1-200/.test(INV_APT) && /== arc/.test(INV_PACMAN));
		check("inventory: the Windows script reads the agent status", /^"== arc"; try \{.*azcmagent.*Select-String 'Agent Status'.*'absent'.*\}$/m.test(INV_WINDOWS));
		// Final review M2: a hung agent is bounded on both systems (timeout under sudo, TERM at 20 s and KILL 5 s later; a
		// background job with Wait-Job -Timeout 20 on Windows).
		check("inventory: azcmagent show is bounded (Linux S timeout -k 5 20, under sudo; Windows Wait-Job -Timeout 20)",
			[INV_DNF, INV_APT, INV_PACMAN].every((s) => s.includes("S timeout -k 5 20 azcmagent show 2>/dev/null | grep -m1 'Agent Status'") && !/S azcmagent/.test(s))
			&& /^"== arc"; try \{.*Start-Job.*Wait-Job \$j -Timeout 20.*Remove-Job \$j -Force.*\}$/m.test(INV_WINDOWS));
		const wa = parseWindows(WIN.replace("== disks", `== arc\n${L("Connected")}\n== disks`), undefined, NOW);
		check("inventory: a Windows read parses the arc section; without it, unknown", wa.arc === "Connected" && parseWindows(WIN, undefined, NOW).arc === "unknown");
		const ok = entryFromRead(vmInfo("web-01"), "auto", "2026-12-01T12:00:00Z", { code: 0, out: `${DNF}== arc\n${L("Disconnected")}\n== end\n`, err: "" }, undefined, NOW).entry;
		const old: any = { ...ok }; delete old.arc;
		check("inventory: the entry carries arc; an entry stored before this change (no arc) still loads as unknown",
			ok.arc === "Disconnected" && viewOf({ entry: old }, {}, NOW, { month: null, result: null, detail: null }, undefined).arc === "unknown"
			&& viewOf({ entry: ok }, {}, NOW, { month: null, result: null, detail: null }, undefined).arc === "Disconnected");
	}
	// --- Sections and the dnf list.
	{
		const s = sections("junk\n== a 1\nx\n== a 2\ny\n== b\nz\n");
		check("inventory: sections keep the first of a repeated header (a guest cannot replace an earlier section)", s.get("a")?.value === "1" && s.get("a")!.lines.join() === "x" && s.get("b")!.lines.filter(Boolean).join() === "z");
		const l = parseDnfList(DNF.split("== updates\n")[1].split("== security")[0].split("\n").slice(1));
		check("inventory: dnf list reads wrapped names, skips notices and stops at Obsoleting Packages", l.length === 4 && l[2].name === "python3-a-really-long-package-name-for-wrapping" && l[2].version === "1.2.3-4.el10_3" && l[3].version === "2:9.1.083-26.el10_3" && !l.some((p) => p.name === "old-thing"),
			JSON.stringify(l.map((p) => p.name)));
	}
	// --- Linux parsers.
	{
		const d = parseLinux(DNF, undefined, NOW);
		check("inventory: dnf parse: pending 4, security 2 (by name), reboot needed, kernel current, last update", d.patch.manager === "dnf" && d.patch.pending === 4 && d.patch.security === 2 && d.patch.reboot_needed === true
			&& d.os.kernel_current === true && d.patch.last_update === new Date(1796073326_000).toISOString() && d.patch.pending_list.find((p) => p.name === "curl")?.security === true && d.patch.pending_list.find((p) => p.name === "vim-data")?.security === false && d.complete,
			JSON.stringify(d.patch).slice(0, 300));
		check("inventory: system sections: uptime, load, memory, disks (a mount with a space), failed units, ports with process",
			d.uptime_s === 178496 && d.load?.join() === "0.1,0.04,0.06" && d.memory?.total_mib === 3648 && d.memory?.available_mib === 2097 && d.disks.length === 3 && d.disks[2].mount === "/mnt/data store" && d.disks[1].used_pct === 64
			&& d.failed.join() === "nginx.service" && d.ports.length === 3 && d.ports[0].process === "sshd" && d.ports[1].proto === "udp" && d.ports[2].process === null, JSON.stringify({ d: d.disks, p: d.ports }));
		check("inventory: top processes leave out the collector's own young session and keep comm with spaces", !d.processes.top_cpu.some((p) => p.command === "sshd-session") && d.processes.top_cpu.length === 3 && d.processes.top_cpu[2].command === "Web Content" && d.processes.top_cpu[0].etime === "2-01:31:20",
			JSON.stringify(d.processes.top_cpu.map((p) => p.command)));
		check("inventory: unit states from systemctl show (with --timestamp=unix) and unit files", d.unit_states["sshd.service"]?.active === "active" && d.unit_states["sshd.service"]?.since === new Date(1796073323_000).toISOString()
			&& d.unit_states["nginx.service"]?.active === "failed" && d.unit_states["nginx.service"]?.since === null && d.unit_states["backup-sync.timer"]?.active === "inactive" && d.unit_states["backup-sync.timer"]?.enabled === "disabled");
		const a = parseLinux(APT, undefined, NOW);
		check("inventory: apt parse: pending 2, security 1 (-security suite), kernel behind, reboot required, lists age, dpkg time with the guest's zone",
			a.patch.manager === "apt" && a.patch.pending === 2 && a.patch.security === 1 && a.os.kernel_current === false && a.os.kernel_installed === "6.1.0-57-amd64" && a.patch.reboot_needed === true
			&& a.patch.source_age_h === Math.round((NOW - 1796112707_000) / 360_000) / 10 && a.patch.last_update === "2026-12-01T06:09:44.000Z" && a.failed.length === 0, JSON.stringify(a.patch).slice(0, 300));
		check("inventory: apt list lines", parseAptList(["Listing...", "x/stable-security 1 amd64 [upgradable from: 0]", "y/stable 2 all [upgradable from: 1]"]).map((p) => `${p.name}:${p.security}`).join() === "x:true,y:false");
		const p = parsePacman();
		function parsePacman() { return parseLinux(PACMAN, undefined, NOW); }
		check("inventory: pacman parse (synthetic, SET NOT TESTED on a guest): checkupdates count, security unknown, kernel gone means reboot, pacman.log time with offset",
			p.patch.manager === "pacman" && p.patch.pending === 2 && p.patch.security === null && p.os.kernel_current === false && p.patch.reboot_needed === true && p.os.kernel_installed === "6.12.4-arch1-1" && p.patch.last_update === "2026-11-20T08:00:00.000Z",
			JSON.stringify({ k: p.os, u: p.patch.last_update }));
		const pn = parseLinux(PACMAN_NO_TOOL, undefined, NOW);
		check("inventory: pacman without checkupdates: pending unknown (null) with a note, never 0", pn.patch.pending === null && pn.notes.some((n) => /checkupdates/.test(n)));
		const bad = parseLinux(DNF.replace("RC|100\n\ncurl", "RC|1\nError: Failed to download metadata\ncurl").replace("== security\nRC|100", "== security\nRC|1"), undefined, NOW);
		check("inventory: a failed dnf check-update is 'could not tell' (null) with its first error line, not 0", bad.patch.pending === null && bad.patch.security === null && bad.notes.some((n) => /exit 1\): Error: Failed to download/.test(n)), JSON.stringify(bad.notes));
	}
	// --- Windows parser.
	{
		const w = parseWindows(WIN, undefined, NOW);
		check("inventory: windows parse: pending from wu-result (search mode), security unknown, reboot pending from the registry, build, Defender age, hotfix date",
			w.patch.manager === "windows-update" && w.patch.pending === 2 && w.patch.security === null && w.patch.reboot_needed === true && w.windows?.reboot_pending === true && w.os.build === "17763.9487"
			&& w.windows?.defender_sig_age_days === 1 && w.windows?.last_hotfix === "2026-11-29T00:00:00.000Z" && w.patch.source_age_h === Math.round((NOW - Date.parse("2026-11-29T22:57:31.0476059Z")) / 360_000) / 10,
			JSON.stringify(w.patch).slice(0, 300));
		check("inventory: windows: scalar-or-list sections, young processes dropped, ports and disks, services as unit states",
			w.windows?.stopped_auto_services.join() === "sppsvc" && w.processes.top_cpu.length === 1 && w.processes.top_cpu[0].command === "svchost" && w.processes.top_mem[0].command === "sqlservr"
			&& w.ports.length === 3 && w.disks.length === 1 && w.disks[0].used_pct === 69 && w.uptime_s === 172800 && w.memory?.total_mib === 8192 && w.unit_states["w3svc"]?.active === "inactive" && w.unit_states["sshd"]?.active === "active",
			JSON.stringify({ p: w.processes, d: w.disks, u: w.uptime_s }));
		const inst = parseWindows(WIN.replace('\\"mode\\":\\"search\\"', '\\"mode\\":\\"install\\"'), undefined, NOW);
		const err = parseWindows(WIN.replace(/== defender\n.*\n/, "== defender\nERR Get-MpComputerStatus failed\n"), undefined, NOW);
		check("inventory: windows: an install-mode result gives no count; a failed section is a note, the rest still read", inst.patch.pending === null && err.windows?.defender_sig_age_days === null && err.notes.some((n) => /defender: Get-MpComputerStatus/.test(n)) && err.patch.pending === 2);
	}
	// --- Judging a read.
	{
		const vm = vmInfo("web-01");
		const ok = entryFromRead(vm, "auto", "2026-12-01T12:00:00.000Z", { code: 0, out: DNF, err: "" }, undefined, NOW);
		const un = entryFromRead(vm, "auto", "x", { code: 255, out: "", err: "ssh: connect to host 192.0.2.20 port 22: Connection timed out\r\n\u001b[2J" }, undefined, NOW);
		const cut = entryFromRead(vm, "auto", "x", { code: 1, out: DNF.split("== security")[0], err: "", incomplete: "time limit" }, undefined, NOW);
		const noEnd = entryFromRead(vm, "auto", "x", { code: 0, out: DNF.replace("== end\n", ""), err: "" }, undefined, NOW);
		const noMgr = entryFromRead(vm, "auto", "x", { code: 0, out: "hello\n== end\n", err: "" }, undefined, NOW);
		check("inventory: a read is ok, unreachable (ssh 255, printable detail), incomplete (limit or no end marker, what was read is kept) or failed (no manager section)",
			ok.entry.status === "ok" && un.entry.status === "unreachable" && !/[\u0000-\u001f]/.test(un.entry.detail ?? "") && cut.entry.status === "incomplete" && cut.entry.patch.pending === 4 && /time limit/.test(cut.entry.detail ?? "")
			&& noEnd.entry.status === "incomplete" && noMgr.entry.status === "failed", [ok, un, cut, noEnd, noMgr].map((x) => x.entry.status).join(","));
		const prev = storeRead(undefined, ok);
		const after = storeRead(prev, un);
		const again = storeRead(after, un);
		const back = storeRead(again, ok);
		check("inventory: a failed read keeps the last good collection under last_ok (also after two failures); a good read clears it", after.last_ok?.entry.status === "ok" && again.last_ok?.entry.status === "ok" && back.last_ok === undefined);
		const skipped = storeRead(prev, { entry: { ...ok.entry, status: "skipped", skipped_why: "not running (halted)" } });
		const v = viewOf(skipped, {}, NOW + 3600_000, { month: null, result: null, detail: null }, "auto");
		const old = viewOf(prev, {}, NOW + 8 * 3600_000, { month: null, result: null, detail: null }, "auto");
		const fresh = viewOf(prev, {}, NOW + 3600_000, { month: null, result: null, detail: null }, "auto");
		check("inventory: stale = collected over 7 h ago, or the last_ok copy; a skipped VM shows its last_ok", v.status === "skipped" && v.last_ok?.stale === true && v.last_ok?.last_ok === undefined && old.stale === true && fresh.stale === false && fresh.last_ok === undefined);
		check("inventory: skip reasons: sandbox, not running, no address, unknown distribution; Windows and dnf are targets",
			/sandbox/.test(skipWhy(vmInfo("sbx-alpha-01", { tags: ["sandbox"] }))) && /halted/.test(skipWhy(vmInfo("a", { power_state: "Halted" }))) && /no address/.test(skipWhy(vmInfo("a", { ip: null })))
			&& /no inventory script/.test(skipWhy(vmInfo("a", { distro: "gentoo" }))) && skipWhy(vmInfo("win-app-01", { tags: ["os:windows"], distro: null })) === "" && skipWhy(vmInfo("a")) === "");
	}
	// --- Watched units from remediation.json.
	{
		const cfg = { services: { "web-01": ["nginx", "chronyd.service", "bad name!"] }, watch_units: { "web-01": ["sshd", "nginx", "absent.service", 7], "db-01": "not-a-list" } };
		const w = watchedUnitsFor(cfg, "web-01");
		check("inventory: watched = services (restartable) + watch_units (not), merged, bad names and non-strings dropped",
			w.map((u) => `${u.unit}:${u.restartable}`).join() === "nginx:true,chronyd.service:true,sshd:false,absent.service:false", JSON.stringify(w));
		check("inventory: a missing or malformed key gives no units, never an error", watchedUnitsFor(cfg, "db-01").length === 0 && watchedUnitsFor({}, "web-01").length === 0 && watchedUnitsFor(undefined, "web-01").length === 0
			&& watchedUnitsFor({ services: [], watch_units: null }, "web-01").length === 0 && watchedUnitsFor({ services: { "web-01": "nginx" } }, "web-01").length === 0);
		const st = parseLinux(DNF, undefined, NOW).unit_states;
		const r = resolveWatched(w, st, "linux");
		check("inventory: watched units resolve 'nginx' as nginx.service, report a missing one as not-found, and unknown without states",
			r[0].active === "failed" && r[1].active === "active" && r[2].sub === "running" && r[3].sub === "not-found" && resolveWatched(w, undefined, "linux")[0].active === "unknown",
			JSON.stringify(r.map((x) => `${x.unit}=${x.active}/${x.sub}`)));
		const ws = resolveWatched([{ unit: "W3SVC", restartable: false }], parseWindows(WIN, undefined, NOW).unit_states, "windows");
		check("inventory: Windows watched services match without regard to case", ws[0].active === "inactive" && ws[0].sub === "stopped");
		const base = { keep_running: {}, services: {}, start_grace_min: 10, reboot_after_min: 15, snapshot_max_age_days: 14, patch_retry_hours: [10, 20] };
		check("inventory: the autopilot's remediationProblem accepts the new watch_units key (the autopilot keeps ignoring it)", remediationProblem({ ...base, watch_units: { "web-01": ["sshd"] } }) === undefined && remediationProblem({ ...base, watch_units: "junk" }) === undefined);
	}
	// --- Monthly result.
	{
		const log = [
			"=== 2026-12-09 03:30:00 patch-monthly start (dry-run=1 force=0, run day 9)", "targets: web-01", "=== dry run: nothing changed",
			"=== 2026-12-09 03:31:00 patch-monthly start (dry-run=0 force=0, run day 9)", "PREFLIGHT FAILED (1 checks): not patching; will retry at the next daily run",
			"=== 2026-12-10 03:30:00 patch-monthly start (dry-run=0 force=0, run day 9)",
			"targets: web-01 db-01 build-arch-01 web-01b; windows: win-app-01", "not handled automatically: none",
			"--- 03:31:00 web-01", "  03:31:01 web-01: before: x", "  PATCH_OK web-01 uuid-web-01 kernel 6.12.0",
			"--- 03:40:00 db-01", "  PATCH_FAILED db-01: dnf upgrade failed (snapshot s kept)",
			"--- 03:50:00 build-arch-01", "  PATCH_FAILED build-arch-01: read the news above (and do any manual step) then re-run with --news-read",
			"--- 03:55:00 web-01b", "  PATCH_FAILED web-01b: VM not running or no IP reported",
			"--- 04:00:00 win-app-01 (windows)", "  PATCH_OK win-app-01 17763.9500",
			"=== 2026-12-10 05:00:00 done. ok: web-01 (6.12.0), win-app-01 (17763.9500); failed: db-01: x; web-01b: y; waiting on Arch news review: build-arch-01; manual: none",
			'=== 2026-12-10 05:00:00 result {"failed":["db-01","web-01b"]}', ""].join("\n");
		const plans = [{ verb: "rb_patch", status: "done", resolved: { vm: "web-01b" }, job: { finished: new Date(2026, 11, 10, 11).toISOString() } }];
		const m = (vm: string) => monthlyFor(vm, "patch-2026-12.log", log, plans, h);
		check("inventory: monthly result per VM from the last real run: ok, failed, retried_ok, news_wait, Windows ok, not_targeted",
			m("web-01").result === "ok" && m("db-01").result === "failed" && /dnf upgrade failed/.test(m("db-01").detail ?? "") && m("web-01b").result === "retried_ok" && m("build-arch-01").result === "news_wait"
			&& m("win-app-01").result === "ok" && m("gw-01").result === "not_targeted" && m("web-01").month === "2026-12",
			["web-01", "db-01", "web-01b", "build-arch-01", "win-app-01", "gw-01"].map((v) => `${v}=${m(v).result}`).join(" "));
		// 2026-12-12: patch-OK records (a patch run by hand, patch-ok.jsonl). A news_wait VM with a record after the run's
		// result line reads retried_ok; one before it (the run's own time) does not. A failed VM with a record counts only
		// when the record's uuid matches the run's failed_uuids entry (a rebuilt VM under the old name does not).
		const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";
		const logU = log.replace('{"failed":["db-01","web-01b"]}', `{"failed":["db-01","web-01b"],"failed_uuids":["${U1}",""]}`);
		const after = new Date(2026, 11, 11, 9).toISOString(), before = new Date(2026, 11, 10, 4).toISOString();
		const rec = (vm: string, at: string, uuid = U2) => ({ at, vm, uuid, kind: "linux" });
		const mr = (vm: string, recs: any[], text = log) => monthlyFor(vm, "patch-2026-12.log", text, [], h, undefined, recs).result;
		check("inventory: a news_wait VM patched OK by hand after the run reads retried_ok; a record from before the result line, or for another VM, does not",
			mr("build-arch-01", [rec("build-arch-01", after)]) === "retried_ok" && mr("build-arch-01", [rec("build-arch-01", before)]) === "news_wait"
			&& mr("build-arch-01", [rec("web-01", after)]) === "news_wait" && mr("build-arch-01", []) === "news_wait",
			[mr("build-arch-01", [rec("build-arch-01", after)]), mr("build-arch-01", [rec("build-arch-01", before)])].join(" "));
		check("inventory: a failed VM patched OK by hand counts only with the run's uuid (where the run had one); name only where it had none",
			mr("db-01", [rec("db-01", after, U1)], logU) === "retried_ok" && mr("db-01", [rec("db-01", after, U2)], logU) === "failed"
			&& mr("web-01b", [rec("web-01b", after, U2)], logU) === "retried_ok" && mr("db-01", [rec("db-01", after, U2)]) === "retried_ok",
			[mr("db-01", [rec("db-01", after, U1)], logU), mr("db-01", [rec("db-01", after, U2)], logU), mr("web-01b", [rec("web-01b", after, U2)], logU)].join(" "));
		const dryOnly = monthlyFor("web-01", "patch-2026-12.log", log.split("=== 2026-12-09 03:31:00")[0], [], h);
		check("inventory: a log with dry runs only gives no result (never not_targeted); no log gives nulls", dryOnly.result === null && dryOnly.month === "2026-12" && /dry runs only/.test(dryOnly.detail ?? "")
			&& monthlyFor("web-01", null, "", [], h).month === null);
	}
	// --- Policy, whole-word names, activity.
	{
		const xo = "192.0.2.8";
		check("inventory: policy: sandbox tag, the XO VM (by address) and distributions the monthly run skips are manual, no-auto-patch tag, else auto",
			policyOf({ ip: "192.0.2.5", tags: ["sandbox", "no-auto-patch"], distro: "rocky" }, xo) === "sandbox" && policyOf({ ip: xo, tags: [], distro: "debian" }, xo) === "manual"
			&& policyOf({ ip: "192.0.2.6", tags: ["no-auto-patch"], distro: "rocky" }, xo) === "no-auto-patch" && policyOf({ ip: "192.0.2.6", tags: [], distro: "debian" }, xo) === "manual"
			&& policyOf({ ip: "192.0.2.6", tags: ["os:windows"], distro: null }, xo) === "auto" && policyOf({ ip: "192.0.2.6", tags: [], distro: "rhel" }, xo) === "auto");
		const yes = ["patched web.", "`web`: ok", "web (Running)", "web", "VM web, then"], no = ["web-01", "webby", "web.sh", "lab.web", "web_1", "zweb", "web/x", "Web"];
		check("inventory: a VM is named as a whole word (not inside web-01, web.sh, lab.web, webby; case-sensitive)", yes.every((t) => namesVm(t, "web")) && no.every((t) => !namesVm(t, "web")),
			JSON.stringify({ missed: yes.filter((t) => !namesVm(t, "web")), wrong: no.filter((t) => namesVm(t, "web")) }));
		const plans = [
			{ id: "p-1", verb: "vm_clean_reboot", status: "done", summary: "Reboot web cleanly", created: "2026-12-01T10:00:00Z", resolved: { vm: "web" }, job: { finished: "2026-12-01T10:01:00Z" } },
			{ id: "p-2", verb: "vm_build", status: "denied", summary: "Build web", created: "2026-12-01T11:00:00Z", resolved: { name: "web" } },
			{ id: "p-3", verb: "vm_start", status: "done", summary: "Start web-01", created: "2026-12-01T12:00:00Z", resolved: { vm: "web-01" } }, null,
			...Array.from({ length: 25 }, (_, i) => ({ id: `p-x${i}`, verb: "snapshot_create", status: "done", summary: "s", created: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z`, resolved: { vm: "web" } })),
		];
		const entries = [{ day: "2026-11-30", text: "**10:00 x** web-01 started" }, { day: "2026-11-30", text: "**11:00 y** rebooted web." }, { day: "2026-12-01", text: "**09:00 z** web: ok" }];
		const a = activityFrom("web", plans, entries);
		check("inventory: activity: the VM's plans (vm or name), newest first, max 20, finished time; LOG.md entries naming it, newest first",
			a.plans.length === 20 && a.plans[0].id === "p-2" && a.plans[0].finished === null && a.plans[1].finished === "2026-12-01T10:01:00Z" && !a.plans.some((p) => p.id === "p-3")
			&& a.log.length === 2 && a.log[0].text.includes("z") && a.log[1].text.includes("rebooted"), JSON.stringify({ p: a.plans.slice(0, 3).map((p) => p.id), l: a.log.map((e) => e.day) }));
	}
	// --- Review fixes (2026-12-01): listings read whole, keys a guest chooses, missing numbers.
	{
		// Fix 1: a failed, missing or cut-off unit/service listing resolves watched units as "unknown", never "not-found".
		const winErr = parseWindows(WIN.replace(/== services\n.*\n/, "== services\nERR Get-CimInstance failed\n"), undefined, NOW);
		const winMiss = parseWindows(WIN.replace(/== services\n.*\n/, ""), undefined, NOW);
		const linNoId = parseLinux(DNF.replace(UNITS, "garbage\n"), undefined, NOW);
		const linCut = parseLinux(DNF.split("== unit_files")[0], undefined, NOW);
		const w = (st: any, kind: "linux" | "windows", unit: string) => resolveWatched([{ unit, restartable: false }], st, kind)[0];
		check("inventory fix 1: an errored, missing or cut-off unit or service listing gives no unit states; watched units are unknown, not not-found",
			winErr.unit_states === undefined && winMiss.unit_states === undefined && linNoId.unit_states === undefined && linCut.unit_states === undefined
			&& w(winErr.unit_states, "windows", "W3SVC").active === "unknown" && w(linCut.unit_states, "linux", "nginx").active === "unknown"
			&& w(parseLinux(DNF, undefined, NOW).unit_states, "linux", "absent.service").sub === "not-found",
			JSON.stringify([w(winErr.unit_states, "windows", "W3SVC"), w(linCut.unit_states, "linux", "nginx")]));
		// Fix 2: unit, service and VM names such as __proto__ and constructor are ordinary keys.
		const evilUnits = parseLinux(DNF.replace("Id=chronyd.service", "Id=__proto__").replace("backup-sync.timer", "constructor"), undefined, NOW).unit_states!;
		const evilWin = parseWindows(WIN.replace('"sshd|Running|Auto"', '"__proto__|Running|Auto"'), undefined, NOW).unit_states!;
		const proto = (Object.prototype as any).active === undefined && ({} as any).sub === undefined;
		check("inventory fix 2: unit and service names __proto__ / constructor are plain entries; an absent constructor is not-found, never Object's",
			proto && Object.getPrototypeOf(evilUnits) === null && w(evilUnits, "linux", "__proto__").active === "active" && w(evilUnits, "linux", "constructor").enabled === "disabled"
			&& w(parseLinux(DNF, undefined, NOW).unit_states, "linux", "constructor").sub === "not-found" && w(evilWin, "windows", "__proto__").active === "active" && w(evilWin, "windows", "constructor").sub === "not-found",
			JSON.stringify([w(evilUnits, "linux", "__proto__"), w(evilUnits, "linux", "constructor")]));
		// Fix 3: a missing section is null, not 0.
		const noUp = parseLinux(DNF.replace(/== uptime\n.*\n/, "== uptime\n\n").replace(/== meminfo\n(.*\n){2}/, ""), undefined, NOW);
		const winNoMem = parseWindows(WIN.replace('"total_kb":8388608', '"total_kb":""'), undefined, NOW);
		check("inventory fix 3: a missing uptime or memory is null, never 0", noUp.uptime_s === null && noUp.memory === null && winNoMem.memory === null, JSON.stringify({ u: noUp.uptime_s, m: winNoMem.memory }));
		check("inventory fix 6: VMs being patched: rb_patch or patch_vm plans executing or approved; not done, denied or other verbs",
			[...patchingVms([{ verb: "rb_patch", status: "executing", resolved: { vm: "a" } }, { verb: "patch_vm", status: "approved", resolved: { vm: "b" } }, { verb: "patch_vm", status: "done", resolved: { vm: "c" } },
				{ verb: "vm_clean_reboot", status: "executing", resolved: { vm: "d" } }, { verb: "rb_patch", status: "denied", resolved: { vm: "e" } }, null, "x"])].sort().join() === "a,b");
	}
	// --- Summary counts.
	{
		const vm = vmInfo("web-01");
		const e1 = viewOf(storeRead(undefined, entryFromRead(vm, "auto", new Date(NOW).toISOString(), { code: 0, out: DNF, err: "" }, undefined, NOW)), { services: { "web-01": ["nginx"] } }, NOW, { month: "2026-12", result: "ok", detail: null }, "auto");
		const e2 = viewOf(storeRead(undefined, entryFromRead(vmInfo("db-01", { distro: "debian" }), "manual", new Date(NOW).toISOString(), { code: 0, out: APT, err: "" }, undefined, NOW)), {}, NOW, { month: "2026-12", result: "failed", detail: null }, "manual");
		const e3 = viewOf(storeRead(undefined, entryFromRead(vmInfo("gw-01"), "auto", new Date(NOW).toISOString(), { code: 255, out: "", err: "timeout" }, undefined, NOW)), {}, NOW, { month: null, result: null, detail: null }, "auto");
		const s = summaryOf([e1, e2, e3], "2026-12");
		check("inventory: summary counts VMs per condition", s.vms === 3 && s.collected === 2 && s.unreachable === 1 && s.patched_this_month === 1 && s.patch_failed === 1 && s.pending_updates === 2 && s.security_updates === 2
			&& s.reboot_pending === 2 && s.kernel_behind === 1 && s.failed_units === 1 && s.watched_down === 1, JSON.stringify(s));
	}
	// --- Roadmap 2.7 (R4): a restore-test copy is never read and never shown, even when it looks like a perfect target
	// (running Rocky with an address and its source's tags). It is not in the stored inventory, the status view, or a
	// refresh by its name (404, as for a name XO does not know).
	{
		const dir = mkdtempSync(join(tmpdir(), "vmh000-inventory-rst-"));
		try {
			let t = NOW, readNames: string[] = [];
			const copy = vmInfo("[restore test] web-01", { uuid: "uuid-copy", tags: ["restore-test", "no-auto-patch", "maintenance"] });
			const list = [vmInfo("web-01"), copy];
			class VE extends Error { status: number; constructor(s: number, m: string) { super(m); this.status = s; } }
			const inv = createInventory({
				stateDir: dir, now: () => t, listVms: async () => list,
				read: async (vm: InvVmInfo): Promise<RunResult> => { readNames.push(vm.name); return { code: 0, out: DNF, err: "" }; },
				remediation: () => ({}), patchLog: () => null, plans: () => [],
				patchLockHeld: () => false, monthly: h, xoIp: "192.0.2.8", clean: (x: string, n: number) => x.slice(0, n), VerbError: VE, log: () => {},
			});
			t += 3 * 60_000;
			const r = await inv.tick();
			const st = await inv.status();
			const stored = Object.keys(JSON.parse(readFileSync(join(dir, "inventory", "latest.json"), "utf8")).vms);
			let refreshCode = "ok";
			t += 10 * 60_000;
			try { await inv.refresh(copy.name); } catch (e: any) { refreshCode = String(e?.status ?? e?.message); }
			check("inventory (2.7): a restore-test copy is never read, stored or listed; a refresh by its name is 404",
				r === "ran" && JSON.stringify(readNames) === '["web-01"]' && JSON.stringify(stored) === '["web-01"]' && st.vms.map((v) => v.vm).join() === "web-01" && refreshCode === "404",
				JSON.stringify({ r, readNames, stored, vms: st.vms.map((v) => v.vm), refreshCode }));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
	// --- The collector: schedule, refresh rules, patch.lock, storage. Fake clock, fake reads, scratch folder.
	{
		const dir = mkdtempSync(join(tmpdir(), "vmh000-inventory-selftest-"));
		try {
			let t = NOW, lock = false, reads = 0, gate: (() => void) | undefined, holdReads = false, patchText: string | null = null, planList: any[] = [];
			const list = [vmInfo("web-01"), vmInfo("db-01", { distro: "debian", tags: [] }), vmInfo("win-app-01", { tags: ["os:windows"], distro: null }), vmInfo("sbx-alpha-01", { tags: ["sandbox"] }), vmInfo("gw-01", { power_state: "Halted" })];
			class VE extends Error { status: number; constructor(s: number, m: string) { super(m); this.status = s; } }
			const deps = {
				stateDir: dir, now: () => t, listVms: async () => list,
				read: async (vm: InvVmInfo, fam: string): Promise<RunResult> => {
					reads++;
					if (vm.tags.includes("sandbox")) throw new Error("a sandbox was read");
					if (holdReads) await new Promise<void>((r) => { gate = r; });
					if (vm.name === "db-01" && reads > 3) return { code: 255, out: "", err: "no route" };
					return { code: 0, out: fam === "windows" ? WIN : fam === "apt" ? APT : DNF, err: "" };
				},
				remediation: () => ({ services: { "web-01": ["nginx"] }, watch_units: { "web-01": ["sshd"] } }),
				patchLog: () => (patchText ? { name: "patch-2026-12.log", text: patchText } : null), plans: () => planList,
				patchLockHeld: () => lock, monthly: h, xoIp: "192.0.2.8", clean: (x: string, n: number) => x.slice(0, n), VerbError: VE, log: () => {},
			};
			const inv = createInventory(deps);
			const r0 = await inv.tick();
			t += 3 * 60_000;
			lock = true;
			const r1 = await inv.tick();
			lock = false;
			const r2 = await inv.tick();
			const st = await inv.status();
			check("inventory: the first run waits 3 min after start, waits while patch.lock is held, then reads only the targets (never a sandbox)",
				r0 === "not due" && r1 === "patch run" && r2 === "ran" && reads === 3 && st.summary.collected === 3 && st.summary.skipped === 2 && st.vms.length === 5, `${r0}/${r1}/${r2}, ${reads} reads`);
			const web = st.vms.find((v) => v.vm === "web-01")!;
			check("inventory: the watched units come from remediation.json at read time", web.units.watched.map((w) => `${w.unit}:${w.active}:${w.restartable}`).join() === "nginx:failed:true,sshd:active:false", JSON.stringify(web.units.watched));
			check("inventory: latest.json is written atomically and read back by a new instance (survives a restart)", existsSync(join(dir, "inventory", "latest.json")) && !existsSync(join(dir, "inventory", `latest.json.tmp-${process.pid}`))
				&& Object.keys(JSON.parse(readFileSync(join(dir, "inventory", "latest.json"), "utf8")).vms).length === 5 && (await createInventory(deps).status()).summary.collected === 3);
			t += 60_000;
			check("inventory: not due again within 6 h", (await inv.tick()) === "not due" && Date.parse(st.next_run) === NOW + 3 * 60_000 + 6 * 3600_000, st.next_run);
			const code = async (f: () => Promise<unknown>) => { try { await f(); return "ok"; } catch (e: any) { return String(e?.status ?? e?.message); } };
			check("inventory: refresh: 429 for the same scope within 2 min; 404 for an unknown VM; 400 for a bad name", (await code(() => inv.refresh())) === "429" && (await code(() => inv.refresh("nope"))) === "404" && (await code(() => inv.refresh("a/b"))) === "400");
			lock = true;
			check("inventory: refresh: 409 while patch.lock is held", (await code(() => inv.refresh("web-01"))) === "409");
			lock = false;
			holdReads = true;
			const started = await inv.refresh("db-01") as any;
			const busy = await code(() => inv.refresh());
			const busyTick = await inv.tick();
			gate?.(); holdReads = false;
			for (let i = 0; i < 50 && inv.isRunning(); i++) await new Promise((r) => setTimeout(r, 5));
			const again = await code(() => inv.refresh("db-01"));
			const db = (await inv.one("db-01"))!;
			check("inventory: refresh of one VM starts at once ({started, vms}); 409 while it runs; then 429 for that VM; its failed read keeps last_ok",
				started.started === true && started.vms.join() === "db-01" && busy === "409" && busyTick === "running" && again === "429" && db.status === "unreachable" && db.last_ok?.status === "ok" && db.last_ok?.stale === true,
				`${busy}/${busyTick}/${again}/${db.status}`);
			t += 3 * 60_000;
			check("inventory: another VM's refresh is a different scope (not 429)", (await code(() => inv.refresh("win-app-01"))) === "ok");
			for (let i = 0; i < 50 && inv.isRunning(); i++) await new Promise((r) => setTimeout(r, 5));
			// The result line is in the Mac's local time (patch-monthly.sh): written 2 min after the last full run started.
			const loc = (ms: number) => { const x = new Date(ms), p = (n: number) => String(n).padStart(2, "0"); return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(x.getMinutes())}:${p(x.getSeconds())}`; };
			patchText = `=== ${loc(NOW + 4 * 60_000)} patch-monthly start (dry-run=0 force=0, run day 9)\n=== ${loc(NOW + 5 * 60_000)} result {"failed":[]}\n`;
			check("inventory: a monthly run's result newer than the last collection makes a run due at the next check", (await inv.tick()) === "ran");
			check("inventory: ... and only once", (await inv.tick()) === "not due");
			t += 7 * 3600_000;
			check("inventory: due again after 6 h", (await inv.tick()) === "ran");
			// Fix 6: a VM a patch plan is changing is skipped (keeps last_ok) and its refresh is 409.
			planList = [{ id: "p-r", verb: "rb_patch", status: "executing", resolved: { vm: "web-01" } }];
			t += 3 * 60_000;
			const refusePatch = await code(() => inv.refresh("web-01"));
			t += 7 * 3600_000;
			await inv.tick();
			const wp = (await inv.one("web-01"))!;
			check("inventory fix 6: a VM under an rb_patch/patch_vm plan is skipped (patching in progress) with its last_ok; its refresh is 409",
				refusePatch === "409" && wp.status === "skipped" && /patching in progress/.test(wp.skipped_why ?? "") && wp.last_ok?.status === "ok", `${refusePatch}, ${wp.status}`);
			planList = [];
			// Fix 7: a VM missing from XO's list is kept as skipped for one more full run, then dropped.
			const gone = list.splice(list.findIndex((v) => v.name === "win-app-01"), 1);
			t += 7 * 3600_000;
			await inv.tick();
			const kept = await inv.one("win-app-01");
			t += 7 * 3600_000;
			await inv.tick();
			const dropped = await inv.one("win-app-01");
			check("inventory fix 7: a VM missing from XO's list is kept one full run (skipped, last_ok kept), then dropped",
				kept?.status === "skipped" && kept?.skipped_why === "not in XO's list" && kept?.last_ok?.status === "ok" && kept?.kind === "windows" && dropped === undefined, `${kept?.status}/${kept?.skipped_why}, then ${dropped?.status ?? "gone"}`);
			list.push(...gone);
			// Fix 2 (VM names) and fix 8 (damaged records): a VM called "constructor" is stored and read like any other; a
			// latest.json with damaged records loads without them, and reads do not fail.
			list.push(vmInfo("constructor"));
			t += 7 * 3600_000;
			await inv.tick();
			const ctor = await inv.one("constructor");
			const file = join(dir, "inventory", "latest.json");
			const good = JSON.parse(readFileSync(file, "utf8"));
			good.vms["bad-1"] = { entry: 5 }; good.vms["bad-2"] = null; good.vms["bad-3"] = { entry: { uuid: "x" } }; good.vms["bad-4"] = { entry: { vm: "bad-4" }, last_ok: { entry: "x" } };
			writeFileSync(file, JSON.stringify(good));
			const logged: string[] = [];
			const re = createInventory({ ...deps, log: (l: string) => logged.push(l) });
			let st2: any; try { st2 = await re.status(); } catch (e: any) { st2 = String(e?.message); }
			check("inventory fix 2 and 8: a VM called constructor is stored and read; damaged records in latest.json are dropped and logged, reads still answer",
				ctor?.status === "ok" && ctor?.vm === "constructor" && typeof st2 === "object" && Object.keys(re.stored().vms).filter((k) => k.startsWith("bad-")).length === 0 && logged.some((l) => /4 damaged record/.test(l))
				&& st2.vms.some((v: any) => v.vm === "constructor" && v.status === "ok"), `${ctor?.status}, ${typeof st2 === "object" ? "answered" : st2}, ${logged.join(" | ")}`);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
}
