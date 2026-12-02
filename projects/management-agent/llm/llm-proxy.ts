// llm-proxy.ts: the token gate in front of the management agent's dedicated Ollama (security finding F23, 2026-12-02).
//
// Why it exists. The agent's Ollama (LaunchAgent local.vmh000.agent-llm) used to listen on 127.0.0.1:11435 with no
// authentication. Docker Desktop forwards a container's connections to host.docker.internal:<port> to the Mac's
// 127.0.0.1:<port> through its own backend process (seen 2026-12-02: the agent container's connections to the broker
// arrive from `com.docker.backend`, source 127.0.0.1, as the owner's user). So ANY container on the Mac, and any local
// account, could call the full Ollama API: /api/create to replace the agent's model with one carrying an attacker's
// SYSTEM prompt, /api/delete, /api/pull. A pf rule cannot tell the agent container apart from any other container or
// local process (same process, same address, same user), so the control is this proxy instead:
//   - Ollama itself moves to a loopback ALIAS address (127.0.0.2:11436, LLM_UPSTREAM). Docker Desktop's forwarding
//     reaches only 127.0.0.1 (probably: checked at deploy by install-llm-isolation.sh, see its "verify" step), so no
//     container can reach Ollama directly; a pf anchor (llm/pf-vmh000-llm.conf) keeps other macOS accounts away from it.
//   - This proxy listens where Ollama used to (127.0.0.1:11435, so the container's OLLAMA_URL is unchanged) and passes
//     on ONLY the calls the agent makes (ALLOWED below: chat and the model list), and only with the bearer token held in
//     the Keychain item AGENT_LLM_TOKEN (service vmh000-xcpng). The agent receives the same token as a Compose secret
//     (up.sh) and sends it as its OpenAI-API key and on its own /api/chat calls.
//   - Model management (/api/create, /api/delete, /api/pull, /api/copy, /api/push, /api/blobs …) is never passed on: the
//     owner does it on the Mac against the alias address (set-model.sh; `OLLAMA_HOST=127.0.0.2:11436 ollama pull …`).
//
// Run by the LaunchAgent local.vmh000.agent-llm-proxy (llm/local.vmh000.agent-llm-proxy.plist):
//   node llm/llm-proxy.ts                 serve
//   node llm/llm-proxy.ts --selftest      offline checks (a fake upstream on a random port; no Keychain, no Ollama)
// The token is read once at start, into this process's memory only (never logged); restart the LaunchAgent after a
// rotation (make-token.sh AGENT_LLM_TOKEN --rotate), then `up.sh --force-recreate` so the agent gets the new one.
import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where the proxy listens: the old address of the agent's Ollama, so the container's OLLAMA_URL stays as it was. */
export const LISTEN = { host: "127.0.0.1", port: 11435 };
/** The agent's Ollama on its loopback alias (keep in step with OLLAMA_HOST in llm/local.vmh000.agent-llm.plist, LLM in
 *  agent/set-model.sh and the alias in llm/install-llm-isolation.sh). */
export const UPSTREAM = { host: "127.0.0.2", port: 11436 };
/** The calls passed on: exactly what the agent makes (pi-ai's OpenAI-completions client, the log sweep's judge, the
 *  duty that checks the model list). Matched on the path without its query string; anything else is 403. */
export const ALLOWED: ReadonlyArray<{ method: string; path: string }> = [
	{ method: "POST", path: "/v1/chat/completions" },
	{ method: "GET", path: "/v1/models" },
	{ method: "POST", path: "/api/chat" },
];
/** The largest request body passed on (a whole conversation in a 65k-token context is well under 1 MiB of JSON). */
export const MAX_BODY = 16 * 1024 * 1024;

const SERVICE = "vmh000-xcpng";
const KEYCHAIN = process.env.VMH_KEYCHAIN ?? join(homedir(), "Library/Keychains/login.keychain-db");

/** Read the token from the Keychain into memory (the broker reads its own secrets the same way). Never printed. */
function keychainToken(): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", "AGENT_LLM_TOKEN", "-w", KEYCHAIN], { timeout: 30_000 }, (err, stdout) => {
			const v = String(stdout ?? "").replace(/\n$/, "");
			if (err || v.length < 32) reject(new Error("the Keychain item AGENT_LLM_TOKEN (service vmh000-xcpng) is missing or too short: run broker/make-token.sh AGENT_LLM_TOKEN"));
			else resolve(v);
		});
	});
}

/** Constant-time comparison of the presented bearer token with the expected one (digests, so lengths never leak). */
function tokenOk(header: unknown, expected: string): boolean {
	if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
	const a = createHash("sha256").update(header.slice(7)).digest(), b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

/** A short JSON error, in Ollama's own error shape. */
function fail(res: ServerResponse, status: number, error: string) {
	if (res.headersSent) { res.destroy(); return; }
	const body = JSON.stringify({ error });
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
	res.end(body);
}

/** The proxy server. `upstream` and `token` are parameters so the self-test can run it against a fake Ollama.
 *  Order of checks: the token first (an unauthenticated caller learns nothing about which paths exist), then the
 *  method and path, then the body size while it streams in. The request is forwarded with the Host header set to the
 *  upstream and WITHOUT the Authorization header; the response (streamed chunks included) is piped back unchanged. */
export function createProxy(opts: { token: string; upstream?: { host: string; port: number }; log?: (m: string) => void }): Server {
	const up = opts.upstream ?? UPSTREAM;
	const log = opts.log ?? ((m: string) => console.log(`${new Date().toISOString()} ${m}`));
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		if (!tokenOk(req.headers.authorization, opts.token)) { fail(res, 401, "unauthorised"); req.resume(); return; }
		const path = String(req.url ?? "").split("?")[0];
		if (!ALLOWED.some((a) => a.method === req.method && a.path === path)) {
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
	const token = "T".repeat(48);
	const logs: string[] = [];
	const proxy = createProxy({ token, upstream: { host: "127.0.0.1", port: (fake.address() as any).port }, log: (m) => logs.push(m) });
	await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
	const base = `http://127.0.0.1:${(proxy.address() as any).port}`;
	const call = async (method: string, path: string, auth: string | null, body?: string) => {
		const r = await fetch(`${base}${path}`, { method, headers: { ...(auth ? { authorization: auth } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body });
		return { status: r.status, text: await r.text() };
	};
	try {
		check("no token: 401, nothing reaches Ollama", (await call("POST", "/api/create", null, "{}")).status === 401 && seen.length === 0);
		check("a wrong token (same length, and shorter): 401", (await call("GET", "/v1/models", `Bearer ${"X".repeat(48)}`)).status === 401 && (await call("GET", "/v1/models", "Bearer x")).status === 401 && seen.length === 0);
		const mgmt = [["POST", "/api/create"], ["DELETE", "/api/delete"], ["POST", "/api/pull"], ["POST", "/api/copy"], ["POST", "/api/push"], ["POST", "/api/blobs/sha256:00"], ["POST", "/api/generate"], ["GET", "/api/tags"], ["POST", "/v1/models"], ["GET", "/v1/chat/completions"]];
		const codes = await Promise.all(mgmt.map(([m, p]) => call(m, p, `Bearer ${token}`, m === "GET" ? undefined : "{}").then((r) => r.status)));
		check("with the token, model management and every other call is 403 and never reaches Ollama", codes.every((c) => c === 403) && seen.length === 0, JSON.stringify(codes));
		check("a refused call is logged by method and path only", logs.some((l) => /refused DELETE \/api\/delete/.test(l)) && !logs.some((l) => l.includes(token)));
		const ok = await call("POST", "/v1/chat/completions?x=1", `Bearer ${token}`, '{"model":"m","messages":[]}');
		const got = seen[seen.length - 1];
		check("chat completions pass with the token: body, query and Host rewritten to the upstream; the token is not passed on",
			ok.status === 200 && got?.url === "/v1/chat/completions?x=1" && got.body === '{"model":"m","messages":[]}' && !("authorization" in got.headers) && String(got.headers.host).startsWith("127.0.0.1:"), JSON.stringify(got));
		check("the model list passes with the token", (await call("GET", "/v1/models", `Bearer ${token}`)).status === 200);
		const chat = await call("POST", "/api/chat", `Bearer ${token}`, '{"model":"m"}');
		check("a streamed /api/chat answer comes back whole (both chunks)", chat.status === 200 && chat.text === '{"part":1}\n{"part":2,"done":true}\n', JSON.stringify(chat.text));
		const n = seen.length;
		const big = await fetch(`${base}/api/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "x".repeat(MAX_BODY + 1) }).then((r) => r.status, () => 413);
		check("a body over MAX_BODY is refused (413)", big === 413 && seen.length === n, String(big));
		fake.close();
		const down = await call("GET", "/v1/models", `Bearer ${token}`);
		check("Ollama down: 502 with a short reason, never a crash", down.status === 502 && /did not answer/.test(down.text), JSON.stringify(down));
	} finally { proxy.close(); fake.close(); }
	console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL PASS");
	return fails === 0;
}

if (process.argv.includes("--selftest")) process.exit((await selftest()) ? 0 : 1);
else {
	const token = await keychainToken();
	createProxy({ token }).listen(LISTEN.port, LISTEN.host, () =>
		console.log(`${new Date().toISOString()} llm-proxy: ${LISTEN.host}:${LISTEN.port} -> ${UPSTREAM.host}:${UPSTREAM.port} (token required; ${ALLOWED.map((a) => `${a.method} ${a.path}`).join(", ")})`));
}
