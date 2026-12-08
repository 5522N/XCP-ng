// llm-proxy.ts: the token gate in front of the management agent's dedicated Ollama (security finding F23, 2026-12-02).
//
// Why it exists. The agent's Ollama (LaunchAgent local.vmh000.agent-llm) used to listen on 127.0.0.1:11435 with no
// authentication, so ANY container on the Mac's Docker Desktop, and any local account, could call its full API:
// /api/create to replace the agent's model with one carrying an attacker's SYSTEM prompt, /api/delete, /api/pull.
// Measured 2026-12-02 (read-only GETs of /api/version from inside the agent container): Docker Desktop reaches the
// Mac's loopback in two ways, host.docker.internal:<port> (forwarded to 127.0.0.1:<port>) AND its built-in HTTP proxy
// http.docker.internal:3128, which fetched from 127.0.0.1 and from a throwaway [::1] listener and CONNECTed to
// 127.0.0.1:11434. Both connections come from Docker Desktop's own process, as the owner's user. So neither a different
// address (a loopback alias) nor a pf rule can tell the agent container from any other container or from the owner's
// own programs. The control is the other way round:
//   - Ollama moves to 127.0.0.1:11436 (UPSTREAM) with its own model store, and a pf anchor (install-llm-isolation.sh)
//     lets ONLY this proxy's dedicated hidden account (_vmh000llm) open a connection to that port: Docker Desktop's
//     process, every other container's route and every other program of any account are refused, whatever address
//     they use. pf CAN tell this proxy apart: it is the only process running as that account.
// ACCEPTED RESIDUAL (owner, 2026-12-03; review finding B4): the agent Ollama's runner processes (one per loaded model)
// listen on random 127.0.0.1 ports, as the owner's account, that neither this proxy nor the pf anchor covers; any Docker
// container reaches them through Docker Desktop's HTTP proxy (port 3128, as the owner's account). Accepted by the owner
// with no follow-up: probably compute use / denial of service only (runner routes /health, /completion, /embedding,
// /load in Ollama as installed 2026-12; /load not tested; recheck after Ollama updates).
//   - This proxy (LaunchDaemon local.vmh000.agent-llm-proxy, UserName _vmh000llm) listens where Ollama used to
//     (127.0.0.1:11435, so the container's OLLAMA_URL is unchanged) and passes a call on only with a bearer token:
//       agent token (Keychain AGENT_LLM_TOKEN; the agent container has it as the Compose secret llm_token): only the
//         calls the agent makes (AGENT_ALLOWED: chat and the model list);
//       admin token (Keychain AGENT_LLM_ADMIN_TOKEN; never given to the container): any call, for model management on
//         the Mac (agent/set-model.sh, llm/ollama-agent.sh).
//   - The proxy never sees the tokens themselves: it holds only their SHA-256 digests (TOKEN_HASHES, a root-owned file
//     written by install-llm-isolation.sh from llm-token-hashes.sh's output), so no secret leaves the Keychain and the
//     hidden account needs no Keychain access. A presented token is hashed and compared in constant time.
//
// Run by the LaunchDaemon (installed by llm/install-llm-isolation.sh, from a root-owned copy of this file):
//   node llm-proxy.ts                 serve
//   node llm-proxy.ts --selftest      offline checks (a fake upstream on a random port; no Keychain, no Ollama)
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** Where the proxy listens: the old address of the agent's Ollama, so the container's OLLAMA_URL stays as it was. */
export const LISTEN = { host: "127.0.0.1", port: 11435 };
/** The agent's Ollama (keep in step with OLLAMA_HOST in llm/local.vmh000.agent-llm.plist and the port in the pf anchor
 *  that install-llm-isolation.sh writes). */
export const UPSTREAM = { host: "127.0.0.1", port: 11436 };
/** The calls passed on for the AGENT token: exactly what the agent makes (pi-ai's OpenAI-completions client, the log
 *  sweep's judge, the duty that checks the model list, and since 2026-12-08 the log sweep's SHADOW judge: a decision
 *  model such as clef-flash, which Ollama serves only at /v1/systemone; it answers typed questions with probabilities and
 *  cannot create, pull or delete anything). Matched on the path without its query string; else 403. */
export const AGENT_ALLOWED: ReadonlyArray<{ method: string; path: string }> = [
	{ method: "POST", path: "/v1/chat/completions" },
	{ method: "GET", path: "/v1/models" },
	{ method: "POST", path: "/api/chat" },
	{ method: "POST", path: "/v1/systemone" },
];
/** The largest request body passed on (a whole conversation in a 65k-token context is well under 1 MiB of JSON). */
export const MAX_BODY = 16 * 1024 * 1024;
/** The digests file: two lines, "agent <64 hex>" and "admin <64 hex>" (root-owned, not secret). */
export const TOKEN_HASHES = process.env.LLM_TOKEN_HASHES ?? "/usr/local/libexec/vmh000-llm/tokens.sha256";
export type Hashes = { agent: Buffer; admin: Buffer };

/** Parse the digests file. Throws on anything but exactly one well-formed agent line and one admin line, which differ. */
export function parseHashes(text: string): Hashes {
	const got: Record<string, Buffer> = {};
	for (const line of text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
		const m = /^(agent|admin) ([0-9a-f]{64})$/.exec(line);
		if (!m || got[m[1]]) throw new Error("the token digests file must hold one 'agent <sha256 hex>' and one 'admin <sha256 hex>' line");
		got[m[1]] = Buffer.from(m[2], "hex");
	}
	if (!got.agent || !got.admin || got.agent.equals(got.admin)) throw new Error("the token digests file needs an agent and a different admin digest");
	return { agent: got.agent, admin: got.admin };
}

/** Which token the Authorization header carries: "admin", "agent" or undefined. The presented token is hashed and both
 *  digests are compared in constant time (both comparisons always run, so timing says nothing about which matched). */
export function roleOf(header: unknown, h: Hashes): "admin" | "agent" | undefined {
	if (typeof header !== "string" || !header.startsWith("Bearer ") || header.length > 1024) return undefined;
	const d = createHash("sha256").update(header.slice(7)).digest();
	const isAdmin = timingSafeEqual(d, h.admin), isAgent = timingSafeEqual(d, h.agent);
	return isAdmin ? "admin" : isAgent ? "agent" : undefined;
}

/** A short JSON error, in Ollama's own error shape. */
function fail(res: ServerResponse, status: number, error: string) {
	if (res.headersSent) { res.destroy(); return; }
	const body = JSON.stringify({ error });
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
	res.end(body);
}

/** The proxy server. `upstream` and `hashes` are parameters so the self-test can run it against a fake Ollama.
 *  Order of checks: the token first (an unauthenticated caller learns nothing about which paths exist), then, for the
 *  agent token, the method and path, then the body size while it streams in. The request is forwarded with the Host
 *  header set to the upstream and WITHOUT the Authorization header; the response (streamed chunks included) is piped
 *  back unchanged. */
export function createProxy(opts: { hashes: Hashes; upstream?: { host: string; port: number }; log?: (m: string) => void }): Server {
	const up = opts.upstream ?? UPSTREAM;
	const log = opts.log ?? ((m: string) => console.log(`${new Date().toISOString()} ${m}`));
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const role = roleOf(req.headers.authorization, opts.hashes);
		if (!role) { fail(res, 401, "unauthorised"); req.resume(); return; }
		const path = String(req.url ?? "").split("?")[0];
		if (role === "admin") log(`llm-proxy: admin ${String(req.method).slice(0, 10)} ${path.slice(0, 80).replace(/[^\x20-\x7e]/g, "?")}`);
		else if (!AGENT_ALLOWED.some((a) => a.method === req.method && a.path === path)) {
			// Logged (method and path only, cut): a refused management call from the token holder is worth seeing.
			log(`llm-proxy: refused ${String(req.method).slice(0, 10)} ${path.slice(0, 80).replace(/[^\x20-\x7e]/g, "?")}`);
			fail(res, 403, "this call is not passed on by the agent's LLM proxy (model management is done on the Mac)"); req.resume(); return;
		}
		const declared = Number(req.headers["content-length"] ?? 0);
		if (declared > MAX_BODY) { fail(res, 413, "request body too large"); req.resume(); return; }
		const headers: Record<string, string | string[]> = {};
		for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && k !== "authorization" && k !== "host" && k !== "connection") headers[k] = v;
		headers.host = `${up.host}:${up.port}`;
		const out = httpRequest({ host: up.host, port: up.port, method: req.method, path: req.url, headers }, (ur) => {
			res.writeHead(ur.statusCode ?? 502, ur.headers);
			ur.pipe(res);
		});
		out.on("error", (e) => fail(res, 502, `the agent's Ollama did not answer (${String((e as any)?.code ?? "error").slice(0, 30)})`));
		// A client that goes away (the agent's request aborted) ends the upstream request too, so Ollama stops generating.
		res.on("close", () => { if (!res.writableFinished) out.destroy(); });
		let seen = 0;
		req.on("data", (c: Buffer) => {
			seen += c.length;
			if (seen > MAX_BODY) { out.destroy(); fail(res, 413, "request body too large"); req.destroy(); return; }
			if (!out.write(c)) { req.pause(); out.once("drain", () => req.resume()); }
		});
		req.on("end", () => out.end());
		req.on("error", () => out.destroy());
	});
	// Generation can take minutes before the first byte of a non-streamed answer: no request or socket time limit here
	// (the agent sets its own, 300 s for a stream and 180 s for the judge). Headers must still arrive promptly.
	server.requestTimeout = 0;
	server.headersTimeout = 30_000;
	return server;
}

/** Offline self-test: a fake upstream records what reaches it; the proxy runs on a random port in front of it. */
async function selftest(): Promise<boolean> {
	let fails = 0;
	const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
	const seen: { method: string; url: string; headers: any; body: string }[] = [];
	const fake = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => { body += c; });
		req.on("end", () => {
			seen.push({ method: String(req.method), url: String(req.url), headers: req.headers, body });
			if (req.url === "/api/chat") { res.writeHead(200, { "content-type": "application/x-ndjson" }); res.write('{"part":1}\n'); setTimeout(() => res.end('{"part":2,"done":true}\n'), 50); return; }
			res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, url: req.url }));
		});
	});
	await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
	const token = "T".repeat(48), admin = "A".repeat(48);
	const sha = (t: string) => createHash("sha256").update(t).digest("hex");
	const hashes = parseHashes(`# test\nagent ${sha(token)}\nadmin ${sha(admin)}\n`);
	const logs: string[] = [];
	const proxy = createProxy({ hashes, upstream: { host: "127.0.0.1", port: (fake.address() as any).port }, log: (m) => logs.push(m) });
	await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
	const base = `http://127.0.0.1:${(proxy.address() as any).port}`;
	const call = async (method: string, path: string, auth: string | null, body?: string) => {
		const r = await fetch(`${base}${path}`, { method, headers: { ...(auth ? { authorization: auth } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body });
		return { status: r.status, text: await r.text() };
	};
	try {
		check("the digests file: one agent and one different admin line; anything else is refused",
			[`agent ${sha(token)}`, `agent ${sha(token)}\nadmin ${sha(token)}`, `agent ${sha(token)}\nadmin ${sha(admin)}\nadmin ${sha(admin)}`, `agent ${sha(token)}\nadmin xyz`].every((t) => { try { parseHashes(t); return false; } catch { return true; } }));
		check("no token: 401, nothing reaches Ollama", (await call("POST", "/api/create", null, "{}")).status === 401 && seen.length === 0);
		check("a wrong token (same length, shorter, and the digest itself): 401", (await call("GET", "/v1/models", `Bearer ${"X".repeat(48)}`)).status === 401 && (await call("GET", "/v1/models", "Bearer x")).status === 401
			&& (await call("GET", "/v1/models", `Bearer ${sha(token)}`)).status === 401 && seen.length === 0);
		const mgmt = [["POST", "/api/create"], ["DELETE", "/api/delete"], ["POST", "/api/pull"], ["POST", "/api/copy"], ["POST", "/api/push"], ["POST", "/api/blobs/sha256:00"], ["POST", "/api/generate"], ["GET", "/api/tags"], ["POST", "/v1/models"], ["GET", "/v1/chat/completions"]];
		const codes = await Promise.all(mgmt.map(([m, p]) => call(m, p, `Bearer ${token}`, m === "GET" ? undefined : "{}").then((r) => r.status)));
		check("with the AGENT token, model management and every other call is 403 and never reaches Ollama", codes.every((c) => c === 403) && seen.length === 0, JSON.stringify(codes));
		check("a refused call is logged by method and path only", logs.some((l) => /refused DELETE \/api\/delete/.test(l)) && !logs.some((l) => l.includes(token)));
		const ok = await call("POST", "/v1/chat/completions?x=1", `Bearer ${token}`, '{"model":"m","messages":[]}');
		const got = seen[seen.length - 1];
		check("chat completions pass with the agent token: body, query and Host rewritten to the upstream; the token is not passed on",
			ok.status === 200 && got?.url === "/v1/chat/completions?x=1" && got.body === '{"model":"m","messages":[]}' && !("authorization" in got.headers) && String(got.headers.host).startsWith("127.0.0.1:"), JSON.stringify(got));
		check("the model list passes with the agent token", (await call("GET", "/v1/models", `Bearer ${token}`)).status === 200);
		const chat = await call("POST", "/api/chat", `Bearer ${token}`, '{"model":"m"}');
		check("a streamed /api/chat answer comes back whole (both chunks)", chat.status === 200 && chat.text === '{"part":1}\n{"part":2,"done":true}\n', JSON.stringify(chat.text));
		const so = await call("POST", "/v1/systemone", `Bearer ${token}`, '{"model":"clef","state":"s","questions":{}}');
		check("the decision endpoint /v1/systemone passes with the agent token (the log sweep's shadow judge), body unchanged",
			so.status === 200 && seen[seen.length - 1]?.url === "/v1/systemone" && seen[seen.length - 1]?.body === '{"model":"clef","state":"s","questions":{}}');
		const soGet = await call("GET", "/v1/systemone", `Bearer ${token}`);
		check("only POST /v1/systemone is allowed (GET is 403)", soGet.status === 403);
		const n0 = seen.length;
		const adm = await Promise.all([["GET", "/api/tags"], ["POST", "/api/show"], ["POST", "/api/pull"], ["DELETE", "/api/delete"]].map(([m, p]) => call(m, p, `Bearer ${admin}`, m === "GET" ? undefined : "{}").then((r) => r.status)));
		check("the ADMIN token passes model management (tags, show, pull, delete), each logged, the token never", adm.every((c) => c === 200) && seen.length === n0 + 4 && !seen.slice(n0).some((x) => "authorization" in x.headers)
			&& logs.some((l) => /admin DELETE \/api\/delete/.test(l)) && !logs.some((l) => l.includes(admin)), JSON.stringify(adm));
		const n = seen.length;
		// The 413 must come from the proxy (status 413, or the proxy closing the oversized upload), and nothing reaches Ollama.
		const big = await fetch(`${base}/api/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "x".repeat(MAX_BODY + 1) }).then((r) => String(r.status), (e) => `closed:${e?.cause?.code ?? e?.name}`);
		check("a body over MAX_BODY is refused (413 or the upload closed by the proxy) and never reaches Ollama", (big === "413" || big.startsWith("closed:")) && seen.length === n, big);
		fake.close();
		const down = await call("GET", "/v1/models", `Bearer ${token}`);
		check("Ollama down: 502 with a short reason, never a crash", down.status === 502 && /did not answer/.test(down.text), JSON.stringify(down));
	} finally { proxy.close(); fake.close(); }
	console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL PASS");
	return fails === 0;
}

if (process.argv.includes("--selftest")) process.exit((await selftest()) ? 0 : 1);
else {
	// The digests are read once: after a token rotation, rewrite them (llm-token-hashes.sh, then install-llm-isolation.sh)
	// and restart the daemon. A missing or malformed file stops the proxy here, loudly (launchd retries every 30 s).
	const hashes = parseHashes(readFileSync(TOKEN_HASHES, "utf8"));
	createProxy({ hashes }).listen(LISTEN.port, LISTEN.host, () =>
		console.log(`${new Date().toISOString()} llm-proxy: ${LISTEN.host}:${LISTEN.port} -> ${UPSTREAM.host}:${UPSTREAM.port} (agent token: ${AGENT_ALLOWED.map((a) => `${a.method} ${a.path}`).join(", ")}; admin token: any call)`));
}
