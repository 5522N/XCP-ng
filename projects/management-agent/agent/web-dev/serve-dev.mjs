// serve-dev.mjs: DEV ONLY. Serves the REAL console (agent/web/, the ES modules exactly as the agent serves them) on
// 127.0.0.1 with the agent's production security headers, and answers /api from the fixtures (web-dev/mock-api.js).
// It exists to test what the single-file mock-up cannot: real module loading (a wrong import is a SyntaxError that stops
// the page), the Content-Security-Policy (no inline script or style attribute may slip in) and the fetch() branch of
// core.js's api().
//
//   node projects/management-agent/agent/web-dev/serve-dev.mjs [port]     (default 8479; never 8470, the real console)
//
// The security headers are READ from agent/src/ui.ts at start (the SECURITY_HEADERS literal), so this server cannot
// drift from production. No login: every /api request is answered as if signed in. Binds to loopback only.

import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, normalize, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { mockApi, onEvent, transcriptOf } from "./mock-api.js";
import { MOCK_RESTORE_SHOT } from "./fixtures.js";

const DEV = dirname(fileURLToPath(import.meta.url));
const WEB = join(DEV, "../web");
const PORT = Number(process.argv[2] ?? 8479);
if (PORT === 8470) throw new Error("8470 is the real console's port");

// Pull the production headers out of ui.ts: the object literal assigned to SECURITY_HEADERS.
const uiTs = readFileSync(join(DEV, "../src/ui.ts"), "utf8");
const lit = uiTs.match(/const SECURITY_HEADERS = (\{[\s\S]*?\});/)?.[1];
if (!lit) throw new Error("SECURITY_HEADERS not found in src/ui.ts");
const SECURITY_HEADERS = Function(`"use strict"; return (${lit});`)(); // a literal of string pairs from our own source
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf", ".svg": "image/svg+xml" };

createServer(async (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const p = url.pathname;
	if (p.startsWith("/api/")) {
		const stream = p.match(/^\/api\/conversations\/[^/]+\/stream$/);
		if (stream) {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", ...SECURITY_HEADERS });
			const conv = decodeURIComponent(p.split("/")[3]);
			const send = (type, data, c = conv) => { if (c === conv) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
			send("entries", transcriptOf(conv)); send("live", { busy: false });
			const off = onEvent(send); req.on("close", off);
			return;
		}
		// Ruling M: the signed-in boot screenshot route (ui.ts) answers the fixture's placeholder PNG as image/png, so the real
		// <img src="/api/restores/<uuid>/screenshot"> is loaded under the production CSP.
		if (/^\/api\/restores\/[0-9a-f-]{36}\/screenshot$/.test(p)) {
			const png = Buffer.from(MOCK_RESTORE_SHOT.split(",")[1], "base64");
			res.writeHead(200, { "content-type": "image/png", "content-length": String(png.length), "cache-control": "no-store", ...SECURITY_HEADERS });
			res.end(png);
			return;
		}
		let body = "";
		for await (const c of req) body += c;
		const r = await mockApi(p + url.search, { method: req.method, body: body || undefined });
		res.writeHead(r.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
		res.end(JSON.stringify(r.body));
		return;
	}
	const rel = p === "/" ? "index.html" : normalize(p.slice(1));
	const file = join(WEB, rel);
	if (rel.startsWith("..") || !file.startsWith(WEB) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404, SECURITY_HEADERS); res.end("not found"); return; }
	res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache", ...SECURITY_HEADERS });
	res.end(readFileSync(file));
}).listen(PORT, "127.0.0.1", () => console.log(`dev console on http://127.0.0.1:${PORT} (fixtures, production CSP)`));
