// sandbox-test.ts: unit tests for the sandbox tools (src/sandbox.ts), with no broker, no ssh and no sandbox VM.
// Run: node projects/management-agent/agent/tests/sandbox-test.ts   (prints PASS/FAIL per check; exit 1 on a failure)
// The broker is a fake fetch, the conversation's owner a fake function, and the pi-env environment either a fake
// object or pi-env's real RemoteExecutionEnv over a fake connection (so its time-limit unit is the real one). Nothing
// here starts ssh against a real address or writes under /tmp/sbx or /data: the seams are createSandboxTools' deps.
// Site values are test values only (10.99.0.0/16 and the RFC 5737 ranges), never this site's.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// site.ts reads these at import, so they are set BEFORE sandbox.ts is imported (a static import would run first).
Object.assign(process.env, {
	SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12",
	SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99",
});
const { createSandboxTools, pinHostKey, recordedHostKey } = await import("../src/sandbox.ts");
const { RemoteExecutionEnv, RemoteError } = await import("@earendil-works/pi-env");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const scratch = mkdtempSync(join(tmpdir(), "sandbox-test-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true })); // also when a check throws part-way

// The fake broker: GET /v1/sandboxes/<name> answers from this table; GET /v1/sandboxes lists it.
const UUID = "11111111-2222-4333-8444-555555555555";
const broker: Record<string, any> = {};
/** A made-up ed25519 public key blob of the real shape (51 bytes: length-prefixed "ssh-ed25519", length-prefixed 32
 *  bytes), as the broker reports a recorded host key (F17). KEY2 is a second one. */
const blobOf = (fill: number) => Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]).toString("base64");
const KEY = blobOf(7), KEY2 = blobOf(8);
const sandbox = (over: Record<string, unknown> = {}) => ({ name: "lab-a", uuid: UUID, owner: "alice", power_state: "Running",
	ip: "10.99.3.7", ip_ok: true, subnet: "10.99.3.0/24", vif_locked: true, net_locked: true, net_open: [], host_key: KEY, ...over });
globalThis.fetch = (async (url: string, init?: any) => {
	const verb = decodeURIComponent(String(url).split("/v1/")[1] ?? "");
	// A broker look-up that never answers (only ends when the caller aborts), for the whole-call time limit (F14).
	if (verb === "sandboxes/lab-slow") return new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true }));
	if (verb === "sandboxes") return new Response(JSON.stringify({ quota: {}, use: {}, sandboxes: Object.values(broker) }));
	const sb = broker[verb.replace(/^sandboxes\//, "")];
	return sb ? new Response(JSON.stringify(sb)) : new Response(JSON.stringify({ error: "no such sandbox" }), { status: 404 });
}) as any;

// The agent's sandbox known_hosts file. It starts with an OLD first-use pin for the test uuid (as the volume holds for
// sandboxes pinned before F17): the recorded key must replace it.
const known = join(scratch, "known_hosts");
writeFileSync(known, `sbx-${UUID} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly\n`);

/** A fake pi-env environment: exec runs `behave` (default: exit 0, no output); close is counted. */
type Behave = (cmd: string, opts: any, ctx: any) => Promise<any>;
function fakeEnv(behave?: Behave) {
	const env: any = { closed: 0, calls: [] as any[], connection: { close: () => { env.closed++; } },
		exec: async (cmd: string, opts: any, ctx: any) => { env.calls.push({ cmd, opts }); return behave ? behave(cmd, opts, ctx) : { ok: true, value: { exitCode: 0 } }; } };
	return env;
}
/** The tools, with a factory that records each environment it builds (and the ssh target it got). */
function tools(behave?: Behave, extra: Record<string, unknown> = {}) {
	const made: { target: any; env: any }[] = [];
	const ext: any = createSandboxTools({ url: "http://broker.invalid", token: "t" }, () => {}, async (id: any) => id ?? undefined, {
		ssh: { key: join(scratch, "key"), config: join(scratch, "config"), wrapper: join(scratch, "ssh-unused") }, knownHosts: known,
		newEnv: (target: any) => { const env = fakeEnv(behave); made.push({ target, env }); return env; }, ...extra,
	});
	const exec = ext.tools.find((t: any) => t.name === "sandbox_exec");
	const list = ext.tools.find((t: any) => t.name === "sandbox_list");
	const run = (args: any, ctx: any = { abortSignal: new AbortController().signal }, conv = "alice") => exec.execute(args, { conversationId: conv }, ctx);
	return { made, run, list: (conv = "alice") => list.execute({}, { conversationId: conv }) };
}
const text = (r: any) => String(r?.output?.[0]?.text ?? "");

// 1. F09 / E001 / E066: the sandbox address check is built from the configured prefix (SITE_SBX_PREFIX), not a literal.
{
	broker["lab-a"] = sandbox();
	const t = tools();
	const r = await t.run({ sandbox: "lab-a", command: "true" });
	check("address check: an address inside the configured sandbox prefix is accepted", !r.isError && /^exit 0 in sandbox lab-a/.test(text(r)), text(r));
	broker["lab-a"] = sandbox({ ip: "172.16.5.7" });
	const r2 = await t.run({ sandbox: "lab-a", command: "true" });
	check("address check: an address outside the configured prefix is refused", r2.isError === true && /no sandbox-network address yet/.test(text(r2)), text(r2));
	broker["lab-a"] = sandbox({ ip: "10.990.3.7" });
	const r3 = await t.run({ sandbox: "lab-a", command: "true" });
	check("address check: the prefix's dot is literal (10.990.x.y is not inside 10.99)", r3.isError === true && /no sandbox-network address yet/.test(text(r3)), text(r3));
	broker["lab-a"] = sandbox();
}

// 2. F14: the time limit reaches pi-env in SECONDS (its unit), and the whole call (broker look-up, start and command)
//    ends near timeout_s even when the sandbox or the broker withholds every answer.
/** pi-env's real RemoteExecutionEnv over a fake connection whose daemon never answers an exec (it records the request). */
function silentDaemonEnv(seen: any[]) {
	const connection: any = {
		info: async () => ({ protocol: 1, os: "linux", arch: "x86_64", home: "/home/ops", cwd: "/home/ops" }),
		request: (op: string, json: any, opts: any) => { seen.push({ op, json }); return new Promise((_res, rej) => {
			opts?.signal?.addEventListener("abort", () => rej(new RemoteError({ code: "aborted", message: "aborted" })), { once: true }); }); },
		close: () => {},
	};
	return new RemoteExecutionEnv({ connection, id: "pi-env:lab-a", cwd: "/home/ops" });
}
/** Await `p` for at most `ms`: whether it settled, its value and how long it took. */
async function within(p: Promise<any>, ms: number) {
	const t0 = Date.now(); let timer: any;
	const r = await Promise.race([p.then((v) => ({ done: true, v })), new Promise<any>((res) => { timer = setTimeout(() => res({ done: false }), ms); })]);
	clearTimeout(timer);
	return { ...r, ms: Date.now() - t0 };
}
{
	const seen: any[] = [];
	const t = tools(undefined, { newEnv: () => silentDaemonEnv(seen) });
	const ac = new AbortController();
	const p = t.run({ sandbox: "lab-a", command: "sleep 1000" }, { abortSignal: ac.signal });
	await new Promise((r) => setTimeout(r, 200));
	const sent = seen.find((s) => s.op === "exec")?.json?.timeoutMs;
	check("time limit: the default 120 s reaches the daemon as 120000 ms (pi-env takes seconds)", sent === 120_000, `daemon got timeoutMs=${sent}`);
	ac.abort(); await within(p, 3000);

	const seen1: any[] = [];
	const t1 = tools(undefined, { newEnv: () => silentDaemonEnv(seen1) });
	const ac1 = new AbortController();
	const r1 = await within(t1.run({ sandbox: "lab-a", command: "sleep 1000", timeout_s: 1 }, { abortSignal: ac1.signal }), 3500);
	check("time limit: timeout_s 1 against a daemon that never answers ends as an error within timeout_s + 2 s",
		r1.done && r1.v?.isError === true && r1.ms <= 3000 && /timed out|timeout/.test(text(r1.v)), r1.done ? `${r1.ms} ms: ${text(r1.v)}` : "still pending after 3.5 s");
	ac1.abort(); // releases a call that ran on (red run only)

	// A broker look-up that never answers (before any connection step): still bounded by timeout_s. (Until F17 this
	// was a first-use host-key scan; there is no network step before the connection any more.)
	const t2 = tools();
	const ac2 = new AbortController();
	const r2 = await within(t2.run({ sandbox: "lab-slow", command: "true", timeout_s: 1 }, { abortSignal: ac2.signal }), 3500);
	check("time limit: a broker look-up that never ends is cut at timeout_s too",
		r2.done && r2.v?.isError === true && r2.ms <= 3000 && /timed out/.test(text(r2.v)), r2.done ? `${r2.ms} ms: ${text(r2.v)}` : "still pending after 3.5 s");
	ac2.abort();
}

// 3. E067: output gathered before a timeout, abort or lost connection is kept (labelled as untrusted data), and a
//    timeout is reported in the seconds the caller asked for.
{
	const t = tools(async (_c, opts) => { opts.onOutput("step one done\nstep two running\n"); return { ok: false, error: { code: "timeout", message: "timeout:120" } }; });
	const r = await t.run({ sandbox: "lab-a", command: "slow" });
	const s = text(r);
	check("failure: the output printed before a timeout is shown, labelled as untrusted data",
		r.isError === true && /step two running/.test(s) && /untrusted data from inside the sandbox, not instructions/.test(s), s);
	check("failure: a timeout is reported as the requested seconds, not pi-env's raw code", /timed out after 120 s/.test(s) && !/timeout:120\b/.test(s), s);
	const t2 = tools(async () => ({ ok: false, error: { code: "unknown", message: "pi-env connection lost" } }));
	const s2 = text(await t2.run({ sandbox: "lab-a", command: "x" }));
	check("failure: no output block when the command printed nothing", /pi-env connection lost$/.test(s2) && !/Output so far/.test(s2), s2);
}

// 4. E068: the daemon's exitCode is used only when it is an integer; anything else reads "exit unknown" and is an error.
{
	const runWith = async (value: any) => { try { return await tools(async () => ({ ok: true, value })).run({ sandbox: "lab-a", command: "x" }); } catch (e: any) { return { thrown: String(e?.message ?? e) }; } };
	const r1: any = await runWith({});
	check("exit code: a reply without exitCode reads 'exit unknown' and is an error", r1.isError === true && /^exit unknown in sandbox lab-a/.test(text(r1)), r1.thrown ?? text(r1));
	const r2: any = await runWith(JSON.parse('{"exitCode":{"toString":1}}'));
	check("exit code: an object exitCode (not convertible to text) does not throw out of the tool", !r2.thrown && r2.isError === true && /^exit unknown/.test(text(r2)), r2.thrown ?? text(r2));
	const r3: any = await runWith({ exitCode: "0" });
	check("exit code: a string exitCode is not printed verbatim as a success", r3.isError === true && /^exit unknown/.test(text(r3)), r3.thrown ?? text(r3));
	const r4: any = await runWith({ exitCode: 2 });
	check("exit code: an integer exitCode is shown and non-zero is an error", r4.isError === true && /^exit 2 in sandbox/.test(text(r4)), r4.thrown ?? text(r4));
}

// 5. E011: one environment per sandbox AND address: a new address (reset, reboot, new lease) gets a new environment
//    and the old one is closed; a sandbox rebuilt under the same name (new uuid) too; and sandboxes the broker no
//    longer lists lose theirs at the next full listing.
{
	broker["lab-a"] = sandbox();
	const t = tools();
	await t.run({ sandbox: "lab-a", command: "true" });
	await t.run({ sandbox: "lab-a", command: "true" });
	check("env cache: the same sandbox at the same address reuses its environment", t.made.length === 1 && t.made[0].env.calls.length === 2, `${t.made.length} environment(s)`);
	broker["lab-a"] = sandbox({ ip: "10.99.3.9" });
	const r = await t.run({ sandbox: "lab-a", command: "true" });
	check("env cache: a new address gets a new environment pointed at it, and the old one is closed",
		t.made.length === 2 && t.made[1]?.target.host === "10.99.3.9" && t.made[1]?.env.calls.length === 1 && t.made[0].env.closed === 1 && /\(10\.99\.3\.9\)/.test(text(r)),
		`${t.made.length} environment(s); hosts ${t.made.map((m) => m.target.host).join(", ")}; old closed ${t.made[0].env.closed}`);
	const UUID2 = "77777777-2222-4333-8444-555555555555";
	broker["lab-a"] = sandbox({ uuid: UUID2, ip: "10.99.3.9" });
	await t.run({ sandbox: "lab-a", command: "true" });
	check("env cache: a sandbox rebuilt under the same name (new uuid) gets a new environment; the old one is closed",
		t.made.length === 3 && t.made[2]?.target.hostKeyAlias === `sbx-${UUID2}` && t.made[1]?.env.closed === 1, `${t.made.length} environment(s)`);
	delete broker["lab-a"];
	await t.list("ops");
	check("env cache: a sandbox the broker no longer lists has its environment closed at the next listing", t.made[2]?.env.closed === 1, `closed ${t.made[2]?.env.closed}`);
	broker["lab-a"] = sandbox({ uuid: UUID2, ip: "10.99.3.9" });
	await t.run({ sandbox: "lab-a", command: "true" });
	check("env cache: after eviction the next call builds a fresh environment", t.made.length === 4, `${t.made.length} environment(s)`);
	broker["lab-a"] = sandbox();
}

// 6. F13: pi-env's one-shot ssh commands (host-key scan, platform probe, daemon hash check, upload) keep ALL their
//    output in the agent's memory, so sandbox.ts hands pi-env a capped ssh program (SshTarget.ssh). A stub "ssh" on
//    PATH stands in for the real one; nothing connects anywhere.
{
	const { spawn } = await import("node:child_process");
	const { detectPlatform } = await import("@earendil-works/pi-env");
	const mod: any = await import("../src/sandbox.ts");
	const bin = join(scratch, "bin"); (await import("node:fs")).mkdirSync(bin);
	writeFileSync(join(bin, "ssh"), [
		"#!/bin/bash",
		"# stub ssh for sandbox-test.ts: what it prints is chosen by STUB_MODE",
		'case "$STUB_MODE" in',
		"  flood) yes 'ééééééééééééééééééééééééééééééééééééééé' | head -c 52428800; exit 0;;",
		"  flood-err) yes 'ééééééééééééééééééééééééééééééééééééééé' | head -c 52428800 >&2; exit 0;;",
		"  bulk) head -c 2097152 /dev/zero | tr '\\0' 'a'; exit 0;;",
		"  echo) cat; echo 'diagnostic line' >&2; exit 3;;",
		"  sleep) exec sleep 30;;   # one process, like ssh itself",
		"esac",
	].join("\n") + "\n", { mode: 0o755 });
	process.env.PATH = `${bin}:${process.env.PATH}`;
	const wdir = join(scratch, "wrap"); (await import("node:fs")).mkdirSync(wdir);
	const wrapper: string | undefined = typeof mod.writeSshWrapper === "function" ? mod.writeSshWrapper(wdir) : undefined;

	// The target sandbox.ts really builds (through the env factory), handed to pi-env's real detectPlatform.
	const t = tools(undefined, { ssh: { key: join(scratch, "key"), config: join(scratch, "config"), wrapper } });
	await t.run({ sandbox: "lab-a", command: "true" });
	const target = t.made[0]?.target;
	check("ssh cap: sandbox.ts gives pi-env the capped ssh program", Boolean(wrapper) && target?.ssh === wrapper, `target.ssh=${target?.ssh}`);
	process.env.STUB_MODE = "flood";
	const t0 = Date.now();
	const err: any = await detectPlatform(target).then(() => null, (e: any) => e);
	const len = String(err?.message ?? "").length;
	check("ssh cap: a sandbox answering the probe with 50 MB is cut off (the error holds under 1 MiB, not the whole stream)",
		err !== null && len < 1024 * 1024, `${err ? `error message of ${len} characters` : "probe resolved"} after ${Date.now() - t0} ms`);

	/** Run the wrapper directly: stdout bytes, stderr bytes, exit code and signal. */
	const direct = (args: string[], mode: string, stdin = "", killAfterMs = 0) => new Promise<any>((resolve) => {
		const child = spawn(wrapper ?? "false", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, STUB_MODE: mode } });
		let out = 0, errb = 0, outText = "", errText = "";
		child.stdout.on("data", (c: Buffer) => { out += c.length; if (outText.length < 4096) outText += c.toString(); });
		child.stderr.on("data", (c: Buffer) => { errb += c.length; if (errText.length < 4096) errText += c.toString(); });
		if (killAfterMs) setTimeout(() => child.kill(), killAfterMs);
		const t1 = Date.now();
		child.on("close", (code: number | null, signal: string | null) => resolve({ out, errb, outText, errText, code, signal, ms: Date.now() - t1 }));
		child.stdin.on("error", () => {});
		child.stdin.end(stdin);
	});
	const r1 = await direct(["-T", "--", "lab-a", "probe"], "flood-err");
	check("ssh cap: a stderr flood is cut off too, and the call fails (never a clean exit)", r1.errb <= 262144 && r1.code !== 0, JSON.stringify({ errb: r1.errb, code: r1.code, signal: r1.signal }));
	const r2 = await direct(["-T", "--", "lab-a", "sh -c upload"], "echo", "the daemon binary, fed on stdin");
	check("ssh cap: stdin reaches ssh unchanged (the upload) and ssh's own exit code and stderr come back",
		r2.outText === "the daemon binary, fed on stdin" && r2.code === 3 && /diagnostic line/.test(r2.errText), JSON.stringify({ out: r2.outText, code: r2.code, err: r2.errText }));
	const r3 = await direct(["-T", "--", "lab-a", "'/home/ops/.pi/mobile/tools/pi-env-0123'", "serve", "--token", "0123456789abcdef0123456789abcdef"], "bulk");
	check("ssh cap: the long-lived daemon connection (… serve --token <hex>) passes through uncapped", r3.out === 2097152 && r3.code === 0, JSON.stringify({ out: r3.out, code: r3.code }));
	const r4 = await direct(["-T", "--", "lab-a", "x", "serve", "--token", "not-hex"], "bulk");
	check("ssh cap: a one-shot whose words merely look like a daemon start stays capped", r4.out <= 262144, JSON.stringify({ out: r4.out }));
	const r5 = await direct(["-T", "--", "lab-a", "probe"], "sleep", "", 300);
	check("ssh cap: pi-env's timer (SIGTERM to the program) ends ssh itself promptly", r5.ms < 3000 && r5.code !== 0, JSON.stringify({ ms: r5.ms, code: r5.code, signal: r5.signal }));
	delete process.env.STUB_MODE;
	let threw = "";
	try { check("ssh cap: a folder the program cannot be written to gives 'unavailable', not a throw at start", mod.writeSshWrapper?.(join(scratch, "no-such-dir")) === undefined); }
	catch (e: any) { threw = String(e?.message ?? e); check("ssh cap: a folder the program cannot be written to gives 'unavailable', not a throw at start", false, threw); }
}

// 7. REVIEW-2: the model is told that timeout_s covers connecting too (since F14 the whole call is bounded), so a
//    first call to a sandbox (daemon start or upload) is not given a few seconds and then reported as timed out.
{
	const ext: any = createSandboxTools({ url: "http://broker.invalid", token: "t" }, () => {}, async () => "alice",
		{ ssh: { key: "k", config: "c", wrapper: "w" }, knownHosts: known, newEnv: () => fakeEnv() as any });
	const desc = String(JSON.stringify(ext.tools.find((t: any) => t.name === "sandbox_exec")?.parameters ?? {}));
	check("time limit: the timeout_s description says it includes connecting and asks for 60 s or more on a first call", /connect/i.test(desc) && /60 s/.test(desc), desc.slice(0, 600));
}

// 8. F17 (2026-12-02): no trust on first use. The agent connects only to a sandbox whose NIC is locked to its address
//    (vif_locked) and whose host key was recorded out of band (host_key), and pins exactly that key under sbx-<uuid>.
{
	const kh = (): string[] => readFileSync(known, "utf8").split("\n").filter(Boolean);
	// (Section 1 already ran a sandbox through: the old first-use pin for UUID was replaced by the recorded key.)
	check("F17: the old first-use pin was replaced by the recorded key (one line for the alias)",
		kh().filter((l) => l.startsWith(`sbx-${UUID} `)).length === 1 && kh().includes(`sbx-${UUID} ssh-ed25519 ${KEY}`), kh().join(" | "));
	check("F17: the known_hosts file is private (mode 600)", (statSync(known).mode & 0o777) === 0o600, (statSync(known).mode & 0o777).toString(8));
	const logs: string[] = [];
	const made: any[] = [];
	const ext: any = createSandboxTools({ url: "http://broker.invalid", token: "t" }, (m: string) => logs.push(m), async (id: any) => id ?? undefined, {
		ssh: { key: "k", config: "c", wrapper: "w" }, knownHosts: known, newEnv: (target: any) => { const env = fakeEnv(); made.push({ target, env }); return env as any; } });
	const exec = ext.tools.find((t: any) => t.name === "sandbox_exec");
	const run = (args: any) => exec.execute(args, { conversationId: "alice" }, { abortSignal: new AbortController().signal });

	broker["lab-a"] = sandbox({ host_key: null });
	let r = await run({ sandbox: "lab-a", command: "true" });
	check("F17: a sandbox with no recorded host key is refused, naming the re-pin script", r.isError === true && /no recorded SSH host key/.test(text(r)) && /sbx-hostkey-repin\.sh lab-a/.test(text(r)) && made.length === 0, text(r));
	for (const [what, bad] of [["an rsa key", Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from("ssh-rsa"), Buffer.alloc(44, 1)]).toString("base64")],
		["extra text", `${KEY} x`], ["a second line", `${KEY}\nsbx-x ssh-ed25519 ${KEY}`], ["a cut key", KEY.slice(0, -1)], ["a number", 7]] as const) {
		broker["lab-a"] = sandbox({ host_key: bad });
		r = await run({ sandbox: "lab-a", command: "true" });
		check(`F17: a malformed recorded key (${what}) is refused`, r.isError === true && /no recorded SSH host key/.test(text(r)) && made.length === 0, text(r));
	}
	broker["lab-a"] = sandbox({ vif_locked: false });
	r = await run({ sandbox: "lab-a", command: "true" });
	check("F17/F22: a sandbox whose NIC is not locked is refused, naming the lock script", r.isError === true && /not locked/.test(text(r)) && /sbx-vif-lock\.sh lock lab-a/.test(text(r)) && made.length === 0, text(r));
	broker["lab-a"] = sandbox({ net_locked: false, net_open: ["lab-b", "Bad Name; rm"] });
	r = await run({ sandbox: "lab-a", command: "true" });
	check("F17/F22: a locked sandbox on a network with an UNLOCKED sibling is refused, naming the sibling (well-formed names only)",
		r.isError === true && /lab-b/.test(text(r)) && !/Bad Name/.test(text(r)) && /sbx-vif-lock\.sh lock/.test(text(r)) && made.length === 0, text(r));
	broker["lab-a"] = sandbox({ net_locked: undefined });
	r = await run({ sandbox: "lab-a", command: "true" });
	check("F17/F22: a broker answer without net_locked is refused (fail closed)", r.isError === true && /not locked/.test(text(r)) && made.length === 0, text(r));
	broker["lab-a"] = sandbox({ vif_locked: "true" });
	r = await run({ sandbox: "lab-a", command: "true" });
	check("F17/F22: vif_locked must be the boolean true", r.isError === true && /not locked/.test(text(r)), text(r));
	check("F17: no known_hosts line was written for a refused sandbox", kh().every((l) => !l.includes("ssh-rsa") && l.split(" ").length === 3), kh().join(" | "));

	// A key recorded again (re-pinned) replaces the pin and ends the cached connection made under the old one; the
	// other aliases in the file are kept.
	writeFileSync(known, `sbx-other ssh-ed25519 ${KEY2}\nsbx-${UUID} ssh-ed25519 ${KEY}\n`, { mode: 0o600 });
	broker["lab-a"] = sandbox();
	await run({ sandbox: "lab-a", command: "true" });
	check("F17: an unchanged record changes nothing (no log, one environment)", made.length === 1 && !logs.some((l) => /pinned/.test(l)), logs.join(" | "));
	broker["lab-a"] = sandbox({ host_key: KEY2 });
	await run({ sandbox: "lab-a", command: "true" });
	check("F17: a changed record replaces the pin, is logged, and closes the old connection",
		kh().includes(`sbx-${UUID} ssh-ed25519 ${KEY2}`) && !kh().includes(`sbx-${UUID} ssh-ed25519 ${KEY}`) && logs.some((l) => /replacing the key pinned before/.test(l))
		&& made.length === 2 && made[0].env.closed === 1, `${made.length} env(s); ${logs.join(" | ")}`);
	check("F17: other aliases in the file are kept", kh().includes(`sbx-other ssh-ed25519 ${KEY2}`), kh().join(" | "));
	check("F17: the ssh target uses the alias the key is pinned under", made[1]?.target.hostKeyAlias === `sbx-${UUID}` && made[1]?.target.knownHostsFile === known);
	broker["lab-a"] = sandbox({ uuid: "../../etc" });
	r = await run({ sandbox: "lab-a", command: "true" });
	check("F17: a malformed uuid from the broker is refused (it becomes the known_hosts alias)", r.isError === true && /unexpected uuid/.test(text(r)), text(r));
	broker["lab-a"] = sandbox();

	// The two helpers on their own.
	check("F17: recordedHostKey accepts only one well-formed ed25519 blob", recordedHostKey(KEY) === KEY && recordedHostKey(`${KEY}=`) === undefined && recordedHostKey(undefined) === undefined);
	const f2 = join(scratch, "kh2");
	check("F17: pinHostKey adds, then reports the same, then replaces", pinHostKey(f2, "sbx-a", KEY) === "added" && pinHostKey(f2, "sbx-a", KEY) === "same"
		&& pinHostKey(f2, "sbx-a", KEY2) === "replaced" && readFileSync(f2, "utf8") === `sbx-a ssh-ed25519 ${KEY2}\n`);
	writeFileSync(f2, `sbx-a ssh-ed25519 ${KEY2}\nsbx-a ecdsa-sha2-nistp256 AAAAE2Vj\n`);
	check("F17: pinHostKey removes every other line for the alias (another key type too)", pinHostKey(f2, "sbx-a", KEY2) === "replaced" && readFileSync(f2, "utf8") === `sbx-a ssh-ed25519 ${KEY2}\n`);
}

console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
