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

//@@NEXT@@

console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
