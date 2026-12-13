// hostplans-ui-test.ts: offline tests for the console side of host maintenance (roadmap 2.1, task 9): the agent's
// /api/approvals `running` list, the Stop route and the job-lines route in src/ui.ts, and a pin that MCP offers no Stop.
// No broker, no model, no host, no Docker: the broker is a stub of globalThis.fetch that records every call.
// Run: node projects/management-agent/agent/tests/hostplans-ui-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// Fixtures use placeholder plan ids only (the pre-commit hook refuses site values in tracked files).
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// site.ts refuses to load without these: documentation values only, set before the dynamic imports.
for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
	process.env[k] ??= v;
const { createUi } = await import("../src/ui.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

// ---- stub broker: replies by path (after /v1/), { status, body }; every call recorded.
let replies: Record<string, { status: number; body: unknown }> = {};
const calls: { path: string; method: string; body: any }[] = [];
globalThis.fetch = (async (url: string, init: any = {}) => {
	const path = String(url).replace(/^.*?\/v1\//, "");
	calls.push({ path, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
	const r = Object.hasOwn(replies, path) ? replies[path] : { status: 404, body: { error: `no route ${path}` } };
	return new Response(JSON.stringify(r.body), { status: r.status });
}) as unknown as typeof fetch;

const fakeReq = (method: string) => { const r: any = new EventEmitter(); Object.assign(r, { method, headers: { "x-requested-with": "vmh000-ui" }, destroyed: false, destroy() { r.destroyed = true; } }); return r; };
const fakeRes = () => { const r: any = { status: 0, body: "", headersSent: false, writeHead(s: number) { r.status = s; r.headersSent = true; return r; }, write(c: any) { r.body += String(c); return true; }, end(c?: any) { if (c !== undefined) r.body += String(c); return r; } }; return r; };
const harness = { snapshot: async () => ({ byId: {}, items: [], status: {} }), commit: async () => {}, signal: async () => ({ kind: "delivered" }) };
const ui = createUi({ harness, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {}, conversationByName: async () => undefined, simplify: (e: any) => e, textOf: () => "" } as any);
const send = async (method: string, path: string, viaBearer = false) => {
	const req = fakeReq(method), res = fakeRes();
	const done = ui.handleAuthed(req, res, new URL(`http://agent${path}`), viaBearer);
	if (method === "POST") { req.emit("data", "{}"); }
	req.emit("end");
	const handled = await done;
	return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : undefined };
};

const ID = "p-hm9test0001";
const plan = (id: string, verb: string, status: string, age: number, extra: any = {}) => ({ id, verb, status, summary: `s ${id}`, created: new Date(Date.UTC(2026, 11, 11) - age * 60_000).toISOString(), expires: new Date(Date.UTC(2026, 11, 11)).toISOString(), ...extra });

// 0. Roadmap 3.2 stage 2 (Task 5): the console approves nothing. Its approve and approve-options routes are not routed (no
// broker call), the passkey ceremony relay /api/webauthn/<op> is gone, and deny still forwards (no passkey) and wakes the
// waiting call once; a wake that throws gives the watcher's claim back (controller note 7).
{
	const HB = "p-hbheld00001";
	replies = { [`plans/${HB}/approve`]: { status: 200, body: { id: HB, status: "approved" } }, [`plans/${HB}/approve-options`]: { status: 200, body: {} },
		"webauthn/test-options": { status: 200, body: {} }, "webauthn/register": { status: 200, body: {} } };
	calls.length = 0;
	const tried = [await send("POST", `/api/approvals/${HB}/approve`), await send("POST", `/api/approvals/${HB}/approve-options`),
		await send("POST", "/api/webauthn/test-options"), await send("POST", "/api/webauthn/register")];
	check("stage 2: the console's approve, approve-options and passkey ceremony routes are not handled, and nothing reaches the broker",
		tried.every((r) => r.handled === false) && calls.length === 0, JSON.stringify({ tried: tried.map((r) => r.handled), calls }));
	// Deny: forwarded with the console's reason; the agent task in the plan's key is woken once, after the watcher's claim.
	const claims: string[] = [], releases: string[] = [], signals: any[] = [];
	const mk = (signal: (...a: any[]) => Promise<any>) => createUi({ harness: { ...harness, signal }, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {},
		conversationByName: async () => undefined, simplify: (e: any) => e, textOf: () => "", claimWake: (id: string) => { claims.push(id); return true; }, releaseWake: (id: string) => { releases.push(id); } } as any);
	const sendTo = async (u: any, path: string, body = "{}") => {
		const req = fakeReq("POST"), res = fakeRes();
		const done = u.handleAuthed(req, res, new URL(`http://agent${path}`), false);
		req.emit("data", body); req.emit("end");
		const handled = await done;
		return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : undefined };
	};
	replies = { [`plans/${HB}/deny`]: { status: 200, body: { id: HB, key: "agent-task-77", status: "denied" } } };
	calls.length = 0;
	const okUi = mk(async (...a: any[]) => { signals.push(a); return { kind: "woken" }; });
	const dn = await sendTo(okUi, `/api/approvals/${HB}/deny`, JSON.stringify({ reason: "denied in the console" }));
	check("stage 2: the console's deny still forwards to the broker (no passkey) and wakes the waiting call once, after claiming it",
		dn.handled && dn.status === 200 && calls.length === 1 && calls[0].path === `plans/${HB}/deny` && calls[0].body?.reason === "denied in the console"
		&& signals.length === 1 && signals[0][0] === 77 && signals[0][3]?.outcome === "denied" && JSON.stringify(claims) === JSON.stringify([HB]) && releases.length === 0 && dn.json?.wake === "woken",
		JSON.stringify({ dn, calls, signals: signals.length, claims, releases }));
	const badUi = mk(async () => { throw new Error("harness busy"); });
	const dn2 = await sendTo(badUi, `/api/approvals/${HB}/deny`);
	check("stage 2 (note 7): a deny whose wake throws releases the watcher's claim, so its next scan signals the call",
		dn2.status === 200 && JSON.stringify(releases) === JSON.stringify([HB]) && /^error: harness busy/.test(String(dn2.json?.wake)), JSON.stringify({ dn2, releases }));
	replies = { [`plans/${HB}/deny`]: { status: 409, body: { error: "plan is done" } } };
	const dn3 = await sendTo(okUi, `/api/approvals/${HB}/deny`);
	check("stage 2: a deny the broker refuses passes its 409 through", dn3.status === 409 && /done/.test(dn3.json?.error ?? ""), JSON.stringify(dn3));
}

// 1. The stop route forwards to the broker with by "owner (console)"; 404 and 409 pass through; other failures are 502.
{
	replies = { [`plans/${ID}/stop`]: { status: 200, body: { id: ID, status: "executing" } } };
	calls.length = 0;
	const r = await send("POST", `/api/plans/${ID}/stop`);
	check("the stop route forwards to the broker with by 'owner (console)'",
		r.handled && r.status === 200 && calls.length === 1 && calls[0].method === "POST" && calls[0].path === `plans/${ID}/stop` && JSON.stringify(calls[0].body) === JSON.stringify({ by: "owner (console)" }), JSON.stringify({ r, calls }));
	for (const [code, want] of [[404, 404], [409, 409], [500, 502]] as const) {
		replies = { [`plans/${ID}/stop`]: { status: code, body: { error: `x${code}` } } };
		const e = await send("POST", `/api/plans/${ID}/stop`);
		check(`the stop route passes broker ${code} through as ${want}`, e.status === want && /x\d+/.test(e.json?.error ?? ""), JSON.stringify(e));
	}
	calls.length = 0;
	const bad = await send("POST", "/api/plans/p-abc/stop");
	check("a stop for a malformed plan id is not routed to the broker", calls.length === 0 && bad.status !== 200, JSON.stringify(bad));
	// Task 7 (task 9 review M1): a caller with the bearer token (the CLI) is recorded as such, not as the console.
	replies = { [`plans/${ID}/stop`]: { status: 200, body: { id: ID, status: "executing" } } };
	calls.length = 0;
	const cli = await send("POST", `/api/plans/${ID}/stop`, true);
	check("task 7: a bearer caller's stop is forwarded with by 'owner (CLI)'", cli.status === 200 && JSON.stringify(calls[0]?.body) === JSON.stringify({ by: "owner (CLI)" }), JSON.stringify(calls));
}

// 2. The job route: lines clamped to 1..40 (default 15), output passed on as data.
{
	replies = { [`plans/${ID}/job?lines=15`]: { status: 200, body: { verb: "host_maintenance", output: "a" } }, [`plans/${ID}/job?lines=40`]: { status: 200, body: { verb: "host_maintenance", output: "b" } }, [`plans/${ID}/job?lines=1`]: { status: 200, body: { verb: "host_maintenance", output: "c" } } };
	const got: string[] = [];
	for (const q of ["", "?lines=9999", "?lines=0", "?lines=-5", "?lines=abc", "?lines=40"]) { calls.length = 0; const r = await send("GET", `/api/plans/${ID}/job${q}`); got.push(`${r.status}:${calls[0]?.path.split("=")[1]}`); }
	check("the job route clamps lines to 1..40 (default 15)", got.join(" ") === "200:15 200:40 200:1 200:1 200:15 200:40", got.join(" "));
	// Task 7 (task 9 review M2): only host plans' lines; another verb, or a reply naming no verb, is 404 and its output is not passed on.
	const other: string[] = [];
	for (const body of [{ verb: "vm_exec", output: "guest text" }, { output: "no verb" }, { verb: "host_firmware", output: "fw" }, { verb: "host_guests_up", output: "gu" }, { verb: "host_bios", output: "hb" }]) {
		replies = { [`plans/${ID}/job?lines=15`]: { status: 200, body } };
		const r = await send("GET", `/api/plans/${ID}/job`);
		other.push(`${r.status}:${r.json?.output ?? "-"}`);
	}
	check("task 7: the job route answers 404 unless the broker names a host verb (host_bios included, roadmap 2.2)", other.join(" ") === "404:- 404:- 200:fw 200:gu 200:hb", other.join(" "));
}

// 3. `running` lists executing and resuming host plans beyond the 10 recent, whatever their age; `recent` keeps its 10.
{
	const decided = Array.from({ length: 12 }, (_, i) => plan(`p-dec${String(i).padStart(7, "0")}`, "snapshot_create", "done", i + 1));
	const all = [...decided, plan("p-hm9old0001", "host_maintenance", "executing", 6000), plan("p-hm9old0002", "host_guests_up", "resuming", 5000),
		plan("p-hm9old0003", "host_firmware", "executing", 4000), plan("p-hm9old0004", "patch_vm", "executing", 100), plan("p-hm9old0005", "host_maintenance", "done", 3000),
		plan("p-hm9old0006", "host_bios", "resuming", 2000),
		plan("p-hm9pend001", "vm_clean_reboot", "pending", 0, { expires: new Date(Date.now() + 600_000).toISOString() })];
	replies = { plans: { status: 200, body: all } };
	const r = await send("GET", "/api/approvals");
	const ids = (r.json?.running ?? []).map((x: any) => x.id).sort();
	check("running lists executing and resuming host plans beyond the 10 recent",
		r.status === 200 && JSON.stringify(ids) === JSON.stringify(["p-hm9old0001", "p-hm9old0002", "p-hm9old0003", "p-hm9old0006"]), JSON.stringify(ids));
	check("running leaves out other verbs and finished host plans; pending is unchanged",
		!ids.includes("p-hm9old0004") && !ids.includes("p-hm9old0005") && (r.json?.pending ?? []).length === 1 && r.json.pending[0].id === "p-hm9pend001");
	check("recent keeps its 10 and holds no running plan", r.json.recent.length === 10 && r.json.recent.every((x: any) => !ids.includes(x.id)), String(r.json.recent.length));
}

// 4. MCP offers no Stop: no tool whose name contains stop, and no /stop path in its source.
{
	const src = readFileSync(fileURLToPath(new URL("../src/mcp.ts", import.meta.url)), "utf8");
	const names = [...src.matchAll(/\{\s*name:\s*"([a-z_]+)"/g)].map((m) => m[1]);
	check("mcp.ts offers no tool whose name contains stop, and its source holds no /stop path",
		names.length > 5 && !names.some((n) => /stop/i.test(n)) && !/\/stop\b/.test(src) && !/plans\/\$\{[^}]*\}\/stop/.test(src), names.join(","));
	const tools = readFileSync(fileURLToPath(new URL("../src/skills.ts", import.meta.url)), "utf8");
	check("the model's tools (skills.ts) have no /stop path to the broker either", !/\/stop\b/.test(tools));
}

// 5. Roadmap 2.2: the console's Stop button is offered for a running host_bios experiment as for host_maintenance (never for
// host_firmware or host_guests_up), with words that say what a Stop does to an experiment (watch: back out now; back-out:
// refused), and cli.ts names host_bios as stoppable.
{
	const ap = readFileSync(fileURLToPath(new URL("../web/approvals.js", import.meta.url)), "utf8");
	check("approvals.js offers Stop for host_maintenance and host_bios only", /STOP_VERBS = new Set\(\["host_maintenance", "host_bios"\]\)/.test(ap) && /STOP_VERBS\.has\(p\.verb\)/.test(ap));
	check("approvals.js says what a Stop does to a BIOS experiment (back out now in the watch; refused in the back-out)", /host_bios/.test(ap) && /backs out now/.test(ap) && /refused/.test(ap));
	const cli = readFileSync(fileURLToPath(new URL("../cli.ts", import.meta.url)), "utf8");
	check("cli.ts stop is documented for host_bios too", /stop[^\n]*host_bios|host_bios[^\n]*stop/.test(cli));
}

console.log(fails ? `${fails} check(s) FAILED` : "all checks passed");
process.exit(fails ? 1 : 0);
