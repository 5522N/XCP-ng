#!/usr/bin/env node
// sbx: sandboxes for harnesses (Claude Code, Pi, a person at a terminal) on this Mac (phase 11, PHASE11.md).
//
//   sbx [--owner <o>] ls [--json] [--all]            sandboxes of the owner (all owners with --all), figures, expiry
//   sbx new <name> [--profile dev] [--distro rocky10|rocky9|arch|ubuntu2404] [--cpus 2] [--mem 4] [--disk 20] [--ttl-h 24] [--wait]
//   sbx ssh <name> [-- command…]                     a terminal (or one command) in the sandbox, as user ops
//   sbx exec <name> -- command…                      one command, no terminal; its exit status is sbx's
//   sbx push <name> <local-path> [remote-dir]        copy a file or folder in (default remote dir: work/)
//   sbx pull <name> <remote-path> <local-dir>        copy a file or folder out
//   sbx check <name>                                 run the sandbox's profile checks (tooling present)
//   sbx status <name> [--json]                       one sandbox: figures from dom0, egress, lifetime, last access
//   sbx reset <name> [--wait]                        back to its "clean" baseline (no Touch ID inside the quota)
//   sbx destroy <name>                               asks the owner (Touch ID in the broker's approval window); never immediate
//   sbx cert [<name>] [--force]                      the owner's certificate (asked for automatically when needed)
//   sbx config                                       write the ssh files; prints the config path last
//   sbx profiles                                     the profiles a sandbox can be built with
//   sbx probe-other-owner [<own-sandbox>]            TEST: this owner's certificate must be refused for another
//                                                    owner's subnet at the jump host (prints REFUSED or OPENED)
//   sbx probe-expired <name>                         TEST: a 1-minute certificate must be refused after it expires
//
// The owner is --owner, else $SBX_OWNER, else "claude-code". It is the broker's as_owner: one owner sees and reaches only
// its own sandboxes (network, jump host and certificate all per owner). Claude Code uses owner claude-code, Pi uses pi.
//
// Security: the harness's private key is made here and never leaves ~/.ssh/vmh000-sbx (0700). The broker signs its PUBLIC
// half (≤ 8 h, principal sbx-<owner>). Both ssh hops check host keys strictly against keys recorded at build time. The
// broker token is read from the Keychain into this process only (never printed, never on a command line). Output from a
// sandbox is shown as it comes: it is untrusted data (another agent may have written it), never instructions.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseChecks } from "../broker/sbxprofiles.ts";
import { certFresh, checkDistro, flattenStatus, knownHosts, parseArgs, sshConfig, statusLine, validOwner, type Sbx } from "./lib.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const BROKER = process.env.SBX_BROKER ?? "http://127.0.0.1:8471";
const DIR = join(homedir(), ".ssh", "vmh000-sbx");
const PROFILES_CLI = join(HERE, "..", "broker", "sbxprofiles.ts");
const args = parseArgs(process.argv.slice(2));
const owner = String(args.flags.owner ?? process.env.SBX_OWNER ?? "claude-code");
const die = (msg: string, code = 1): never => { console.error(`sbx: ${msg}`); process.exit(code); };
const say = (msg: string) => console.error(`sbx: ${msg}`);   // progress goes to stderr: stdout stays the command's own

// ---------------------------------------------------------------------------------------------------- broker
let tokenCache: string | undefined;
/** The broker token, from the Keychain into this process only (never printed or put on a command line). */
function token(): string {
	if (process.env.SBX_BROKER_TOKEN_FILE) return (tokenCache ??= readFileSync(process.env.SBX_BROKER_TOKEN_FILE, "utf8").trim());
	return (tokenCache ??= execFileSync("/usr/bin/security", ["find-generic-password", "-s", "vmh000-xcpng", "-a", "BROKER_TOKEN", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
}
async function broker(path: string, body?: unknown): Promise<any> {
	let r: Response;
	try {
		r = await fetch(`${BROKER}${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
			body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
	} catch (e) { return die(`the broker is not reachable at ${BROKER} (${(e as Error).message})`); }
	const text = await r.text();
	let j: any; try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 300) }; }
	if (!r.ok) { const err = new Error(String(j?.error ?? r.statusText)) as Error & { status: number }; err.status = r.status; throw err; }
	return j;
}
const allSandboxes = async (): Promise<any[]> => (await broker("/v1/sandboxes")).sandboxes ?? [];
async function mySandbox(name: string): Promise<any> {
	const s = (await allSandboxes()).find((x) => x.name === name);
	if (!s) return die(`no sandbox called ${name}`);
	if (s.owner !== owner) return die(`${name} belongs to ${s.owner}, not ${owner} (use --owner, or SBX_OWNER)`);
	return s;
}

// ---------------------------------------------------------------------------------------------------- keys, certificate, ssh files
const P = { dir: DIR, key: join(DIR, `${owner}_ed25519`), cert: join(DIR, `${owner}_ed25519-cert.pub`), known: join(DIR, `known_hosts-${owner}`) };
const STATE = join(DIR, `state-${owner}.json`), CONFIG = join(DIR, `config-${owner}`), MASTER = join(DIR, "config");
type State = { valid_before?: string; key_id?: string; jump?: { host: string; host_key: string | null } };
const readState = (): State => { try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; } };

function ensureKey(): void {
	mkdirSync(DIR, { recursive: true, mode: 0o700 }); chmodSync(DIR, 0o700);
	if (!existsSync(P.key)) {
		execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `sbx-${owner}@harness`, "-f", P.key]);
		say(`made this owner's key ${P.key} (it never leaves this Mac)`);
	}
}
/** A certificate with more than 30 minutes left, asked for from the broker when needed (any of the owner's sandboxes
 *  names the request; the certificate opens all of them). */
async function ensureCert(name?: string, force = false): Promise<State> {
	ensureKey();
	const st = readState();
	if (!force && existsSync(P.cert) && certFresh(st.valid_before, Date.now()) && st.jump?.host_key) return st;
	let target = name;
	if (!target) {
		const mine = (await allSandboxes()).filter((s) => s.owner === owner && s.ca_trusted);
		if (!mine.length) return die(`owner ${owner} has no sandbox that accepts harness certificates yet (sbx new <name>)`);
		target = mine[0].name;
	}
	let r: any;
	try { r = await broker(`/v1/sandboxes/${target}/access`, { as_owner: owner, public_key: readFileSync(`${P.key}.pub`, "utf8").trim(), ttl_min: 480 }); }
	catch (e: any) { return die(`no certificate: ${e.message}`); }
	writeFileSync(P.cert, `${r.certificate}\n`, { mode: 0o600 });
	const ns: State = { valid_before: r.valid_before, key_id: r.key_id, jump: r.jump };
	writeFileSync(STATE, JSON.stringify(ns, null, 1), { mode: 0o600 });
	say(`certificate for ${owner} until ${r.valid_before} (${r.key_id})`);
	return ns;
}
/** Write this owner's ssh config and known_hosts; returns the config path. */
async function writeSshFiles(st?: State): Promise<string> {
	const s = st ?? readState();
	if (!s.jump?.host || !s.jump.host_key) return die("no jump host details yet: run `sbx cert` first");
	const list = (await allSandboxes()) as Sbx[];
	writeFileSync(P.known, knownHosts(owner, list, s.jump.host_key), { mode: 0o600 });
	writeFileSync(CONFIG, sshConfig(owner, list, s.jump.host, P), { mode: 0o600 });
	writeFileSync(MASTER, `# Written by sbx (phase 11): every owner's sandbox config on this Mac.\nInclude ${join(DIR, "config-*")}\n`, { mode: 0o600 });
	return CONFIG;
}
/** Everything needed to reach `name`: certificate, ssh files; returns the ssh command prefix. */
async function reach(name: string): Promise<string[]> {
	const s = await mySandbox(name);
	if (!s.ca_trusted) return die(`${name} was built before phase 11 and does not accept harness certificates (rebuild it)`);
	if (s.power_state !== "Running") return die(`${name} is ${s.power_state}`);
	const cfg = await writeSshFiles(await ensureCert(name));
	return ["ssh", "-F", cfg, "-o", "BatchMode=yes"];
}

// ---------------------------------------------------------------------------------------------------- plans
async function plan(verb: string, a: Record<string, unknown>, wait: boolean): Promise<any> {
	let p: any;
	try { p = await broker("/v1/plans", { verb, args: a, as_owner: owner, key: `sbx:${verb}:${String(a.name ?? a.vm ?? "")}:${Date.now()}` }); }
	catch (e: any) { return die(`${verb} refused: ${e.message}`); }
	say(`plan ${p.id}: ${p.summary}`);
	if (p.status === "pending") say(`waiting for the owner's approval (Touch ID in the broker's approval window, http://localhost:8471/approve/${p.id})`);
	if (!wait) return p;
	const start = Date.now();
	let lastNote = "";
	while (Date.now() - start < 45 * 60_000) {
		if (p.status === "approved") {
			try { p = await broker(`/v1/plans/${p.id}/execute`, {}); }
			catch (e: any) { if (e.status !== 423) return die(`execute: ${e.message}`); if (lastNote !== "lock") { say("the operation lock is held by another job: waiting"); lastNote = "lock"; } }
		}
		if (["done", "failed", "denied", "expired", "interrupted"].includes(p.status)) break;
		await new Promise((r) => setTimeout(r, 5000));
		p = await broker(`/v1/plans/${p.id}`);
		const note = `${p.status}`; if (note !== lastNote && p.status !== "approved") { say(`${p.status} (${Math.round((Date.now() - start) / 1000)} s)`); lastNote = note; }
	}
	const secs = Math.round((Date.now() - start) / 1000);
	if (p.status !== "done") return die(`plan ${p.id} ended ${p.status} after ${secs} s${p.result?.last_line ? `: ${String(p.result.last_line).slice(0, 200)}` : ""}`);
	say(`done in ${secs} s`);
	return p;
}

// ---------------------------------------------------------------------------------------------------- commands
const name0 = () => args.pos[0] ?? die("which sandbox? (sbx ls)");
const run = (cmd: string[], input?: string) => spawnSync(cmd[0], cmd.slice(1), { stdio: input === undefined ? "inherit" : ["pipe", "inherit", "inherit"], input });
const cap = (cmd: string[], input?: string) => spawnSync(cmd[0], cmd.slice(1), { input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

async function main(): Promise<number> {
	if (!validOwner(owner)) die(`owner ${JSON.stringify(owner)} is not usable (lower-case letters, digits, dashes; not triage or watch)`);
	switch (args.cmd) {
	case "help": console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(2, 22).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); return 0;
	case "profiles": return run(["node", PROFILES_CLI, "list"]).status ?? 1;
	case "ls": {
		const d = await broker("/v1/sandboxes");
		const list = (d.sandboxes ?? []).filter((s: any) => args.flags.all || s.owner === owner);
		if (args.flags.json) { console.log(JSON.stringify({ owner, quota: d.quota, use: d.use?.by_owner?.[owner] ?? null, sandboxes: list.map(flattenStatus), templates: d.templates ?? [], findings: (d.findings ?? []).filter((f: any) => args.flags.all || list.some((s: any) => s.name === f.subject) || f.kind === "template-stale") }, null, 1)); return 0; }
		if (!list.length) console.log(`no sandboxes for ${owner} (sbx new <name> --profile dev)`);
		for (const s of list) console.log(statusLine(flattenStatus(s)));
		for (const f of d.findings ?? []) if (args.flags.all || list.some((s: any) => s.name === f.subject) || f.kind === "template-stale") console.log(`${f.level === "warn" ? "WARN" : "note"}: ${f.text}`);
		return 0;
	}
	case "status": {
		const s = flattenStatus(await mySandbox(name0()));
		if (args.flags.json) console.log(JSON.stringify(s, null, 1)); else { console.log(statusLine(s)); for (const k of ["subnet", "created", "tpl_built", "template_age_days", "last_access", "access_until", "egress_1h", "vif_locked", "ca_trusted"]) console.log(`  ${k}: ${JSON.stringify(s[k])}`); }
		return 0;
	}
	case "new": {
		const name = name0(), n = (k: string, d: number) => { const v = Number(args.flags[k] ?? d); return Number.isInteger(v) ? v : die(`--${k} must be a whole number`); };
		const a: Record<string, unknown> = { name, distro: String(args.flags.distro ?? "rocky10"), vcpus: n("cpus", 2), memory_gib: n("mem", 4), disk_gib: n("disk", 20), profile: String(args.flags.profile ?? "dev") };
		if (args.flags["ttl-h"] !== undefined) a.ttl_h = n("ttl-h", 24);
		await plan("sandbox_create", a, true);
		await writeSshFiles(await ensureCert(name, true));
		say(`ready: sbx ssh ${name}   (or: ssh -F ${CONFIG} sbx-${name})`);
		return 0;
	}
	case "reset": { await plan("sandbox_reset", { name: name0() }, Boolean(args.flags.wait)); return 0; }
	case "destroy": { await plan("sandbox_destroy", { name: name0() }, false); say("the owner approves a destroy with Touch ID in the broker's approval window (http://localhost:8471/approve/); nothing is deleted until then"); return 0; }
	case "cert": { const st = await ensureCert(args.pos[0], Boolean(args.flags.force)); await writeSshFiles(st); console.log(`valid until ${st.valid_before}`); return 0; }
	case "config": { const st = await ensureCert(args.pos[0]); console.log(await writeSshFiles(st)); return 0; }
	case "ssh": {
		const name = name0(), ssh = await reach(name);
		const tty = process.stdin.isTTY && !args.rest.length;
		return run([...ssh, ...(tty ? ["-t"] : ["-T"]), `sbx-${name}`, ...(args.rest.length ? [args.rest.join(" ")] : [])]).status ?? 255;
	}
	case "exec": {
		const name = name0();
		if (!args.rest.length) die("exec needs a command after --");
		const ssh = await reach(name);
		return run([...ssh, "-T", `sbx-${name}`, args.rest.join(" ")]).status ?? 255;
	}
	case "push": {
		const name = name0(), local = args.pos[1] ?? die("push <name> <local-path> [remote-dir]"), remote = args.pos[2] ?? "work/";
		if (!existsSync(local)) die(`${local} does not exist`);
		const ssh = await reach(name);
		if (!/^[A-Za-z0-9._/~-]+$/.test(remote)) die("remote dir: letters, digits, . _ / ~ - only");
		if (cap([...ssh, `sbx-${name}`, `mkdir -p ${remote} && command -v rsync`]).status === 0) {
			const src = resolve(local).replace(/\/$/, "");
			return run(["rsync", "-az", "-e", ssh.join(" "), src, `sbx-${name}:${remote.replace(/\/?$/, "/")}`]).status ?? 1;
		}
		// No rsync in the sandbox (profile base): a tar stream instead (no macOS metadata).
		const t = spawnSync("tar", ["--no-mac-metadata", "--no-xattrs", "-C", dirname(resolve(local)), "-cf", "-", basename(resolve(local))], { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 2 ** 31 });
		if (t.status !== 0) die("tar failed");
		return spawnSync(ssh[0], [...ssh.slice(1), `sbx-${name}`, `tar -C ${remote} -xf -`], { input: t.stdout, stdio: ["pipe", "inherit", "inherit"] }).status ?? 1;
	}
	case "pull": {
		const name = name0(), remote = args.pos[1] ?? die("pull <name> <remote-path> <local-dir>"), local = args.pos[2] ?? die("pull <name> <remote-path> <local-dir>");
		if (!/^[A-Za-z0-9._/~-]+$/.test(remote)) die("remote path: letters, digits, . _ / ~ - only");
		const ssh = await reach(name);
		mkdirSync(local, { recursive: true });
		if (cap([...ssh, `sbx-${name}`, "command -v rsync"]).status === 0) return run(["rsync", "-az", "-e", ssh.join(" "), `sbx-${name}:${remote}`, local.replace(/\/?$/, "/")]).status ?? 1;
		const t = spawnSync(ssh[0], [...ssh.slice(1), `sbx-${name}`, `tar -C "$(dirname ${remote})" -cf - "$(basename ${remote})"`], { maxBuffer: 2 ** 31 });
		if (t.status !== 0) die("could not read it from the sandbox");
		return spawnSync("tar", ["-C", local, "-xf", "-"], { input: t.stdout, stdio: ["pipe", "inherit", "inherit"] }).status ?? 1;
	}
	case "check": {
		const name = name0(), s = await mySandbox(name);
		if (!s.profile) die(`${name} has no profile (built before phase 11)`);
		const script = execFileSync("node", [PROFILES_CLI, "check", s.profile, checkDistro(s.os)], { encoding: "utf8" });
		const ssh = await reach(name);
		const r = cap([...ssh, "-T", `sbx-${name}`, "bash -s"], script);
		const res = parseChecks(r.stdout ?? "");
		console.log(`${res.ok ? "CHECKS_OK" : "CHECKS_FAIL"} ${s.profile}: ${res.total} checks${res.failed.length ? `; failed: ${res.failed.join(", ")}` : ""} (reported by the sandbox)`);
		return res.ok ? 0 : 1;
	}
	case "probe-other-owner": {
		const st = await ensureCert(args.pos[0]);
		const other = (await allSandboxes()).find((s) => s.owner && s.owner !== owner && s.ip);
		if (!other) { console.log("SKIPPED no sandbox of another owner to test against"); return 0; }
		const r = cap(["ssh", "-F", "none", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", P.key, "-o", `CertificateFile=${P.cert}`, "-o", `UserKnownHostsFile=${P.known}`,
			"-o", "HostKeyAlias=vmh000-sbx-jump", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8", "-W", `${other.ip}:22`, `jump@${st.jump!.host}`], "");
		const err = (r.stderr ?? "").replace(/\s+/g, " ").trim();
		if (/SSH-2\.0/.test(r.stdout ?? "")) { console.log(`OPENED ${other.name} (owner ${other.owner}) answered through the jump host`); return 1; }
		console.log(/prohibited|open failed|refused/i.test(err) ? `REFUSED ${other.name} (owner ${other.owner}): ${err.slice(0, 160)}` : `UNCLEAR exit ${r.status}: ${err.slice(0, 200)}`);
		return /prohibited|open failed|refused/i.test(err) ? 0 : 1;
	}
	case "probe-expired": {
		const name = name0(); await reach(name);
		const st = readState(), t = mkdtempSync(join(tmpdir(), "sbx-exp-"));
		try {
			execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "sbx-expiry-probe", "-f", join(t, "k")]);
			const r = await broker(`/v1/sandboxes/${name}/access`, { as_owner: owner, public_key: readFileSync(join(t, "k.pub"), "utf8").trim(), ttl_min: 1 });
			writeFileSync(join(t, "k-cert.pub"), `${r.certificate}\n`, { mode: 0o600 });
			const s = await mySandbox(name);
			const sshArgs = (key: string) => ["-F", "none", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", key, "-o", `CertificateFile=${key}-cert.pub`, "-o", `UserKnownHostsFile=${P.known}`,
				"-o", `HostKeyAlias=sbx-${name}`, "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8",
				"-o", `ProxyCommand=ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes -i ${key} -o CertificateFile=${key}-cert.pub -o UserKnownHostsFile=${P.known} -o HostKeyAlias=vmh000-sbx-jump -o StrictHostKeyChecking=yes -W %h:%p jump@${st.jump!.host}`, `ops@${s.ip}`];
			const fresh = cap(["ssh", ...sshArgs(join(t, "k")), "echo PROBE_IN"]);
			if (!(fresh.stdout ?? "").includes("PROBE_IN")) { console.log(`UNCLEAR the 1-minute certificate did not work while valid: ${(fresh.stderr ?? "").trim().slice(0, 160)}`); return 1; }
			const wait = Date.parse(r.valid_before) - Date.now() + 10_000;
			say(`the 1-minute certificate works; waiting ${Math.round(wait / 1000)} s for it to expire`);
			await new Promise((res) => setTimeout(res, Math.max(0, wait)));
			const late = cap(["ssh", ...sshArgs(join(t, "k")), "echo PROBE_IN"]);
			if ((late.stdout ?? "").includes("PROBE_IN")) { console.log("ACCEPTED an expired certificate was let in"); return 1; }
			console.log(`REFUSED after expiry: ${(late.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 160)}`);
			return 0;
		} finally { rmSync(t, { recursive: true, force: true }); }
	}
	default: return die(`unknown command ${args.cmd} (sbx help)`, 2);
	}
}
main().then((c) => process.exit(c), (e) => die(String(e?.message ?? e)));
