// mock-api.js: DEV ONLY. The fixture answers to every /api request the console makes, as a pure function (no DOM), so
// the same routes serve the single-file mock-up (through mock-shim.js and core.js's transport seam) and the dev server
// web-dev/serve-dev.mjs (which serves the REAL web/ modules under the production Content-Security-Policy).
//
// mockApi(path, opts) → Promise<{ status, body }>. Conversation messages are pushed to subscribers registered with
// onEvent(fn), which the shim's EventSource look-alike and the dev server's SSE stream relay.

import { MOCK_VMS, MOCK_INVENTORY, MOCK_NETWORKS, MOCK_MISC, MOCK_TRANSCRIPT, mockStats, mockActivity, mockVm } from "./fixtures.js";

// One transcript per conversation: ops has the fixture exchange, triage a short report, the rest start empty. A new
// conversation appears in /api/conversations once its first message is sent (as in the agent).
const TRIAGE = [{ id: 1, role: "user", text: "Alert from guard: sbx-alpha-03 probed 14 ports on the backend network." }, { id: 2, role: "assistant", text: "**Lead:** the probes came from a port scanner started inside the sandbox at 18:51. It was contained (paused) at 18:52; nothing reached the backend VMs. Releasing it needs the owner's Touch ID." }];
const transcripts = new Map([["ops", MOCK_TRANSCRIPT.slice()], ["triage", TRIAGE], ["lab-03-setup", []]]);
export const transcriptOf = (conv) => transcripts.get(conv) ?? [];
const listeners = new Set();
/** Subscribe to stream events: fn(type, data, conv). */
export function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let nextId = 100;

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
		if (p === "/api/conversations") return json(Object.fromEntries([...transcripts.keys()].map((k) => [k, MOCK_MISC.conversations[k] ?? transcripts.get(k).length])));
		if (p === "/api/status") return json(MOCK_MISC.status);
		if (p === "/api/approvals") return json(MOCK_MISC.approvals);
		if (p === "/api/delegations") return json(MOCK_MISC.delegations.filter((w) => !w.ended));
		if (p === "/api/watch") return json(MOCK_MISC.watch);
		const verb = p.match(/^\/api\/view\/([a-z-]+)$/)?.[1];
		if (simFailing.has(verb)) return json({ error: `mock: /api/view/${verb} failing on purpose (test)` }, 502);
		switch (verb) {
			case "vms": return json(MOCK_VMS);
			case "inventory": return json({ ...MOCK_INVENTORY, running: Date.now() < refresh.runningUntil });
			case "networks": return json(MOCK_NETWORKS);
			case "vm": { const v = mockVm(name); return v ? json(v) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-inventory": { const e = MOCK_INVENTORY.vms.find((x) => x.vm === name); return e ? json(e) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-stats": { const s = mockStats(name); return s ? json(s) : json({ error: `no VM called ${name}` }, 404); }
			case "vm-activity": return mockVm(name) ? json(mockActivity(name)) : json({ error: `no VM called ${name}` }, 404);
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
	// Phase 10 stage 3: revoking a window ends it (it leaves the open list).
	const rev = p.match(/^\/api\/delegations\/([^/]+)\/revoke$/);
	if (rev && method === "POST") {
		const w = MOCK_MISC.delegations.find((x) => x.id === rev[1]);
		if (!w) return json({ error: `no window ${rev[1]}` }, 404);
		w.ended = { at: new Date().toISOString(), reason: body.reason ?? "revoked" };
		return json(w);
	}
	const appr = p.match(/^\/api\/approvals\/([^/]+)\/(approve-options|approve|deny)$/);
	if (appr) {
		if (appr[2] === "approve-options") return json({ publicKey: { challenge: "AAAA", allowCredentials: [{ type: "public-key", id: "AAAA" }], timeout: 60000, rpId: "localhost" } });
		// The decided plan leaves "pending" and shows under "recent decisions" (approved plans can still be withdrawn there).
		const plan = MOCK_MISC.approvals.pending.find((x) => x.id === appr[1]) ?? MOCK_MISC.approvals.recent.find((x) => x.id === appr[1]);
		const status = appr[2] === "deny" ? "denied" : "approved";
		MOCK_MISC.approvals.pending = MOCK_MISC.approvals.pending.filter((x) => x.id !== appr[1]);
		MOCK_MISC.approvals.recent = [{ ...plan, status, decision: { at: new Date().toISOString() } }, ...MOCK_MISC.approvals.recent.filter((x) => x.id !== appr[1])];
		return json({ plan: { status }, wake: "delivered" });
	}
	const msg = p.match(/^\/api\/conversations\/([^/]+)\/messages$/);
	if (msg) {
		const conv = decodeURIComponent(msg[1]);
		if (!transcripts.has(conv)) transcripts.set(conv, []);
		const t = transcripts.get(conv);
		const user = { id: nextId++, role: "user", text: body.text };
		t.push(user); emit("entries", [user], conv);
		emit("live", { busy: true, partial: "Looking at the inventory", tools: [{ name: "vm_inventory", status: "running" }] }, conv);
		setTimeout(() => { const a = { id: nextId++, role: "assistant", text: "This is the **mock-up**: no agent is behind it. In the console the agent would answer here, using `vm_inventory` for patch levels and watched units." }; t.push(a); emit("entries", [a], conv); emit("live", { busy: false }, conv); }, 1800);
		return json({ accepted: true });
	}
	return json({ error: `mock: no fixture for ${method} ${p}` }, 404);
}
function emit(type, data, conv) { for (const l of listeners) l(type, data, conv); }
/** Test hook: delete a VM from the fixtures (as if destroyed while the console is open). */
export function removeVm(vm) { for (const a of [MOCK_VMS, MOCK_INVENTORY.vms]) { const i = a.findIndex((x) => (x.name ?? x.vm) === vm); if (i >= 0) a.splice(i, 1); } return true; }
/** Test hook (web-dev/scene3d-test.mjs via mock-sim.js): view verbs that answer 502, to test a failing source. */
export const simFailing = new Set();
/** Simulation hook (web-dev/mock-sim.js, 3D tab): an inventory collection "runs" for ms milliseconds. */
export function simCollect(ms) { refresh.runningUntil = Math.max(refresh.runningUntil, Date.now() + ms); }
/** Test hook: change one VM's pending count, so a refresh has a real difference to apply. */
export function setPending(vm, n) { const e = MOCK_INVENTORY.vms.find((x) => x.vm === vm); e.patch.pending = n; return true; }
