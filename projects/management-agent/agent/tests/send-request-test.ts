// send-request-test.ts: offline tests for a console send's own record (Atlas Task 18, Codex H1 and ST-7): src/send-request.ts
// (pi-durable's submission record for a conversation and request id → { state, entry? }) and the console's route
// GET /api/conversations/<name>/requests/<request_id> in src/ui.ts. No server, no port, no broker, no model: a fake
// conversation whose commit() hands a fake transaction to the callback, as pi-durable's Conversation.commit does (never import
// src/main.ts, which starts the agent). main.ts's guard checks the bearer token or session before handleAuthed runs, so the
// "missing token" case is that the unauthenticated handle() never answers the route.
// Run: node projects/management-agent/agent/tests/send-request-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { EventEmitter } from "node:events";

// site.ts refuses to load without these: documentation and self-test values only, set before the dynamic import.
for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
	process.env[k] ??= v;
const { requestView, readRequest, submittedView, REQUEST_ID_RE } = await import("../src/send-request.ts");
const { createUi } = await import("../src/ui.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const J = JSON.stringify;

const RID = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-${String(n).padStart(12, "0")}`;
// Submission records in pi-durable's shapes (types.d.ts SubmissionRecord): input queued / placed / done / unanswered, and a write.
const base = (n: number) => ({ id: 100 + n, conversationId: 7, requestId: RID(n) });
const RECORDS: Record<string, any> = {
	[RID(1)]: { ...base(1), type: "input", status: "queued" },
	[RID(2)]: { ...base(2), type: "input", status: "placed", entry: 41 },
	[RID(3)]: { ...base(3), type: "input", status: "done", entry: 42, answer: 43 },
	[RID(4)]: { ...base(4), type: "input", status: "unanswered", entry: 44, reason: "aborted", detail: "the owner stopped the run" },
	[RID(5)]: { ...base(5), type: "input", status: "unanswered", reason: "withdrawn" },
	[RID(6)]: { ...base(6), type: "write", status: "done", entry: 45 },
};

// ---- requestView: the record → { state, entry? } (nothing else from the record) -------------------------------------------
{
	const v = (r: any) => J(requestView(r));
	check("requestView: queued input → queued, no entry", v(RECORDS[RID(1)]) === J({ state: "queued" }), v(RECORDS[RID(1)]));
	check("requestView: placed input → placed with its entry", v(RECORDS[RID(2)]) === J({ state: "placed", entry: 41 }), v(RECORDS[RID(2)]));
	check("requestView: done input → done with its entry (not the answer)", v(RECORDS[RID(3)]) === J({ state: "done", entry: 42 }), v(RECORDS[RID(3)]));
	check("requestView: unanswered input WITH an entry → done with its entry (it is in the transcript); no reason or detail text",
		v(RECORDS[RID(4)]) === J({ state: "done", entry: 44 }), v(RECORDS[RID(4)]));
	check("requestView: unanswered input with NO entry → withdrawn (never placed; a same-id Retry cannot deliver it)", v(RECORDS[RID(5)]) === J({ state: "withdrawn" }), v(RECORDS[RID(5)]));
	check("requestView: no record → unknown", v(undefined) === J({ state: "unknown" }));
	check("requestView: a write submission is not a console send → unknown", v(RECORDS[RID(6)]) === J({ state: "unknown" }), v(RECORDS[RID(6)]));
	check("requestView: an entry id that is not a safe positive integer is left out",
		v({ type: "input", status: "placed", entry: "41" }) === J({ state: "placed" }) && v({ type: "input", status: "done", entry: -1 }) === J({ state: "done" }));
	check("requestView: an unknown status → unknown", v({ type: "input", status: "stale", entry: 9 }) === J({ state: "unknown" }));
}
check("REQUEST_ID_RE: the console's UUID form only (lower-case hex, dashes)",
	REQUEST_ID_RE.test("3f2b8c1e-9d4a-4c55-8e21-0a1b2c3d4e5f") && !REQUEST_ID_RE.test("3F2B8C1E-9D4A-4C55-8E21-0A1B2C3D4E5F") && !REQUEST_ID_RE.test("t11-older-continue")
	&& !REQUEST_ID_RE.test("3f2b8c1e9d4a4c558e210a1b2c3d4e5f") && !REQUEST_ID_RE.test(" 3f2b8c1e-9d4a-4c55-8e21-0a1b2c3d4e5f") && !REQUEST_ID_RE.test("3f2b8c1e-9d4a-4c55-8e21-0a1b2c3d4e5f\n"));

// ---- submittedView: the POST's reply fields from the Submission handle just admitted ------------------------------------------
{
	const placed = await submittedView({ status: async () => RECORDS[RID(2)] }, {});
	const queued = await submittedView({ status: async () => RECORDS[RID(1)] }, {});
	const failed = await submittedView({ status: async () => { throw new Error("storage gone"); } }, {});
	check("submittedView: placed → { state: placed, entry }; queued → { state: queued }; a failed status read → {} (never a throw)",
		J(placed) === J({ state: "placed", entry: 41 }) && J(queued) === J({ state: "queued" }) && J(failed) === J({}), J({ placed, queued, failed }));
}

// A fake pi-durable conversation: commit(cb) runs cb with a transaction whose submissionByRequest answers from RECORDS for this
// conversation's id only, and counts the reads; writes are not offered (the route must only read).
const reads: any[] = [];
const fakeConv = (id: number, recs: Record<string, any> = RECORDS) => ({ id,
	commit: async (cb: (tx: any) => any) => cb({ submissionByRequest: async (cid: number, rid: string) => { reads.push({ cid, rid }); return cid === 7 ? recs[rid] : undefined; } }) });

// ---- readRequest: one read of pi-durable's record by conversation and request id ------------------------------------------
{
	const conv = fakeConv(7);
	const out: string[] = [];
	for (const n of [1, 2, 3, 5]) out.push(J(await readRequest(conv, RID(n), {})));
	check("readRequest: queued / placed / done / withdrawn from the fake pi-durable",
		J(out) === J([J({ state: "queued" }), J({ state: "placed", entry: 41 }), J({ state: "done", entry: 42 }), J({ state: "withdrawn" })]), J(out));
	check("readRequest: an id pi-durable does not know → unknown", J(await readRequest(conv, RID(9), {})) === J({ state: "unknown" }));
	check("readRequest: asks with the conversation's own id and the request id as given", reads.at(-1).cid === 7 && reads.at(-1).rid === RID(9), J(reads.at(-1)));
	check("readRequest: another conversation's request is not found in this one", J(await readRequest(fakeConv(8), RID(2), {})) === J({ state: "unknown" }));
}

// ---- the route ---------------------------------------------------------------------------------------------------------------
const harness = { snapshot: async () => ({}), commit: async () => {}, signal: async () => ({ kind: "delivered" }) };
const convs: Record<string, any> = { ops: fakeConv(7), "incident-guard-web-01-1": fakeConv(7) };
const ui = createUi({ harness, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {},
	conversationByName: async (n: string) => convs[n], simplify: (e: any) => e, textOf: () => "" } as any);
const fakeReq = (method: string) => { const r: any = new EventEmitter(); Object.assign(r, { method, headers: { "x-requested-with": "vmh000-ui" } }); return r; };
const fakeRes = () => { const r: any = { status: 0, body: "", writeHead(s: number) { r.status = s; return r; }, write(c: any) { r.body += String(c); return true; }, end(c?: any) { if (c !== undefined) r.body += String(c); return r; } }; return r; };
const get = async (path: string, authed = true, method = "GET", u = ui) => {
	const req = fakeReq(method), res = fakeRes(), url = new URL(`http://agent${path}`);
	const handled = authed ? await u.handleAuthed(req, res, url) : await u.handle(req, res, url, false);
	return { handled, status: res.status, raw: res.body as string, json: res.body ? JSON.parse(res.body) : undefined };
};
const R = (n: number, conv = "ops") => `/api/conversations/${conv}/requests/${RID(n)}`;
{
	const q = await get(R(1)), p = await get(R(2)), d = await get(R(3)), w = await get(R(5)), u = await get(R(9));
	check("route: queued → 200 { state: queued }", q.status === 200 && J(q.json) === J({ state: "queued" }), q.raw);
	check("route: placed → 200 { state: placed, entry }", p.status === 200 && J(p.json) === J({ state: "placed", entry: 41 }), p.raw);
	check("route: done → 200 { state: done, entry }", d.status === 200 && J(d.json) === J({ state: "done", entry: 42 }), d.raw);
	check("route: withdrawn → 200 { state: withdrawn }", w.status === 200 && J(w.json) === J({ state: "withdrawn" }), w.raw);
	check("route: an id with no submission → 200 { state: unknown }", u.status === 200 && J(u.json) === J({ state: "unknown" }), u.raw);
	const a = await get(R(4));
	check("route: the record's reason and detail text never reach the reply", a.status === 200 && !a.raw.includes("aborted") && !a.raw.includes("stopped"), a.raw);
}
for (const bad of ["not-a-uuid", "3F2B8C1E-9D4A-4C55-8E21-0A1B2C3D4E5F", "3f2b8c1e9d4a4c558e210a1b2c3d4e5f", "%203f2b8c1e-9d4a-4c55-8e21-0a1b2c3d4e5f", "x".repeat(200)]) {
	const n = reads.length, r = await get(`/api/conversations/ops/requests/${bad}`);
	check(`route: a bad request id (${bad.slice(0, 40)}) → 400, nothing read`, r.handled === true && r.status === 400 && reads.length === n, `${r.status} ${r.raw}`);
}
{ const n = reads.length, r = await get(R(2, "nope")); check("route: an unknown conversation → 404, nothing read", r.handled === true && r.status === 404 && reads.length === n, `${r.status}`); }
{ const r = await get(R(2, "Bad_Name")); check("route: a conversation name outside the rule is not routed", r.handled === false); }
{ const n = reads.length, r = await get(R(2), false); check("route: unauthenticated handle() (no token, no session) does not answer it", r.handled === false && r.status === 0 && reads.length === n); }
{ const r = await get(R(2), true, "POST"); check("route: only GET is routed", r.handled === false); }
{ const r = await get(R(2, "incident-guard-web-01-1")); check("route: a read-only conversation's request may be read (reading changes nothing)", r.status === 200 && r.json.state === "placed"); }
{ const bad = { id: 7, commit: async () => { throw new Error("storage gone"); } };
	const u2 = createUi({ harness, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {}, conversationByName: async () => bad, simplify: (e: any) => e, textOf: () => "" } as any);
	let threw = false, r: any;
	try { r = await get(R(2), true, "GET", u2); } catch { threw = true; }
	check("route: a storage error is a 502, not a throw", !threw && r.status === 502 && !r.raw.includes("storage gone"), `${threw} ${r?.status} ${r?.raw}`); }

console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
