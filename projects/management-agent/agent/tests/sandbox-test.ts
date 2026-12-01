// sandbox-test.ts: unit tests for the sandbox tools (src/sandbox.ts), with no broker, no ssh and no sandbox VM.
// Run: node projects/management-agent/agent/tests/sandbox-test.ts   (prints PASS/FAIL per check; exit 1 on a failure)
// The broker is a fake fetch, the conversation's owner a fake function, and the pi-env environment either a fake
// object or pi-env's real RemoteExecutionEnv over a fake connection (so its time-limit unit is the real one). Nothing
// here starts ssh against a real address or writes under /tmp/sbx or /data: the seams are createSandboxTools' deps.
// Site values are test values only (10.99.0.0/16 and the RFC 5737 ranges), never this site's.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// site.ts reads these at import, so they are set BEFORE sandbox.ts is imported (a static import would run first).
Object.assign(process.env, {
	SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12",
	SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99",
});
const { createSandboxTools } = await import("../src/sandbox.ts");
const { RemoteExecutionEnv, RemoteError } = await import("@earendil-works/pi-env");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const scratch = mkdtempSync(join(tmpdir(), "sandbox-test-"));

// The fake broker: GET /v1/sandboxes/<name> answers from this table; GET /v1/sandboxes lists it.
const UUID = "11111111-2222-4333-8444-555555555555";
const broker: Record<string, any> = {};
const sandbox = (over: Record<string, unknown> = {}) => ({ name: "lab-a", uuid: UUID, owner: "alice", power_state: "Running",
	ip: "10.99.3.7", ip_ok: true, subnet: "10.99.3.0/24", ...over });
globalThis.fetch = (async (url: string) => {
	const verb = decodeURIComponent(String(url).split("/v1/")[1] ?? "");
	if (verb === "sandboxes") return new Response(JSON.stringify({ quota: {}, use: {}, sandboxes: Object.values(broker) }));
	const sb = broker[verb.replace(/^sandboxes\//, "")];
	return sb ? new Response(JSON.stringify(sb)) : new Response(JSON.stringify({ error: "no such sandbox" }), { status: 404 });
}) as any;

// The host key is already known for the test uuid, so the default path never needs trust; trust is faked anyway.
const known = join(scratch, "known_hosts");
writeFileSync(known, `sbx-${UUID} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly\n`);
let trusted = 0;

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
		ssh: { key: join(scratch, "key"), config: join(scratch, "config") }, knownHosts: known,
		trust: async () => { trusted++; },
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

// 2. F14: the time limit reaches pi-env in SECONDS (its unit), and the whole call (broker look-up, first-use trust,
//    start and command) ends near timeout_s even when the sandbox withholds every answer.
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

	// First use of a sandbox (host key not known yet) whose host-key scan never ends: still bounded by timeout_s.
	broker["lab-b"] = sandbox({ name: "lab-b", uuid: "99999999-2222-4333-8444-555555555555", ip: "10.99.3.8" });
	const t2 = tools(undefined, { trust: () => new Promise(() => {}) });
	const ac2 = new AbortController();
	const r2 = await within(t2.run({ sandbox: "lab-b", command: "true", timeout_s: 1 }, { abortSignal: ac2.signal }), 3500);
	check("time limit: a first-use host-key step that never ends is cut at timeout_s too",
		r2.done && r2.v?.isError === true && r2.ms <= 3000 && /timed out/.test(text(r2.v)), r2.done ? `${r2.ms} ms: ${text(r2.v)}` : "still pending after 3.5 s");
	ac2.abort();
	delete broker["lab-b"];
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

//@@NEXT@@

console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
