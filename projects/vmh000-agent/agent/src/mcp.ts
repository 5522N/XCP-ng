// mcp.ts: the agent's MCP endpoint for Claude Code (PLAN.md phase 6, decision D3).
//
// Transport: MCP "Streamable HTTP" at POST /mcp, answered with plain JSON (no server-initiated stream, so
// GET /mcp is 405 and no session id is issued). JSON-RPC 2.0: initialize, ping, tools/list, tools/call;
// notifications (no id) get 202. Authentication: the agent API's bearer token ONLY (never the UI cookie);
// Claude Code supplies it through a headersHelper that reads the Keychain when it connects (mcp-headers.sh),
// so the token is not stored in Claude Code's configuration.
//
// What Claude Code can do here: ask the agent (it then uses its own tools, and any change still waits for
// the owner's Touch ID), read answers, transcripts, the watch feed and the approvals queue.
// What it cannot do: approve anything. There is deliberately NO approve tool (D3), and the HTTP approve
// route needs a passkey assertion that only the owner's Touch ID can produce (the phase 6 gate tests that).
// Every result is scrubbed again on the way out (scrubAll), and tool output from the broker is never passed
// through raw: Claude Code sees the agent's answers and summaries.
import type { IncomingMessage, ServerResponse } from "node:http";
import { scrubAll } from "./scrub.ts";

type Deps = {
	ask: (conv: string, text: string, waitS: number, requestId?: string) => Promise<any>;
	submission: (id: number, waitS: number) => Promise<any>;
	status: () => Promise<any>;
	approvals: () => Promise<any>;
	watch: (items: number) => Promise<any>;
	entries: (conv: string, after: number, limit: number) => Promise<any>;
	log: (m: string) => void;
};

const SERVER = { name: "vmh000-agent", version: "0.6.0" };
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CONV = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,40}$", description: "conversation name (lower-case letters, digits, dashes); default \"claude-code\"" };

const TOOLS = [
	{ name: "agent_ask", description: "Ask the vmh000 management agent (local LLM with read tools for the XCP-ng host and its VMs, and change tools that wait for the owner's Touch ID approval). Waits up to wait_s seconds; if the agent is still working, returns the submission id to poll with agent_submission. Use a stable request_id to make a retry safe.",
		inputSchema: { type: "object", properties: { text: { type: "string", description: "the question or request, in plain language" }, conversation: CONV,
			wait_s: { type: "integer", minimum: 0, maximum: 600, description: "how long to wait for the answer (default 120)" }, request_id: { type: "string", maxLength: 120 } }, required: ["text"] } },
	{ name: "agent_submission", description: "Status of an earlier agent_ask submission, and its answer once done. A change the agent proposed may be waiting for the owner's approval (see agent_approvals).",
		inputSchema: { type: "object", properties: { submission_id: { type: "integer", minimum: 1 }, wait_s: { type: "integer", minimum: 0, maximum: 600 } }, required: ["submission_id"] } },
	{ name: "agent_status", description: "The agent's model, conversations, pending approvals count and the standing duties' state.", inputSchema: { type: "object", properties: {} } },
	{ name: "agent_approvals", description: "Changes waiting for the owner's approval, and recent decisions. Read only: only the owner can approve, with Touch ID in the web console (http://localhost:8470).", inputSchema: { type: "object", properties: {} } },
	{ name: "agent_watch", description: "The standing duties (host health every 15 min, backups daily, storage hourly, patching daily, the agent itself hourly): each one's latest state, and the newest alerts and recoveries.",
		inputSchema: { type: "object", properties: { items: { type: "integer", minimum: 1, maximum: 100, description: "how many reports (default 20)" } } } },
	{ name: "agent_entries", description: "A conversation's transcript (simplified, oldest first): user messages, the agent's answers, its tool calls and whether each failed.",
		inputSchema: { type: "object", properties: { conversation: CONV, after: { type: "integer", minimum: 0, description: "only entries after this id" }, limit: { type: "integer", minimum: 1, maximum: 200 } } } },
];

class RpcError extends Error { code: number; constructor(code: number, m: string) { super(m); this.code = code; } }
const convName = (v: unknown) => {
	const n = v === undefined ? "claude-code" : String(v);
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(n)) throw new RpcError(-32602, "conversation: lower-case letters, digits and dashes");
	return n;
};
const int = (v: unknown, d: number, lo: number, hi: number) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new RpcError(-32602, `expected a whole number from ${lo} to ${hi}`); return n; };

export function createMcp(d: Deps) {
	async function call(name: string, a: any): Promise<unknown> {
		switch (name) {
			case "agent_ask": {
				if (typeof a?.text !== "string" || !a.text.trim()) throw new RpcError(-32602, "text is required");
				return d.ask(convName(a.conversation), a.text, int(a.wait_s, 120, 0, 600), typeof a.request_id === "string" ? a.request_id.slice(0, 120) : undefined);
			}
			case "agent_submission": return d.submission(int(a?.submission_id, 0, 1, 1e15), int(a?.wait_s, 0, 0, 600));
			case "agent_status": return d.status();
			case "agent_approvals": return d.approvals();
			case "agent_watch": return d.watch(int(a?.items, 20, 1, 100));
			case "agent_entries": return d.entries(convName(a?.conversation), int(a?.after, 0, 0, 1e15), int(a?.limit, 50, 1, 200));
			default: throw new RpcError(-32602, `unknown tool ${name}`);
		}
	}
	async function rpc(msg: any): Promise<any | undefined> {
		if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "invalid request" } };
		if (msg.id === undefined) return undefined; // a notification (for example notifications/initialized)
		const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
		try {
			switch (msg.method) {
				case "initialize": {
					const asked = String(msg.params?.protocolVersion ?? "");
					return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER,
						instructions: "The vmh000 management agent. Ask it about the XCP-ng host and its VMs with agent_ask. Changes it proposes wait for the owner's Touch ID; you cannot approve them." });
				}
				case "ping": return ok({});
				case "tools/list": return ok({ tools: TOOLS });
				case "tools/call": {
					const name = String(msg.params?.name ?? "");
					try {
						const out = await call(name, msg.params?.arguments ?? {});
						d.log(`mcp: ${name} ok`);
						return ok({ content: [{ type: "text", text: scrubAll(JSON.stringify(out, null, 1)) }] });
					} catch (e: any) {
						if (e instanceof RpcError) throw e;
						d.log(`mcp: ${name} failed: ${String(e?.message ?? e)}`);
						return ok({ content: [{ type: "text", text: scrubAll(`error: ${String(e?.message ?? e)}`) }], isError: true });
					}
				}
				default: throw new RpcError(-32601, `method not found: ${msg.method}`);
			}
		} catch (e: any) {
			return { jsonrpc: "2.0", id: msg.id, error: { code: e instanceof RpcError ? e.code : -32603, message: String(e?.message ?? e) } };
		}
	}
	/** Handle /mcp. The caller has already checked the bearer token. */
	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); res.end(); return; }
		const body = await new Promise<string>((resolve, reject) => { let s = ""; req.on("data", (c) => { s += c; if (s.length > 256_000) reject(new Error("too large")); }); req.on("end", () => resolve(s)); });
		let msg: any;
		try { msg = JSON.parse(body); } catch { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })); return; }
		const out = Array.isArray(msg) ? (await Promise.all(msg.map(rpc))).filter(Boolean) : await rpc(msg);
		if (out === undefined || (Array.isArray(out) && !out.length)) { res.writeHead(202); res.end(); return; }
		res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
		res.end(JSON.stringify(out));
	}
	return { handle };
}
