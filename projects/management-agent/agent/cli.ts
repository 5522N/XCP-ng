// cli.ts: talk to the vmh000 management agent from the Mac (a person, or Claude Code before the MCP
// endpoint exists in phase 6). Reads AGENT_API_TOKEN from the Keychain (service vmh000-xcpng) itself;
// the token is never printed or put on a command line.
//
// Usage: node cli.ts status
//        node cli.ts ask [--conv NAME] [--wait SECONDS] [--id REQUEST_ID] "question"
//        node cli.ts sub SUBMISSION_ID [--wait SECONDS]
//        node cli.ts entries [--conv NAME] [--after ENTRY_ID] [--limit N]
//        node cli.ts ui        sign in to the web console (one-time code, opens the browser)
//        node cli.ts watch [--items N]       standing duties' status and the newest reports (phase 4b)
//        node cli.ts approvals             plans waiting for the owner, and recent decisions (phase 5)
//        node cli.ts deny PLAN_ID [reason] deny a waiting plan (approving needs the owner's Touch ID in
//                                          the web console; nothing on the command line can approve)
// Env:   AGENT_URL (default http://localhost:8470)
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

// localhost, not 127.0.0.1: passkeys (WebAuthn) need a domain RP ID, and the session cookie is per host.
const URL_BASE = process.env.AGENT_URL ?? "http://localhost:8470";
const token = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "vmh000-xcpng", "-a", "AGENT_API_TOKEN", "-w",
	join(homedir(), "Library/Keychains/login.keychain-db")], { encoding: "utf8" }).trim();

const args = process.argv.slice(2);
const cmd = args.shift();
const opt = (name: string, d?: string) => { const i = args.indexOf(`--${name}`); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
async function call(method: string, path: string, body?: unknown) {
	const r = await fetch(`${URL_BASE}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
	const j = await r.json();
	if (!r.ok) { console.error(`HTTP ${r.status}: ${j.error ?? JSON.stringify(j)}`); process.exit(1); }
	return j;
}
const show = (j: any) => {
	if (j.answer !== undefined) { console.log(j.answer); console.error(`[submission ${j.submission_id}, ${j.status}]`); }
	else console.log(JSON.stringify(j, null, 2));
};

if (cmd === "status") show(await call("GET", "/api/status"));
else if (cmd === "ask") {
	const conv = opt("conv", "ops")!, wait = Number(opt("wait", "300")), id = opt("id");
	show(await call("POST", `/api/conversations/${conv}/messages`, { text: args.join(" "), wait_s: wait, ...(id ? { request_id: id } : {}) }));
} else if (cmd === "ui") {
	// Ask for a one-time login code (valid 2 min) and open the console in the default browser. The code
	// is put on the `open` command line briefly; it is single-use and expires, unlike the API token.
	const j = await call("POST", "/api/ui/login-code");
	execFileSync("/usr/bin/open", [`${URL_BASE}${j.url}`]);
	console.log(`opened ${URL_BASE}/ in the browser (one-time code, valid ${j.expires_in_s} s)`);
} else if (cmd === "sub") { const id = args.shift(); show(await call("GET", `/api/submissions/${id}?wait_s=${opt("wait", "0")}`)); }
else if (cmd === "entries") {
	const conv = opt("conv", "ops")!, after = opt("after", "0"), limit = opt("limit", "50");
	const j = await call("GET", `/api/conversations/${conv}/entries?after=${after}&limit=${limit}`);
	for (const e of j.entries) {
		const head = `#${e.id} ${e.role ?? e.kind}`;
		if (e.tool_calls) console.log(`${head} calls ${e.tool_calls.map((c: any) => `${c.name}(${JSON.stringify(c.arguments)})`).join(", ")}`);
		else if (e.role === "toolResult") console.log(`${head} ${e.tool}${e.is_error ? " ERROR" : ""}: ${String(e.text ?? "").slice(0, 160).replace(/\s+/g, " ")}`);
		else if (e.text) console.log(`${head}: ${e.text}`);
		else console.log(head);
	}
} else if (cmd === "watch") {
	const j = await call("GET", `/api/watch?items=${opt("items", "15")}`);
	for (const [n, s] of Object.entries<any>(j.status).sort()) console.log(`${n.padEnd(9)} ${s.ok ? "ok       " : "ATTENTION"} last ${s.last.slice(11, 16)}Z next ${s.next.slice(0, 16).replace("T", " ")}Z  ${s.summary}`);
	if (j.items.length) console.log(`reports (newest first):\n${j.items.map((i: any) => `${i.at.slice(0, 16).replace("T", " ")}Z ${i.duty} ${i.level}: ${i.text}`).join("\n")}`);
} else if (cmd === "approvals") {
	const j = await call("GET", "/api/approvals");
	const line = (p: any) => `${p.id}  ${p.status.padEnd(11)} ${p.summary}${p.status === "pending" ? `  (expires ${p.expires})` : ""}`;
	console.log(j.pending.length ? `waiting for the owner:\n${j.pending.map(line).join("\n")}` : "nothing waiting for the owner");
	if (j.recent.length) console.log(`recent:\n${j.recent.map(line).join("\n")}`);
} else if (cmd === "deny") {
	const id = args.shift();
	const j = await call("POST", `/api/approvals/${id}/deny`, { reason: args.join(" ") || "denied from the CLI" });
	console.log(`${j.plan.id}: ${j.plan.status} (${j.plan.summary})`);
} else { console.error("usage: cli.ts status | ask [--conv N] [--wait S] [--id ID] TEXT | sub ID [--wait S] | entries [--conv N] [--after ID] | ui | watch | approvals | deny PLAN [reason]"); process.exit(2); }
