// sbx-test.ts: unit tests for the `sbx` command's pure parts (sbx/lib.ts, phase 11): argument parsing, the ssh config and
// known_hosts it writes (strict host keys, one owner only, the jump hop pinned), certificate freshness, the status view.
// Run: node projects/management-agent/sbx/sbx-test.ts   (PASS/FAIL per check; exit 1 on a failure). Test values only.
import { certFresh, checkDistro, flattenStatus, knownHosts, parseArgs, sshConfig, statusLine, validOwner } from "./lib.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `: ${detail}` : ""}`); if (!ok) fails++; };

// --- arguments ---
const a = parseArgs(["new", "sbx-a", "--profile", "dev", "--wait", "--cpus=4"]);
check("args: command, positional, valued and bare flags, --x=y", a.cmd === "new" && a.pos[0] === "sbx-a" && a.flags.profile === "dev" && a.flags.wait === true && a.flags.cpus === "4", JSON.stringify(a));
const e = parseArgs(["exec", "sbx-a", "--", "ls", "-la", "--color"]);
check("args: everything after -- is the remote command, untouched", e.cmd === "exec" && e.pos[0] === "sbx-a" && JSON.stringify(e.rest) === '["ls","-la","--color"]' && !("color" in e.flags), JSON.stringify(e));
const g = parseArgs(["--owner", "pi", "ls", "--json"]);
check("args: global --owner before the command", g.cmd === "ls" && g.flags.owner === "pi" && g.flags.json === true, JSON.stringify(g));
check("args: no command = help", parseArgs([]).cmd === "help");
check("owner names: valid and refused", validOwner("claude-code") && validOwner("pi") && !validOwner("Pi") && !validOwner("9x") && !validOwner("a b") && !validOwner("triage") && !validOwner("watch"));

// --- ssh config and known hosts ---
const S = (o: Partial<any>) => ({ name: "sbx-a", owner: "alpha", ip: "192.0.2.110", host_key: "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", ca_trusted: true, power_state: "Running", ...o });
const list = [S({}), S({ name: "sbx-b", ip: "192.0.2.111" }), S({ name: "sbx-other", owner: "beta" }), S({ name: "sbx-old", ca_trusted: false }), S({ name: "sbx-nokey", host_key: null })];
const paths = { dir: "/home/u/.ssh/vmh000-sbx", key: "/home/u/.ssh/vmh000-sbx/alpha_ed25519", cert: "/home/u/.ssh/vmh000-sbx/alpha_ed25519-cert.pub", known: "/home/u/.ssh/vmh000-sbx/known_hosts" };
const cfg = sshConfig("alpha", list, "198.51.100.9", paths);
check("ssh config: one Host block per own, reachable sandbox (not another owner's, not pre-phase-11, not keyless)",
	/^Host sbx-sbx-a$/m.test(cfg) && /^Host sbx-sbx-b$/m.test(cfg) && !/sbx-other|sbx-old|sbx-nokey/.test(cfg), cfg);
check("ssh config: strict host keys by alias, ed25519 only, own key and certificate only",
	!/StrictHostKeyChecking (no|accept-new)/.test(cfg) && (cfg.match(/StrictHostKeyChecking yes/g) ?? []).length >= 2 && /HostKeyAlias sbx-sbx-a/.test(cfg) && /HostKeyAlgorithms ssh-ed25519/.test(cfg)
	&& /IdentitiesOnly yes/.test(cfg) && cfg.includes(`CertificateFile ${paths.cert}`) && cfg.includes(`IdentityFile ${paths.key}`));
check("ssh config: the jump hop is pinned too and forwards to the sandbox only (-W %h:%p jump@<agent-gw>)",
	/ProxyCommand ssh -F none .*-o HostKeyAlias=vmh000-sbx-jump .*-o StrictHostKeyChecking=yes .*-W %h:%p jump@198\.51\.100\.9/.test(cfg), cfg);
check("ssh config: no agent or X11 forwarding", /ForwardAgent no/.test(cfg) && /ForwardX11 no/.test(cfg));
const kh = knownHosts("alpha", list, "ssh-ed25519 AAAAJUMP");
check("known hosts: own sandboxes by alias, plus the jump host", kh.includes(`sbx-sbx-a ssh-ed25519 ${S({}).host_key}`) && kh.includes("vmh000-sbx-jump ssh-ed25519 AAAAJUMP") && !kh.includes("sbx-other") && !kh.includes("sbx-nokey"), kh);
let threw = false; try { knownHosts("alpha", list, "ssh-rsa AAAA"); } catch { threw = true; }
check("known hosts: a jump key that is not ed25519 is refused", threw);
let bad = false; try { sshConfig("alpha", [S({ name: "x\nProxyCommand evil" })], "198.51.100.9", paths); } catch { bad = true; }
check("ssh config: a sandbox name or address that could inject config lines is refused", bad && (() => { try { sshConfig("alpha", [S({ ip: "192.0.2.4 -oProxyCommand=x" })], "198.51.100.9", paths); return false; } catch { return true; } })());

// --- certificate freshness ---
const now = Date.parse("2026-12-04T18:00:00Z");
check("certificate: fresh with more than 30 min left, stale with less, missing = stale",
	certFresh("2026-12-04T19:00:00.000Z", now) && !certFresh("2026-12-04T18:20:00.000Z", now) && !certFresh(null, now) && !certFresh("garbage", now));

// --- status view ---
const st = flattenStatus({ ...S({}), profile: "dev", template_age_days: 2, created: "2026-12-04T10:00Z", expires: null, expired: false, last_access: null,
	egress_1h: { allow: 3, drop: 1, lan_drop: 0 }, metrics: { cpu_pct: 4.5, memory_used_mib: 300, memory_total_mib: 4096, net_rx_bps: 10, net_tx_bps: 20, disk_read_bps: 0, disk_write_bps: 5, window_s: 60 } });
check("status: figures flattened to the top level with the lifetime fields",
	["profile", "template_age_days", "created", "expires", "cpu_pct", "memory_used_mib", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps", "egress_1h", "last_access"].every((k) => k in st) && st.cpu_pct === 4.5, JSON.stringify(st));
const line = statusLine(st);
check("status: one table line names state, profile and figures", line.includes("sbx-a") && line.includes("Running") && line.includes("dev") && /4\.5 ?%/.test(line), line);
check("distro for the profile checks", checkDistro("rocky") === "rocky10" && checkDistro("Rocky Linux 10.3") === "rocky10" && checkDistro("arch") === "arch" && checkDistro("ubuntu") === "ubuntu2404" && checkDistro("Ubuntu 24.04.4 LTS") === "ubuntu2404" && checkDistro(null) === "rocky10");

if (fails) { console.log(`sbx-test: ${fails} FAILED`); process.exit(1); }
console.log("sbx-test: all passed");
