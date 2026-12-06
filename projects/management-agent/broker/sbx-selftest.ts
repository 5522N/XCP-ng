// sbx-selftest.ts: phase 11 (PHASE11.md) broker checks for harness access and sandbox monitoring:
//   sbxaccess.ts  the per-owner certificates (request validation; a REAL signature with a throw-away CA made here,
//                 read back with ssh-keygen -L: principal, validity, key id, extensions; the CA key file removed)
//   sbxmon.ts     figures from XO's stats (dom0's view), egress counts from agent-gw's log, lifetime and template age
//                 from tags, the access record, and the findings the sandboxes duty reports.
// Called from broker.ts --selftest; prints through its check(). Offline: a scratch folder only, test values only.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessRecord, DEFAULT_TTL_MIN, lastAccess, MAX_TTL_MIN, principalFor, signCertificate, validateAccessBody } from "./sbxaccess.ts";
import { EgressCounter, lifecycleFromTags, metricsFromStats, sandboxFindings, staleDays, TEMPLATE_STALE_DAYS } from "./sbxmon.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;
const T0 = Date.parse("2026-12-04T18:00:00Z");

export async function sbxSelftest(check: Check): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "sbx-selftest-"));
	try {
		// --- sbxaccess: request validation --------------------------------------------------------------------------
		execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test-ca", "-f", join(dir, "ca")]);
		execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "harness@test", "-f", join(dir, "user")]);
		execFileSync("ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-N", "", "-f", join(dir, "rsa")]);
		const userPub = readFileSync(join(dir, "user.pub"), "utf8").trim();
		const caPub = readFileSync(join(dir, "ca.pub"), "utf8").trim();
		const refuse = (label: string, body: unknown, re: RegExp) => {
			let msg = ""; try { validateAccessBody(body, caPub); } catch (e) { msg = (e as Error).message; }
			check(`sbx access: refused: ${label}`, re.test(msg), msg || "accepted");
		};
		const ok = validateAccessBody({ public_key: userPub }, caPub);
		check("sbx access: a plain ed25519 key is accepted with the default lifetime", ok.ttlMin === DEFAULT_TTL_MIN && ok.publicKey.startsWith("ssh-ed25519 "), JSON.stringify(ok));
		check("sbx access: lifetime 1 minute and the maximum are accepted", validateAccessBody({ public_key: userPub, ttl_min: 1 }, caPub).ttlMin === 1 && validateAccessBody({ public_key: userPub, ttl_min: MAX_TTL_MIN }, caPub).ttlMin === MAX_TTL_MIN);
		refuse("over 8 hours", { public_key: userPub, ttl_min: MAX_TTL_MIN + 1 }, /ttl_min/);
		refuse("a fractional lifetime", { public_key: userPub, ttl_min: 2.5 }, /ttl_min/);
		refuse("no key", {}, /public_key/);
		refuse("an RSA key", { public_key: readFileSync(join(dir, "rsa.pub"), "utf8").trim() }, /ed25519/);
		refuse("two keys on two lines", { public_key: `${userPub}\n${userPub}` }, /one line|ed25519/);
		refuse("options in front of the key", { public_key: `command="sh" ${userPub}` }, /ed25519/);
		refuse("a blob that is not an ed25519 key", { public_key: "ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABAQ" }, /not an ed25519 key/);
		refuse("the CA's own key", { public_key: caPub }, /CA/);
		check("sbx access: principal per owner", principalFor("claude-code") === "sbx-claude-code");

		// --- sbxaccess: a real signature with the throw-away CA ------------------------------------------------------
		const caB64 = readFileSync(join(dir, "ca")).toString("base64");
		const before = readdirSync(tmpdir()).filter((f) => f.startsWith("sbxca-")).length;
		const cert = await signCertificate(caB64, { owner: "alpha", sandbox: "sbx-a-01", publicKey: userPub, ttlMin: 30, now: Date.now() });
		writeFileSync(join(dir, "user-cert.pub"), `${cert.certificate}\n`);
		const L = execFileSync("ssh-keygen", ["-L", "-f", join(dir, "user-cert.pub")], { encoding: "utf8" });
		check("sbx access: certificate is a user certificate signed by the CA", /Type: ssh-ed25519-cert-v01@openssh.com user certificate/.test(L) && L.includes(execFileSync("ssh-keygen", ["-lf", join(dir, "ca.pub")], { encoding: "utf8" }).split(" ")[1]), L.split("\n").slice(0, 4).join(" | "));
		check("sbx access: one principal, sbx-<owner>", /Principals: \n\s+sbx-alpha\n\s+Critical/.test(L), L);
		check("sbx access: key id names owner, sandbox and time", cert.key_id.startsWith("sbx:alpha:sbx-a-01:") && L.includes(`Key ID: "${cert.key_id}"`));
		check("sbx access: only pty and port forwarding (no agent, X11 or user rc)", /Extensions: \n\s+permit-port-forwarding\n\s+permit-pty\n?\s*$/.test(L.slice(L.indexOf("Extensions:"))), L.slice(L.indexOf("Extensions:")));
		const span = Date.parse(cert.valid_before) - Date.parse(cert.valid_after);
		check("sbx access: valid from 5 min back to the asked lifetime", span === 35 * 60_000 && Date.parse(cert.valid_before) - Date.now() <= 30 * 60_000 + 5_000, `${cert.valid_after} .. ${cert.valid_before}`);
		check("sbx access: the CA key's temporary file is gone after signing", readdirSync(tmpdir()).filter((f) => f.startsWith("sbxca-")).length === before);
		let badCa = ""; try { await signCertificate("bm90IGEga2V5", { owner: "alpha", sandbox: "s", publicKey: userPub, ttlMin: 5, now: Date.now() }); } catch (e) { badCa = (e as Error).message; }
		check("sbx access: a broken CA key fails without printing it", /signing failed/.test(badCa) && !badCa.includes("bm90IGEga2V5"), badCa);

		// --- sbxaccess: the access record (last access per sandbox) --------------------------------------------------
		const rec = join(dir, "sbx-access.jsonl");
		accessRecord(rec, { at: "2026-12-04T17:00:00.000Z", owner: "alpha", sandbox: "sbx-a-01", key_id: "k1", valid_before: "2026-12-04T21:00:00.000Z", fingerprint: "SHA256:x" });
		accessRecord(rec, { at: "2026-12-04T17:30:00.000Z", owner: "alpha", sandbox: "sbx-a-01", key_id: "k2", valid_before: "2026-12-04T21:30:00.000Z", fingerprint: "SHA256:x" });
		writeFileSync(rec, `${readFileSync(rec, "utf8")}not json\n`);
		check("sbx access: last access per sandbox (newest wins; a damaged line is skipped)", lastAccess(rec)["sbx-a-01"]?.key_id === "k2" && !("x" in lastAccess(rec)));
		check("sbx access: no record file = no accesses", Object.keys(lastAccess(join(dir, "none.jsonl"))).length === 0);

		// --- sbxmon: figures from XO stats ---------------------------------------------------------------------------
		const n = 12, f = (v: number) => Array(n).fill(v);
		const stats = { interval: 5, endTimestamp: T0 / 1000, stats: { cpus: { 0: f(10), 1: f(30) }, cpuUsage: f(20), memory: f(2 * 1024 ** 3), memoryFree: f(1024 ** 3),
			vifs: { rx: { 0: f(1000) }, tx: { 0: f(250) } }, xvds: { r: { a: f(4096), d: f(0) }, w: { a: f(8192), d: f(0) } } } };
		const m = metricsFromStats(stats);
		check("sbx monitor: CPU, memory, network and disk from dom0's figures", m.cpu_pct === 20 && m.memory_used_mib === 1024 && m.memory_total_mib === 2048 && m.net_rx_bps === 1000 && m.net_tx_bps === 250 && m.disk_read_bps === 4096 && m.disk_write_bps === 8192 && m.window_s === 60, JSON.stringify(m));
		const m2 = metricsFromStats({ interval: 5, stats: { cpus: { 0: [null, 50, 50] }, memory: [], vifs: {}, xvds: {} } });
		check("sbx monitor: gaps and missing series give null, not zero", m2.cpu_pct === 50 && m2.memory_used_mib === null && m2.net_rx_bps === null, JSON.stringify(m2));
		check("sbx monitor: no stats at all = every figure null", Object.values(metricsFromStats(undefined)).every((v) => v === null));

		// --- sbxmon: egress counts per locked address from agent-gw events -------------------------------------------
		const eg = new EgressCounter();
		eg.add([{ at: T0 - 70 * 60_000, kind: "allow", iface: "e1", src: "10.99.4.120" },   // too old for the hour
			{ at: T0 - 50 * 60_000, kind: "allow", iface: "e1", src: "10.99.4.120" }, { at: T0 - 10 * 60_000, kind: "allow", iface: "e1", src: "10.99.4.120" },
			{ at: T0 - 9 * 60_000, kind: "drop", iface: "e1", src: "10.99.4.120" }, { at: T0 - 8 * 60_000, kind: "lan-drop", iface: "e1", src: "10.99.4.120" },
			{ at: T0 - 7 * 60_000, kind: "allow", iface: "e1", src: "10.99.4.121" }, { at: T0 - 6 * 60_000, kind: "martian", iface: "e1" }], T0);
		const c = eg.counts("10.99.4.120", T0);
		check("sbx monitor: egress in the last hour per address (allowed, dropped, LAN drops)", c.allow === 2 && c.drop === 1 && c.lan_drop === 1 && eg.counts("10.99.4.121", T0).allow === 1 && eg.counts("10.99.9.9", T0).allow === 0, JSON.stringify(c));
		check("sbx monitor: egress forgets past the hour", eg.counts("10.99.4.120", T0 + 61 * 60_000).allow === 0);

		// --- sbxmon: lifetime and template age from tags ------------------------------------------------------------
		const lc = lifecycleFromTags(["sandbox", "owner:alpha", "profile:dev", "created:2026-12-04T10:00Z", "tpl-built:2026-11-01T09:00Z", "expires:2026-12-04T17:00Z"], T0);
		check("sbx monitor: profile, created, expiry (passed) and template age from tags", lc.profile === "dev" && lc.created === "2026-12-04T10:00Z" && lc.expires === "2026-12-04T17:00Z" && lc.expired === true && lc.template_age_days === 33 && lc.tpl_built === "2026-11-01T09:00Z", JSON.stringify(lc));
		const lc0 = lifecycleFromTags(["sandbox", "owner:alpha"], T0);
		check("sbx monitor: an older sandbox has no profile, template or expiry (all null)", lc0.profile === null && lc0.template_age_days === null && lc0.expires === null && lc0.expired === false);
		check("sbx monitor: a malformed tag is ignored", lifecycleFromTags(["expires:soon", "tpl-built:x"], T0).expires === null && lifecycleFromTags(["expires:soon"], T0).expired === false);

		// --- sbxmon: findings for the duty --------------------------------------------------------------------------
		const fl = sandboxFindings([
			{ name: "s-old", owner: "a", power_state: "Running", ...lifecycleFromTags(["tpl-built:2026-11-01T09:00Z"], T0), metrics: { cpu_pct: 30 } as any, last_access: null },
			{ name: "s-exp", owner: "a", power_state: "Running", ...lifecycleFromTags(["expires:2026-12-04T17:00Z"], T0), metrics: { cpu_pct: 5 } as any, last_access: null },
			{ name: "s-idle", owner: "b", power_state: "Running", ...lifecycleFromTags(["created:2026-12-01T10:00Z"], T0), metrics: { cpu_pct: 0.2, net_rx_bps: 10, net_tx_bps: 10 } as any, last_access: "2026-12-02T10:00:00.000Z" },
			{ name: "s-busy", owner: "b", power_state: "Running", ...lifecycleFromTags(["created:2026-12-04T17:00Z"], T0), metrics: { cpu_pct: 0.1 } as any, last_access: null },
			{ name: "s-halted", owner: "b", power_state: "Halted", ...lifecycleFromTags(["expires:2026-12-01T00:00Z"], T0), metrics: {} as any, last_access: null },
		], [{ uuid: "t1", profile: "dev", distro: "rocky10", built: "2026-11-01T09:00Z" }], T0);
		const has = (k: string, who: string) => fl.some((x) => x.kind === k && x.subject === who);
		check("sbx monitor: findings: stale template, expired, idle (not a new one), halted+expired is info only",
			has("template-stale", "dev/rocky10") && has("expired", "s-exp") && has("idle", "s-idle") && !has("idle", "s-busy") && !has("idle", "s-old")
			&& fl.find((x) => x.subject === "s-halted")?.level === "info" && fl.find((x) => x.subject === "s-exp")?.level === "warn", JSON.stringify(fl));
		check("sbx monitor: stale threshold is two weeks", TEMPLATE_STALE_DAYS === 14);
		check("sbx monitor: Arch templates are stale after two months, other distros after two weeks", staleDays("arch") === 60 && staleDays("rocky10") === 14 && staleDays("rocky9") === 14);
		// The same ages for both distros: about 34 days (Rocky stale, Arch not) and about 65 days (both stale).
		const tf = (built: string, distro: string) => sandboxFindings([], [{ uuid: "t", profile: "dev", distro, built }], T0).some((x) => x.kind === "template-stale");
		check("sbx monitor: an Arch template of about a month is not stale, a Rocky one is", !tf("2026-11-01T09:00Z", "arch") && tf("2026-11-01T09:00Z", "rocky10"));
		check("sbx monitor: an Arch template of over two months is stale", tf("2026-10-01T09:00Z", "arch"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	check("sbx selftest: scratch folder removed", !existsSync(dir));
}
