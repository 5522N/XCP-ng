// mock-api.js: DEV ONLY. The fixture answers to every /api request the console makes, as a pure function (no DOM), so
// the same routes serve the single-file mock-up (through mock-shim.js and core.js's transport seam) and the dev server
// web-dev/serve-dev.mjs (which serves the REAL web/ modules under the production Content-Security-Policy).
//
// mockApi(path, opts) → Promise<{ status, body }>. Conversation messages are pushed to subscribers registered with
// onEvent(fn), which the shim's EventSource look-alike and the dev server's SSE stream relay.

import { MOCK_VMS, MOCK_INVENTORY, MOCK_NETWORKS, MOCK_MISC, MOCK_TRANSCRIPT, mockStats, mockActivity, mockVm } from "./fixtures.js";

export const transcript = MOCK_TRANSCRIPT.slice();
const listeners = new Set();
export function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let nextId = transcript.length + 1;

const json = (body, status = 200) => Promise.resolve({ status, body: structuredClone(body) });
const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
const refresh = { runningUntil: 0, last: new Map() };

export async function mockApi(path, opts = {}) {
	const url = new URL(path, "http://mock.invalid");
	if (url.pathname === "/api/ui/client-error" || url.pathname === "/api/ui/logout") return json({ ok: true });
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
/** Simulation hook (web-dev/mock-sim.js, 3D tab): an inventory collection "runs" for ms milliseconds. */
export function simCollect(ms) { refresh.runningUntil = Math.max(refresh.runningUntil, Date.now() + ms); }
/** Test hook: change one VM's pending count, so a refresh has a real difference to apply. */
export function setPending(vm, n) { const e = MOCK_INVENTORY.vms.find((x) => x.vm === vm); e.patch.pending = n; return true; }
