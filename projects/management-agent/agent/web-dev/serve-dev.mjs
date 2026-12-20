// serve-dev.mjs: DEV ONLY. Serves the REAL console (agent/web/, the ES modules exactly as the agent serves them) on
// 127.0.0.1 with the agent's production security headers, and answers /api from the fixtures (web-dev/mock-api.js).
// It exists to test what the single-file mock-up cannot: real module loading (a wrong import is a SyntaxError that stops
// the page), the Content-Security-Policy (no inline script or style attribute may slip in) and the fetch() branch of
// core.js's api().
//
//   node projects/management-agent/agent/web-dev/serve-dev.mjs [port]     (default 8479; never 8470, the real console)
//
// Port 0 asks the system for a free ephemeral port (the test suites do this, so two runs never meet on one port); the ready
// line "dev console on http://127.0.0.1:<port> …" always names the port really listened on, and the suites read it from there.
//
// The security headers are READ from agent/src/ui.ts at start (the SECURITY_HEADERS literal), so this server cannot
// drift from production. No login: every /api request is answered as if signed in. Binds to loopback only.
// Final review E3 (TST-2): the static files are the agent's CLOSED list too: the STATIC regex is read from ui.ts the same way,
// plus the three page routes ui.ts answers itself ("/" and "/index.html" give index.html, "/passkeys" gives passkeys.html; the
// agent's login fallback for a missing session is not modelled: every request is signed in). Any other path is 404, so a page
// or module that links a file production would not serve (a new root .css, a sub-folder module, passkeys.html by its file name)
// fails here as it would in the deployed console.

import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, normalize, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { mockApi, onEvent, streamBacklog, liveOf } from "./mock-api.js";
import { MOCK_RESTORE_SHOT } from "./fixtures.js";

const DEV = dirname(fileURLToPath(import.meta.url));
const WEB = join(DEV, "../web");
const PORT_WANTED = Number(process.argv[2] ?? 8479);
let PORT = PORT_WANTED; // the port really listened on (differs from PORT_WANTED only for 0), set once listening
if (PORT_WANTED === 8470) throw new Error("8470 is the real console's port");

// Pull the production headers out of ui.ts: the object literal assigned to SECURITY_HEADERS.
const uiTs = readFileSync(join(DEV, "../src/ui.ts"), "utf8");
const lit = uiTs.match(/const SECURITY_HEADERS = (\{[\s\S]*?\});/)?.[1];
if (!lit) throw new Error("SECURITY_HEADERS not found in src/ui.ts");
const SECURITY_HEADERS = Function(`"use strict"; return (${lit});`)(); // a literal of string pairs from our own source
const staticSrc = uiTs.match(/^const STATIC = \/(.+)\/;$/m)?.[1];
if (!staticSrc) throw new Error("STATIC not found in src/ui.ts");
const STATIC = new RegExp(staticSrc); // (our own source's regex literal, rebuilt from its text)
/** The file a GET of `p` is answered with, as the agent's routes decide (null = 404). */
const fileFor = (p) => p === "/" || p === "/index.html" ? "index.html" : p === "/passkeys" ? "passkeys.html" : STATIC.test(p) ? p.slice(1) : null;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf", ".svg": "image/svg+xml" };

const server = createServer(async (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const p = url.pathname;
	if (p.startsWith("/api/")) {
		const stream = p.match(/^\/api\/conversations\/[^/]+\/stream$/);
		if (stream) {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", ...SECURITY_HEADERS });
			const conv = decodeURIComponent(p.split("/")[3]);
			// As ui.ts (Atlas phase 2 Task 8): the newest 200 entries after ?after=, a gap event first when 200 came back,
			// the conversation's current live summary, then new entries past the last id sent and every live event.
			const b = streamBacklog(conv, url.searchParams.get("after"));
			const afterRaw = url.searchParams.get("after") ?? "0";
			let last = b.entries.length ? b.entries.at(-1).id : /^[0-9]{1,15}$/.test(afterRaw) ? Number(afterRaw) : 0;
			const write = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
			if (b.gap) write("gap", b.gap);
			if (b.entries.length) write("entries", b.entries);
			write("live", liveOf(conv));
			const off = onEvent((type, data, c) => {
				if (c !== conv) return;
				if (type === "entries") { const fresh = data.filter((e) => e.id > last); if (fresh.length) { last = fresh.at(-1).id; write("entries", fresh); } }
				else write(type, data);
			});
			req.on("close", off);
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
		// A send mode that fails the request (mock-api.js sendMode "network" or "lost-reply") rejects: the socket is destroyed
		// with no answer, so the page's fetch() rejects with a TypeError as on a real network failure.
		let r;
		try { r = await mockApi(p + url.search, { method: req.method, body: body || undefined }); }
		catch (e) {
			if (e instanceof TypeError && e.message === "Failed to fetch") { res.destroy(); return; }
			// Any other throw is a bug in the fixtures: say so in one line and answer 500, never hide it.
			console.error(`serve-dev: mockApi failed for ${req.method} ${p}: ${String(e?.message ?? e).replace(/[\r\n]+/g, " ").slice(0, 200)}`);
			res.writeHead(500, { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS }); res.end(JSON.stringify({ error: "mock: fixture error" }));
			return;
		}
		res.writeHead(r.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
		res.end(JSON.stringify(r.body));
		return;
	}
	const want = req.method === "GET" ? fileFor(p) : null;
	const rel = want === null ? null : normalize(want);
	const file = rel === null ? null : join(WEB, rel);
	if (rel === null || rel.startsWith("..") || !file.startsWith(WEB) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404, SECURITY_HEADERS); res.end("not found"); return; }
	res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache", ...SECURITY_HEADERS });
	res.end(readFileSync(file));
});
server.listen(PORT_WANTED, "127.0.0.1", () => { PORT = server.address().port; console.log(`dev console on http://127.0.0.1:${PORT} (fixtures, production CSP)`); });
