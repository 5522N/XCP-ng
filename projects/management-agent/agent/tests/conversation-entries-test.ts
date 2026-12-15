// conversation-entries-test.ts: offline tests for the older-entries route of the console (Atlas phase 2 Task 7):
// GET /api/conversations/<name>/entries?before=<id>&limit=<n> in src/ui.ts. The route is read only; main.ts's guard has
// already checked the bearer token or session cookie before handleAuthed runs, so these tests call handleAuthed directly
// and check that the unauthenticated handle() never answers it. No server, no port, no broker, no model: a fake harness
// and a fake conversation of entries 1..450 (never import src/main.ts, which starts the agent).
// Run: node projects/management-agent/agent/tests/conversation-entries-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { EventEmitter } from "node:events";

// site.ts refuses to load without these: documentation values only, set before the dynamic import.
for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
	process.env[k] ??= v;
const { createUi } = await import("../src/ui.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

// A PEM private key block; the route must scrub it from the reply.
const PEM = "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\\n-----END PRIVATE KEY-----";
const all = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, text: i + 1 === 150 ? `key ${PEM}` : `entry ${i + 1}` }));
// Fake conversation: entries() honours order, minEntryId, maxEntryId and the limit, like pi-durable's.
const reads: any[] = [];
const conv = { entries: async (q: any, limit: number) => {
	reads.push({ q, limit });
	let xs = all.filter((e) => (q.minEntryId === undefined || e.id >= q.minEntryId) && (q.maxEntryId === undefined || e.id <= q.maxEntryId));
	if (q.order === "descending") xs = [...xs].reverse();
	return { items: xs.slice(0, limit) };
} };
const harness = { snapshot: async () => ({}), commit: async () => {}, signal: async () => ({ kind: "delivered" }) };
const ui = createUi({ harness, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {},
	conversationByName: async (n: string) => (n === "main" ? conv : undefined), simplify: (e: any) => ({ ...e, simplified: true }), textOf: () => "" } as any);

const fakeReq = (method: string) => { const r: any = new EventEmitter(); Object.assign(r, { method, headers: { "x-requested-with": "vmh000-ui" } }); return r; };
const fakeRes = () => { const r: any = { status: 0, body: "", writeHead(s: number) { r.status = s; return r; }, write(c: any) { r.body += String(c); return true; }, end(c?: any) { if (c !== undefined) r.body += String(c); return r; } }; return r; };
const get = async (path: string, authed = true) => {
	const req = fakeReq("GET"), res = fakeRes(), url = new URL(`http://agent${path}`);
	const handled = authed ? await ui.handleAuthed(req, res, url) : await ui.handle(req, res, url, false);
	return { handled, status: res.status, raw: res.body as string, json: res.body ? JSON.parse(res.body) : undefined };
};
const ids = (r: any) => (r.json?.entries ?? []).map((e: any) => e.id);
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

{
	const r = await get("/api/conversations/main/entries?before=201&limit=100");
	check("before=201&limit=100: ids 101..200 ascending, more true", r.status === 200 && same(ids(r), range(101, 200)) && r.json.more === true && r.json.conversation === "main", JSON.stringify({ s: r.status, n: ids(r).length, more: r.json?.more }));
	check("every entry went through the injected simplify", r.json.entries.every((e: any) => e.simplified === true));
	const last = reads.at(-1);
	check("read as descending with maxEntryId before-1 and limit+1", last.q.order === "descending" && last.q.maxEntryId === 200 && last.limit === 101, JSON.stringify(last));
}
{ const r = await get("/api/conversations/main/entries?before=50"); check("before=50: ids 1..49, more false (default limit 100)", r.status === 200 && same(ids(r), range(1, 49)) && r.json.more === false); }
{ const r = await get("/api/conversations/main/entries?before=450&limit=500"); check("limit=500 clamps to 200 entries", r.status === 200 && ids(r).length === 200 && r.json.more === true && ids(r)[0] === 250); }
{ const r = await get("/api/conversations/main/entries?before=450&limit=0"); check("limit=0 clamps to 1 entry", r.status === 200 && same(ids(r), [449]) && r.json.more === true); }
{ const r = await get("/api/conversations/main/entries?before=2&limit=5"); check("before=2: just entry 1, more false", same(ids(r), [1]) && r.json.more === false); }
for (const q of ["before=abc", "before=0", "before=-1", "before=01", "before=1234567890123456", "before=5&after=2", "before=5&limit=abc", "before=5&limit=1000", "before=5&limit=-1", "before=5&limit="])
	{ const r = await get(`/api/conversations/main/entries?${q}`); check(`${q}: 400`, r.status === 400 && r.handled === true, String(r.status)); }
{ const r = await get("/api/conversations/nope/entries?before=5"); check("unknown conversation: 404", r.status === 404 && r.handled === true); }
{ const r = await get("/api/conversations/main/entries?before=151&limit=10"); check("a PEM private key block in entry text comes back scrubbed", r.status === 200 && !r.raw.includes("BEGIN PRIVATE KEY") && !r.raw.includes("MIIEvQIBADAN"), r.raw.slice(-200)); }
{ const n = reads.length; const r = await get("/api/conversations/main/entries?after=5"); check("no before: handled false, no read (main.ts's after= route answers)", r.handled === false && reads.length === n); }
{ const r = await get("/api/conversations/main/entries"); check("no query at all: handled false", r.handled === false); }
{ const n = reads.length; const r = await get("/api/conversations/main/entries?before=5", false); check("unauthenticated handle() does not answer the route", r.handled === false && r.status === 0 && reads.length === n); }
{ const r = await get("/api/conversations/Main/entries?before=5"); check("bad name shape is not routed", r.handled === false); }
{ const bad = { entries: async () => { throw new Error("storage gone"); } };
	const u2 = createUi({ harness, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {}, conversationByName: async () => bad, simplify: (e: any) => e, textOf: () => "" } as any);
	const res = fakeRes(); let threw = false;
	try { await u2.handleAuthed(fakeReq("GET"), res, new URL("http://agent/api/conversations/main/entries?before=5")); } catch { threw = true; }
	check("a storage error is a 502, not a throw", !threw && res.status === 502, `${threw} ${res.status}`); }

console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
