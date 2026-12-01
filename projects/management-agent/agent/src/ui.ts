// ui.ts: everything the web interface needs from the agent's HTTP server (PLAN.md phase 4, read-only).
//
//   Login       The browser never sees AGENT_API_TOKEN. `node cli.ts ui` (on the Mac, which can read the
//               Keychain) asks POST /api/ui/login-code for a one-time code (2 min), then opens
//               /login?code=… ; the agent swaps it for a random session id in an HttpOnly, SameSite=Strict
//               cookie (30 days). Only a SHA-256 of each session id is stored, in a durable Session
//               document, so sessions survive restarts and a copy of the store cannot be replayed.
//               State-changing requests made with the cookie must also carry the header
//               "X-Requested-With: vmh000-ui" (a page on another origin cannot set it without CORS).
//   Static      /, /app.js, /app.css, /intersect/*.css, /fonts/*.ttf from web/ (whitelisted names only),
//               with a strict Content-Security-Policy: the page loads nothing from outside the agent.
//   Views       GET /api/view/<verb> proxies the broker's read verbs (vms, host, srs, networks, health,
//               backups, patch-status, log, lock), scrubbed again on the way out.
//   Stream      GET /api/conversations/<name>/stream?after=<entryId> is a Server-Sent Events stream fed by
//               pi-durable's conversation.watch(): new transcript entries and a summary of the live run
//               (busy, partial answer, running tools, why a run failed).
//   Approvals   (phase 5) GET /api/approvals lists the broker's plans (pending first). approve-options /
//               approve relay the passkey ceremony to the broker, which alone judges it; deny needs no
//               passkey. After the broker records a decision, the waiting tool call is woken with the
//               signal vmh000.approval (writes.ts); the tool then asks the broker itself what was decided.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineDoc } from "@earendil-works/pi-durable";
import { brokerGet, brokerPost, type BrokerConfig } from "./skills.ts";
import { scrubAll } from "./scrub.ts";
import { Approval, DECISION_KEY, taskIdOfKey } from "./writes.ts";
import { Feed } from "./duties.ts";

const WEB_DIR = process.env.WEB_DIR ?? fileURLToPath(new URL("../web/", import.meta.url));
const SESSION_DAYS = 30;
const COOKIE = "vmh_session";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const Sessions = defineDoc<{ byHash: Record<string, number> }>({
	kind: "vmh000.ui-sessions", version: 1, scope: "session", history: "latest",
	initial: () => ({ byHash: {} }), checkpointWhen: () => true,
} as any);

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf", ".svg": "image/svg+xml" };
const SECURITY_HEADERS = {
	"content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	"x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
};
const STATIC = /^\/(app\.js|app\.css|login\.html|passkeys\.js|intersect\/[a-z-]+\.css|fonts\/[A-Za-z0-9\[\],-]+\.ttf)$/;
// Passkey ceremonies are relayed to the broker unchanged: the broker issues the challenges, verifies the
// responses and holds the store (PHASE5.md); the agent never judges a passkey itself.
const WEBAUTHN_OPS = new Set(["register-options", "register", "test-options", "test"]);
const VIEW_VERBS = new Set(["vms", "vm", "host", "srs", "networks", "health", "backups", "patch-status", "log", "lock"]);

type Deps = {
	harness: any; context: any; broker: BrokerConfig; log: (m: string) => void;
	conversationByName: (name: string, create: boolean) => Promise<any>;
	simplify: (e: any) => any; textOf: (c: any) => string;
};

export function createUi(d: Deps) {
	const { harness, context } = d;
	const codes = new Map<string, number>(); // one-time login codes → expiry (memory only, 2 minutes)
	// View cache: every open console tab polls, and an uncached `health` runs SSH checks on dom0 and xo.
	// Health is kept 5 minutes (the agent's own host_health tool still runs fresh checks on request);
	// everything else 10 s.
	const viewCache = new Map<string, { at: number; body: unknown }>();
	const VIEW_TTL: Record<string, number> = { health: 300_000 };

	const cookieOf = (req: IncomingMessage) => {
		const m = String(req.headers.cookie ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,100})`));
		return m?.[1];
	};
	/** True when the request carries a live session cookie. */
	async function hasSession(req: IncomingMessage): Promise<boolean> {
		const id = cookieOf(req);
		if (!id) return false;
		const doc = (await harness.snapshot(Sessions as any, context)) as any;
		const exp = doc?.byHash && Object.hasOwn(doc.byHash, sha(id)) ? doc.byHash[sha(id)] : undefined;
		return typeof exp === "number" && exp > Date.now();
	}
	/** Cookie-authenticated requests that change something must carry the custom header (CSRF guard). */
	const csrfOk = (req: IncomingMessage) => req.method === "GET" || req.headers["x-requested-with"] === "vmh000-ui";

	function sendFile(res: ServerResponse, rel: string) {
		const file = join(WEB_DIR, rel);
		if (!file.startsWith(WEB_DIR) || !existsSync(file)) { res.writeHead(404, SECURITY_HEADERS); return res.end("not found"); }
		const ext = rel.slice(rel.lastIndexOf("."));
		res.writeHead(200, { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": ext === ".ttf" ? "max-age=86400" : "no-cache", ...SECURITY_HEADERS });
		res.end(readFileSync(file));
	}
	const json = (res: ServerResponse, status: number, body: unknown) => {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS });
		res.end(scrubAll(JSON.stringify(body)));
	};

	/** Summary of pi-durable's live run document ("pi.live", type LiveState in harness/live.d.ts, 1.7.0):
	 *  run (present while a run works), generation.message (the partial answer), generation.retry,
	 *  tools[] (slots: name, status pending|running|sleeping|waiting|done), compactions[], runFailure. */
	function liveSummary(live: any) {
		if (!live) return { busy: false };
		const gen = live.generation;
		const tools = (Array.isArray(live.tools) ? live.tools : []).filter((t: any) => t?.status !== "done")
			.map((t: any) => ({ name: t.name, status: t.status }));
		const compaction = Array.isArray(live.compactions) && live.compactions.length ? live.compactions[0] : undefined;
		return {
			busy: !!live.run,
			partial: gen?.message ? d.textOf(gen.message.content) : "",
			tools,
			retry: gen?.retry ? String(gen.retry.error ?? "").slice(0, 160) : undefined,
			compacting: compaction ? `${compaction.trigger}${compaction.blocking ? ", blocking" : ""}` : undefined,
			failure: live.runFailure ? `${live.runFailure.reason}${live.runFailure.detail ? `: ${String(live.runFailure.detail).slice(0, 160)}` : ""}` : undefined,
		};
	}

	/** Handle a UI route; returns true when it did. `apiAuthed` = valid bearer token. */
	async function handle(req: IncomingMessage, res: ServerResponse, url: URL, apiAuthed: boolean): Promise<boolean> {
		const p = url.pathname;
		// ---- one-time login code: bearer token only (the CLI on the Mac), never the cookie
		if (req.method === "POST" && p === "/api/ui/login-code") {
			if (!apiAuthed) { json(res, 401, { error: "bearer token required" }); return true; }
			const code = randomBytes(18).toString("base64url");
			codes.set(code, Date.now() + 120_000);
			d.log("ui: login code issued (valid 2 min, one use)");
			json(res, 200, { code, expires_in_s: 120, url: `/login?code=${code}` });
			return true;
		}
		// ---- swap the code for a session cookie
		if (req.method === "GET" && p === "/login") {
			// On 127.0.0.1 (AGENT_URL may point there), send the code on to localhost BEFORE it is used (finding E070):
			// the cookie set here would belong to 127.0.0.1, the "/" it redirects to is sent on to localhost (below),
			// where that cookie does not exist, and the one-time code would already be spent. Only a base64url code is
			// copied into the Location header; anything else goes to the plain login page.
			if (/^127\.0\.0\.1(:\d+)?$/.test(String(req.headers.host ?? ""))) {
				const raw = url.searchParams.get("code") ?? "";
				const q = /^[A-Za-z0-9_-]{1,100}$/.test(raw) ? `?code=${raw}` : "";
				res.writeHead(302, { location: `http://localhost:${String(req.headers.host).split(":")[1] ?? "8470"}/login${q}`, ...SECURITY_HEADERS });
				res.end();
				return true;
			}
			const code = url.searchParams.get("code") ?? "";
			const exp = codes.get(code);
			codes.delete(code);
			if (!exp || exp < Date.now()) { sendFile(res, "login.html"); return true; }
			const id = randomBytes(32).toString("base64url");
			const until = Date.now() + SESSION_DAYS * 86400_000;
			await harness.commit(async (tx: any) => {
				const doc = await tx.doc(Sessions);
				for (const [h, e] of Object.entries(doc.byHash)) if ((e as number) < Date.now()) delete doc.byHash[h]; // prune expired
				doc.byHash[sha(id)] = until;
			}, context);
			d.log("ui: session created (30 days)");
			res.writeHead(303, { location: "/", "set-cookie": `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`, ...SECURITY_HEADERS });
			res.end();
			return true;
		}
		if (req.method === "POST" && p === "/api/ui/logout") {
			const id = cookieOf(req);
			if (id && csrfOk(req)) await harness.commit(async (tx: any) => { delete (await tx.doc(Sessions)).byHash[sha(id)]; }, context);
			res.writeHead(204, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`, ...SECURITY_HEADERS });
			res.end();
			return true;
		}
		// ---- passkeys only work on http://localhost:8470 (the RP ID is "localhost"): send the pages there.
		// The session cookie is per host, so a tab left on 127.0.0.1 from phase 4 would otherwise look signed
		// in and then fail every approval in the browser (2026-11-30).
		if (req.method === "GET" && (p === "/" || p === "/index.html" || p === "/passkeys") && /^127\.0\.0\.1(:\d+)?$/.test(String(req.headers.host ?? ""))) {
			res.writeHead(302, { location: `http://localhost:${String(req.headers.host).split(":")[1] ?? "8470"}${p}`, ...SECURITY_HEADERS });
			res.end();
			return true;
		}
		// ---- the browser reports a failed passkey ceremony here, so a failure leaves a trace in the agent log
		if (req.method === "POST" && p === "/api/ui/client-error" && csrfOk(req) && await hasSession(req)) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 4000) s += c; }); req.on("end", () => { try { resolve(JSON.parse(s)); } catch { resolve({}); } }); });
			const clip = (v: unknown) => String(v ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 300);
			d.log(`ui: browser error during ${clip(body.what)}: ${clip(body.name)}: ${clip(body.message)} (page host ${clip(req.headers.host)}, ${clip(req.headers["user-agent"]).slice(0, 120)})`);
			res.writeHead(204, SECURITY_HEADERS); res.end();
			return true;
		}
		// ---- static files
		if (req.method === "GET" && (p === "/" || p === "/index.html")) { sendFile(res, (await hasSession(req)) ? "index.html" : "login.html"); return true; }
		if (req.method === "GET" && p === "/passkeys") { sendFile(res, (await hasSession(req)) ? "passkeys.html" : "login.html"); return true; }
		if (req.method === "GET" && STATIC.test(p)) { sendFile(res, p.slice(1)); return true; }
		return false;
	}

	/** Routes that need an authenticated caller (bearer or session); returns true when handled. */
	async function handleAuthed(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
		const p = url.pathname;
		let m: RegExpMatchArray | null;
		if (req.method === "GET" && p === "/api/passkeys") {
			try { json(res, 200, await brokerGet(d.broker, "passkeys")); } catch (e: any) { json(res, 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		if (req.method === "POST" && (m = p.match(/^\/api\/webauthn\/([a-z-]+)$/)) && WEBAUTHN_OPS.has(m[1])) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 32_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
			try { const r = await brokerPost(d.broker, `webauthn/${m[1]}`, body); d.log(`ui: passkey ${m[1]} ok`); json(res, 200, r); }
			catch (e: any) { d.log(`ui: passkey ${m[1]} refused: ${String(e?.message ?? e)}`); json(res, e?.status === 400 ? 400 : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- watch feed (phase 4b): duty statuses and the newest reports
		if (req.method === "GET" && p === "/api/watch") {
			const f = ((await harness.snapshot(Feed as any, context)) as any) ?? { items: [], status: {} };
			const n = Math.min(Math.max(Number(url.searchParams.get("items") ?? 50) || 50, 1), 300);
			json(res, 200, { status: f.status, items: f.items.slice(-n).reverse() });
			return true;
		}
		// ---- approvals (phase 5)
		if (req.method === "GET" && p === "/api/approvals") {
			try {
				const all = (await brokerGet(d.broker, "plans")) as any[];
				const pending = all.filter((x) => x.status === "pending" && Date.parse(x.expires) > Date.now());
				json(res, 200, { pending, recent: all.filter((x) => !pending.includes(x)).slice(0, 10) });
			} catch (e: any) { json(res, 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		// ---- the owner's emergency STOP and RELEASE (PHASE8.md 8c). The plan acts for the administrator "ops": a
		// sandbox is paused at once (policy); any other VM, and every release, waits for the owner's Touch ID in the
		// approvals list, and the console executes it after the approval (no agent tool is waiting for it).
		if (req.method === "POST" && (m = p.match(/^\/api\/vms\/([^/]{1,200})\/(contain|release)$/))) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 8_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
			let name: string;
			try { name = decodeURIComponent(m[1]); } catch { json(res, 400, { error: "bad VM name" }); return true; }
			const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : "";
			try {
				const plan: any = await brokerPost(d.broker, "plans", { verb: m[2] === "contain" ? "vm_contain" : "vm_release",
					args: { name, reason: reason || (m[2] === "release" ? "released by the owner in the console" : ""), ...(m[2] === "contain" && body.mode === "shutdown" ? { mode: "shutdown" } : {}) },
					as_owner: "ops", key: `console-${m[2]}-${Date.now()}` });
				const done: any = plan.status === "approved" ? await brokerPost(d.broker, `plans/${plan.id}/execute`, {}) : plan;
				d.log(`ui: console ${m[2]} ${name}: plan ${plan.id} ${done.status}`);
				json(res, 200, { plan: done });
			} catch (e: any) { json(res, [400, 403, 404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		if (req.method === "POST" && (m = p.match(/^\/api\/approvals\/(p-[a-z0-9]{10,40})\/(approve-options|approve|deny)$/))) {
			const body = await new Promise<any>((resolve) => { let s = ""; req.on("data", (c) => { if (s.length < 32_000) s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); });
			const [, id, op] = m;
			try {
				if (op === "approve-options") { json(res, 200, await brokerPost(d.broker, `plans/${id}/approve-options`, {})); return true; }
				const plan: any = op === "approve"
					? await brokerPost(d.broker, `plans/${id}/approve`, { assertion: body.assertion })
					: await brokerPost(d.broker, `plans/${id}/deny`, { reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : undefined });
				// Wake the waiting tool call. Its task id comes from the plan's key (digits only, checked), never
				// from the request. The tool ignores the value and asks the broker, so a lost or extra signal is harmless.
				const taskId = taskIdOfKey(plan.key);
				// A plan the console made (STOP / RELEASE) has no waiting tool: the console executes it once approved.
				if (String(plan.key).startsWith("console-") && plan.status === "approved") {
					const ran: any = await brokerPost(d.broker, `plans/${id}/execute`, {});
					d.log(`ui: console plan ${id} approved and started (${ran.status})`);
					json(res, 200, { plan: ran, wake: "delivered: started by the console" });
					return true;
				}
				const woke = taskId === undefined ? "no task" : await harness.signal(taskId, Approval, DECISION_KEY, { outcome: plan.status === "approved" ? "approved" : "denied" }, context).catch((e: any) => `error: ${e?.message ?? e}`);
				d.log(`ui: plan ${id} ${plan.status}; wake: ${typeof woke === "string" ? woke : JSON.stringify(woke)}`);
				json(res, 200, { plan, wake: typeof woke === "string" ? woke : (woke as any)?.kind ?? woke });
			} catch (e: any) {
				d.log(`ui: plan ${id} ${op} refused: ${String(e?.message ?? e)}`);
				json(res, [400, 404, 409].includes(e?.status) ? e.status : 502, { error: String(e?.message ?? e) });
			}
			return true;
		}
		if (req.method === "GET" && (m = p.match(/^\/api\/view\/([a-z-]+)$/))) {
			if (!VIEW_VERBS.has(m[1])) { json(res, 404, { error: "no such view" }); return true; }
			let verb = m[1];
			if (verb === "log") verb = `log?entries=${Math.min(Math.max(Number(url.searchParams.get("entries") ?? 12) || 12, 1), 50)}`;
			if (verb === "vm") { // one VM's detail; the broker validates the name against XO's list
				const name = url.searchParams.get("name") ?? "";
				if (!name || name.length > 200 || name.includes("/")) { json(res, 400, { error: "bad VM name" }); return true; }
				verb = `vms/${encodeURIComponent(name)}`;
			}
			const ttl = VIEW_TTL[m[1]] ?? 10_000;
			const hit = viewCache.get(verb);
			if (hit && Date.now() - hit.at < ttl) { json(res, 200, hit.body); return true; }
			try { const body = await brokerGet(d.broker, verb); viewCache.set(verb, { at: Date.now(), body }); json(res, 200, body); }
			catch (e: any) { json(res, 502, { error: String(e?.message ?? e) }); }
			return true;
		}
		if (req.method === "GET" && (m = p.match(/^\/api\/conversations\/([a-z0-9][a-z0-9-]{0,40})\/stream$/))) {
			const conv = await d.conversationByName(m[1], false);
			if (!conv) { json(res, 404, { error: `no conversation called ${m[1]}` }); return true; }
			const afterRaw = url.searchParams.get("after") ?? "0";
			let last = /^[0-9]{1,15}$/.test(afterRaw) ? Number(afterRaw) : 0;
			// Register the close handler BEFORE any await, so a client that leaves during set-up does not leak a watch.
			let closed = false, watch: any, ping: any;
			req.on("close", () => { closed = true; clearInterval(ping); watch?.stop().catch(() => {}); });
			res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", ...SECURITY_HEADERS });
			const event = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${scrubAll(JSON.stringify(data))}\n\n`);
			// Everything below runs AFTER the 200 event-stream headers are sent, so a throw must not leave this route:
			// main.ts's catch-all would call writeHead again, which throws ERR_HTTP_HEADERS_SENT inside its catch, and the
			// unhandled rejection ends the agent process (finding E071; a storage or library error in conv.entries() or
			// conv.watch() is enough). Instead the stream is ended here; the page's EventSource reconnects by itself.
			try {
				// Backlog: the NEWEST 200 entries after `after`, sent oldest first. If there were more, a "gap" event
				// tells the page that earlier entries were not loaded (long conversations open on the latest messages).
				const BACKLOG = 200;
				const page: any = await conv.entries({ order: "descending", ...(last ? { minEntryId: last + 1 } : {}) }, BACKLOG, undefined, context);
				const items = [...page.items].reverse();
				if (items.length === BACKLOG) event("gap", { before: items[0].id });
				if (items.length) { event("entries", items.map(d.simplify)); last = items.at(-1).id; }
				if (closed) return true;
				watch = await conv.watch(context);
				if (closed) { watch.stop().catch(() => {}); return true; }
				let lastLive = "";
				const onValue = (value: any) => {
					const fresh = (value?.entries ?? []).filter((e: any) => typeof e?.id === "number" && e.id > last);
					if (fresh.length) { event("entries", fresh.map(d.simplify)); last = fresh.at(-1).id; }
					const live = JSON.stringify(liveSummary(value?.docs?.["pi.live"]));
					if (live !== lastLive) { lastLive = live; res.write(`event: live\ndata: ${scrubAll(live)}\n\n`); }
				};
				onValue(watch.value);
				watch.start(async (call: any) => {
					if (call.kind !== "value") return;
					onValue(call.value);
				});
				ping = setInterval(() => res.write(": ping\n\n"), 20_000);
			} catch (e: any) {
				d.log(`ui: stream ${m[1]} failed after its headers were sent: ${String(e?.message ?? e).slice(0, 200)}`);
				closed = true; clearInterval(ping); watch?.stop().catch(() => {});
				// The page's EventSource reconnects by itself after a few seconds; ask it to wait 30 s, so a lasting storage
				// error costs one log line and one entries() call per tab every 30 s, not every ~3 s (review finding 5).
				res.end("retry: 30000\n\n");
			}
			return true;
		}
		return false;
	}

	return { handle, handleAuthed, hasSession, csrfOk };
}
