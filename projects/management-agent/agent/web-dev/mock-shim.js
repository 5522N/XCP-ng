// mock-shim.js: DEV ONLY. Installs a fixture transport into core.js's api() seam so the real console modules run with
// no network access, inside the single-file mock-up that build-mockup.mjs writes. Never loaded by the served console.
//
// What it fakes: every GET the console makes (/api/conversations, /api/status, /api/view/<verb>, /api/watch,
// /api/approvals), the conversation stream (an EventSource look-alike that replays MOCK_TRANSCRIPT and answers new
// messages with a canned reply), POST /api/inventory/refresh (started, then 409 while "running", then 429 for 2 min, as
// the contract says), the emergency stop/release POSTs, and the Touch ID ceremony (a fake navigator.credentials, so
// "approve with touch id" can be clicked through; nothing is real).
//
// Scripted views for screenshots: a URL hash such as #theme=light&density=default&tab=network&vm=db-01&itab=patch&focus=1
// &w=900&issue=security&group=network&sel=web-01,web-02 sets the console's stored preferences BEFORE the modules read
// them, then opens the VM and ticks rows once the page has started. Without a hash the mock-up opens like the console.

import { setTransport, hooks, $ } from "./core.js";
import { MOCK_VMS, MOCK_INVENTORY, MOCK_NETWORKS, MOCK_MISC, MOCK_TRANSCRIPT, mockStats, mockActivity, mockVm } from "./fixtures.js";

const hash = new URLSearchParams(location.hash.slice(1));
const put = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
if (hash.size) {
	if (hash.get("theme")) put("vmh-theme", hash.get("theme"));
	put("vmh-density", hash.get("density") ?? "compact");
	if (hash.get("tab")) put("vmh-tab", hash.get("tab"));
	put("vmh-insp-tab", JSON.stringify(hash.get("itab") ?? "overview"));
	put("vmh-focus", JSON.stringify(hash.get("focus") === "1"));
	put("vmh-panel-w", hash.get("w") ? hash.get("w") : "null");
	put("vmh-fleet", JSON.stringify({ q: hash.get("q") ?? "", issue: hash.get("issue") ?? null, power: "all", os: "all", role: "all", policy: "all", group: hash.get("group") ?? "none", sort: hash.get("sort") ?? "name", dir: 1 }));
}

const json = (body, status = 200) => Promise.resolve({ status, body: structuredClone(body) });
const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
const refresh = { runningUntil: 0, last: new Map() };
const transcript = MOCK_TRANSCRIPT.slice();
const listeners = new Set();
let nextId = transcript.length + 1;

async function mockApi(path, opts = {}) {
	const url = new URL(path, "http://mock.invalid");
	const p = url.pathname, method = opts.method ?? "GET", body = opts.body ? JSON.parse(opts.body) : {};
	const name = url.searchParams.get("name");
	await delay(60 + Math.random() * 120);
	if (method === "GET") {
		if (p === "/api/conversations") return json(MOCK_MISC.conversations);
		if (p === "/api/status") return json(MOCK_MISC.status);
		if (p === "/api/approvals") return json(MOCK_MISC.approvals);
		if (p === "/api/watch") return json(MOCK_MISC.watch);
		const verb = p.match(/^\/api\/view\/([a-z-]+)$/)?.[1];
		switch (verb) {
			case "vms": return json(MOCK_VMS);
			case "inventory": return json({ ...MOCK_INVENTORY, running: Date.now() < refresh.runningUntil });
			case "networks": return json(MOCK_NETWORKS);
			case "vm": { const v = mockVm(name); return v ? json(v) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-inventory": { const e = MOCK_INVENTORY.vms.find((x) => x.vm === name); return e ? json(e) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-stats": { const s = mockStats(name); return s ? json(s) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-activity": return json(mockActivity(name));
			case undefined: break;
			default: if (Object.hasOwn(MOCK_MISC, verb)) return json(MOCK_MISC[verb]);
		}
		return json({ error: `mock: no fixture for ${p}` }, 404);
	}
	if (p === "/api/inventory/refresh") {
		const scope = body.vm ?? "*";
		if (Date.now() < refresh.runningUntil) return json({ error: "an inventory collection is already running" }, 409);
		if (Date.now() - (refresh.last.get(scope) ?? 0) < 120_000) return json({ error: `the inventory of ${scope === "*" ? "all VMs" : scope} was collected less than 2 minutes ago` }, 429);
		refresh.last.set(scope, Date.now()); refresh.runningUntil = Date.now() + 20_000;
		return json({ started: true, vms: scope === "*" ? MOCK_INVENTORY.vms.filter((e) => e.status !== "skipped").map((e) => e.vm) : [scope] });
	}
	const vmAct = p.match(/^\/api\/vms\/([^/]+)\/(contain|release)$/);
	if (vmAct) return json({ plan: { id: "p-mock", status: decodeURIComponent(vmAct[1]).startsWith("sbx-") && vmAct[2] === "contain" ? "running" : "pending" } });
	const appr = p.match(/^\/api\/approvals\/([^/]+)\/(approve-options|approve|deny)$/);
	if (appr) {
		if (appr[2] === "approve-options") return json({ publicKey: { challenge: "AAAA", allowCredentials: [{ type: "public-key", id: "AAAA" }], timeout: 60000, rpId: "localhost" } });
		MOCK_MISC.approvals.pending = MOCK_MISC.approvals.pending.filter((x) => x.id !== appr[1]);
		return json({ plan: { status: appr[2] === "deny" ? "denied" : "approved" }, wake: "delivered" });
	}
	const msg = p.match(/^\/api\/conversations\/([^/]+)\/messages$/);
	if (msg) {
		const user = { id: nextId++, role: "user", text: body.text };
		transcript.push(user); emit("entries", [user]);
		emit("live", { busy: true, partial: "Looking at the inventory", tools: [{ name: "vm_inventory", status: "running" }] });
		setTimeout(() => { const a = { id: nextId++, role: "assistant", text: "This is the **mock-up**: no agent is behind it. In the console the agent would answer here, using `vm_inventory` for patch levels and watched units." }; transcript.push(a); emit("entries", [a]); emit("live", { busy: false }); }, 1800);
		return json({ accepted: true });
	}
	return json({ error: `mock: no fixture for ${method} ${p}` }, 404);
}
function emit(type, data) { for (const l of listeners) l(type, data); }
/** An EventSource look-alike: replays the transcript once, then relays emit() calls. */
function mockStream() {
	const handlers = {};
	const es = { readyState: 1, onopen: null, onerror: null, addEventListener: (t, f) => { (handlers[t] ??= []).push(f); }, close() { listeners.delete(fwd); es.readyState = 2; } };
	const fwd = (t, d) => (handlers[t] ?? []).forEach((f) => f({ data: JSON.stringify(d) }));
	listeners.add(fwd);
	setTimeout(() => { es.onopen?.(); fwd("entries", transcript); fwd("live", { busy: false }); }, 50);
	return es;
}
setTransport({ api: mockApi, stream: mockStream });

// Touch ID stand-in: resolves with a dummy assertion so the approve flow can be clicked through in the mock-up.
try {
	const buf = new Uint8Array([1, 2, 3]).buffer;
	Object.defineProperty(navigator, "credentials", { configurable: true, value: { get: () => delay(700, { id: "mock", response: { clientDataJSON: buf, authenticatorData: buf, signature: buf } }) } });
	if (!window.PublicKeyCredential) window.PublicKeyCredential = function () {};
} catch {}

// A visible marker in the top bar, and the scripted view once the console has started.
setTimeout(() => {
	$("#status-tags")?.parentNode.insertBefore(Object.assign(document.createElement("span"), { className: "tag muted", textContent: "mock-up", title: "Clickable mock-up of the phase 9 console. Placeholder VMs; nothing here talks to a host." }), $("#status-tags"));
}, 0);
setTimeout(async () => {
	if (hash.get("vm")) await hooks.openInspector(hash.get("vm"));
	for (const n of (hash.get("sel") ?? "").split(",").filter(Boolean)) document.querySelector(`tr.vrow[data-vm="${CSS.escape(n)}"] input`)?.click();
	if (hash.get("ready")) document.body.dataset.mockReady = "1";
}, 900);
