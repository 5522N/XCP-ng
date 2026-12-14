// mock-api.js: DEV ONLY. The fixture answers to every /api request the console makes, as a pure function (no DOM), so
// the same routes serve the single-file mock-up (through mock-shim.js and core.js's transport seam) and the dev server
// web-dev/serve-dev.mjs (which serves the REAL web/ modules under the production Content-Security-Policy).
//
// mockApi(path, opts) → Promise<{ status, body }>. Conversation messages are pushed to subscribers registered with
// onEvent(fn), which the shim's EventSource look-alike and the dev server's SSE stream relay.

import { MOCK_VMS, mockBios, mockAudit, mockMemory, mockMemoryHistory, MOCK_INVENTORY, MOCK_NETWORKS, MOCK_MISC, MOCK_TRANSCRIPT, mockStats, mockActivity, mockVm, mockHardwareCritical, mockHardwareBetween, MOCK_METRIC_NAMES, MOCK_METRIC_UUIDS, MOCK_METRIC_VM_NAMES, MOCK_JOB_OUTPUT, mockAvailability, mockOutages, mockArcGaps, MOCK_REPORTS, MOCK_DIGEST } from "./fixtures.js";

// One transcript per conversation: ops has the fixture exchange, triage a short report, the rest start empty. A new
// conversation appears in /api/conversations once its first message is sent (as in the agent).
const TRIAGE = [{ id: 1, role: "user", text: "Alert from guard: sbx-alpha-03 probed 14 ports on the backend network." }, { id: 2, role: "assistant", text: "**Lead:** the probes came from a port scanner started inside the sandbox at 18:51. It was contained (paused) at 18:52; nothing reached the backend VMs. Releasing it needs the owner's Touch ID." }];
const transcripts = new Map([["ops", MOCK_TRANSCRIPT.slice()], ["triage", TRIAGE], ["lab-03-setup", []], ["old-drill", [{ id: 1, role: "user", text: "Run the restore drill on test-arch-01." }]],
	// Task 3b: a per-incident triage conversation (read-only in the console; the agent refuses messages to it).
	["incident-guard-web-01-1", [{ id: 1, role: "assistant", text: "SUMMARY: expected: a planned scan of web-01." }]]]);
// Archiving (agent src/archive.ts): "old-drill" starts archived by the automatic sweep; the rules mirror the agent's
// (ops refused, unknown names refused, a message restores). lastUsed: hours since each conversation was used.
const PROTECTED = ["ops", "watch", "triage"];
const archived = new Map([["old-drill", { at: new Date(Date.now() - 2 * 86400_000).toISOString(), by: "auto" }]]);
const lastUsedH = { ops: 0.2, triage: 5, "lab-03-setup": 30, "old-drill": 130, "incident-guard-web-01-1": 2 };
const convRows = () => [...transcripts.keys()].sort((a, b) => (a === "ops" ? -1 : b === "ops" ? 1 : a.localeCompare(b))).map((k) => {
	const a = archived.get(k);
	return { name: k, id: MOCK_MISC.conversations[k] ?? transcripts.get(k).length, last_active: new Date(Date.now() - (lastUsedH[k] ?? 0) * 3600_000).toISOString(),
		archived: !!a, archived_at: a?.at ?? null, archived_by: a?.by ?? null, protected: PROTECTED.includes(k) };
});
export const transcriptOf = (conv) => transcripts.get(conv) ?? [];
const listeners = new Set();
/** Subscribe to stream events: fn(type, data, conv). */
export function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let nextId = 100;

const json = (body, status = 200) => Promise.resolve({ status, body: structuredClone(body) });
const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
/** "ok" or "critical": which hardware fixture GET /api/view/hardware serves (the ui-test flips it). */
export const hwVariant = { v: "ok" };
/** "ok" or "none": which firmware fixture GET /api/view/firmware serves ("none" = no check has run yet, latest null). */
export const fwVariant = { v: "ok" };
// Task 9: every Stop the console POSTed (path and body), read back by the UI test through window.__mock.stopLog.
export const stopLog = [];
// Task 9 fix round 1: test hooks. delegationsDelay slows /api/delegations (the await between building a running card and
// attaching it); addRunning adds a running host plan with the given job text; setJob changes a plan's job text.
export const delegationsDelay = { ms: 0 };
export function addRunning(id, text) {
	MOCK_MISC.approvals.running.push({ id, verb: "host_maintenance", status: "executing", summary: `Host maintenance ${id}`, created: new Date().toISOString(), finished: null, key: "agent-ops-92" });
	MOCK_JOB_OUTPUT[id] = text; return true;
}
export function setJob(id, text) { MOCK_JOB_OUTPUT[id] = text; return true; }
/** The hardware fixture with the controller's slot sensor (08-PCI 1) cool, so it falls out of the five hottest rows. */
function mockHardwareSlotCold() {
	const hw = structuredClone(MOCK_MISC.hardware);
	hw.readings.sensors.find((s) => s.name === "08-PCI 1").c = 20;
	return hw;
}
/** Wave 1.1 metrics view: "ok", "error" (the broker's { error: "metrics store unavailable" }) or "empty" (no series). `log` keeps the
 *  query strings of the calls (the ui-test reads from/to/series back). */
export const metricsVariant = { v: "ok" };
export const metricsLog = [];
/** VM history and availability: "ok", "error" (the broker's { error: "availability unavailable" }) or "empty" (no VM in the answer).
 *  `log` keeps the query strings of the calls (the ui-test reads days/vm/format back). */
export const availVariant = { v: "ok" };
/** Restore proofs (roadmap 2.7): "ok" (the fixture), "error" (the broker had no restore proofs to give), "off" (RESTORE_OFF:
 *  no next test, the ledger still served) or "missing" (an older agent without the view: 404). `shotLog` keeps the uuids whose
 *  boot screenshot the console asked for (mock-shim.js media.restoreShot). */
export const restoresVariant = { v: "ok" };
/** Roadmap 2.2 (host_bios): "ok" (a running watch and the experiments), "idle" (no running experiment), "cycle" (running, in its
 *  host cycle), "error" (the broker had no BIOS view to give) or "missing" (an older agent without the view: 404). */
export const biosVariant = { v: "ok" };
/** Roadmap 3.2: the Audit tab: "ok", "fail" (the broker's check names a failing seq), "nokey", "error" (the broker could not give
 *  it) or "missing" (an older agent without the view: 404). `auditLog` keeps the query strings asked for (verify=1). */
export const auditVariant = { v: "ok" };
/** Roadmap 3.3: the Memory tab: "ok" (three entries, two drafts), "empty", "error" (the broker could not give it) or "missing"
 *  (an older agent without the view: 404). */
export const memoryVariant = { v: "ok" };
/** Final review I4: every history query the Memory tab asked (read back by ui-test.mjs through window.__mock.memoryLog). */
export const memoryLog = [];
export const auditLog = [];
export const shotLog = [];
export const availLog = [];

/** A placeholder answer for /api/view/metrics, shaped like the broker's /v1/metrics: hw.inlet has ONE gap (a null in the middle),
 *  every other series is whole; markers sit inside the asked range, with a label that carries markup to prove it stays text. */
function mockMetrics(url) {
	metricsLog.push(url.search);
	if (metricsVariant.v === "error") return json({ error: "metrics store unavailable" });
	if (url.searchParams.get("list") === "1") return json({ names: MOCK_METRIC_NAMES });
	const to = Date.parse(url.searchParams.get("to") ?? "") || Date.now(), from = Date.parse(url.searchParams.get("from") ?? "") || to - 6 * 3600_000;
	const n = Math.min(Number(url.searchParams.get("points")) || 120, 300);
	// Only series the store knows are answered (as the broker does), so a console asking for a wrong name gets nothing back.
	const names = (url.searchParams.get("series") ?? "").split(",").filter((n) => MOCK_METRIC_NAMES.includes(n));
	const series = metricsVariant.v === "empty" ? [] : names.map((name, k) => ({ name, step: to - from > 48 * 3600_000 ? "1h" : to - from > 6 * 3600_000 ? "5m" : "raw",
		points: Array.from({ length: n }, (_, i) => {
			if (name === "hw.inlet" && i >= Math.floor(n * 0.45) && i < Math.floor(n * 0.55)) return [Math.round(from + (i / (n - 1)) * (to - from)), null]; // the gap
			if (name.startsWith("hw.fan.") && i >= Math.floor(n * 0.3) && i < Math.floor(n * 0.4)) return [Math.round(from + (i / (n - 1)) * (to - from)), null]; // every fan unread here: the average is null
			// Roadmap 2.2: the BIOS cards ask for hw.ctrl ALONE (their before-window and 7-day band): answer it near the controller's
			// real level, so the mock card's history sits beside its watch readings. Every other query is unchanged.
			const base = name === "hw.ctrl" && names.length === 1 ? 59 : name.startsWith("hw.fan.") ? 32 : name.endsWith(".mem_used_mib") ? 2048 : name.endsWith(".cpu") ? 12 : 30 + k * 3;
			return [Math.round(from + (i / (n - 1)) * (to - from)), +(base + Math.sin(i / 9 + k) * (name.endsWith(".mem_used_mib") ? 200 : 3)).toFixed(2)];
		}) }));
	// A VM with a third unit: net_rx_bps is returned beside cpu and memory for the last placeholder VM.
	if (names.includes(`vm.${MOCK_METRIC_UUIDS[2]}.cpu`) && metricsVariant.v !== "empty") series.push({ name: `vm.${MOCK_METRIC_UUIDS[2]}.net_rx_bps`, step: "raw", points: Array.from({ length: n }, (_, i) => [Math.round(from + (i / (n - 1)) * (to - from)), 1500 + i * 40]) });
	const at = (f) => Math.round(from + f * (to - from));
	// Final-review I2: "manyplans" sends 120 plan markers and ONE BIOS marker newer than all of them (the old ascending cut at 60
	// dropped it); the chart must still draw the BIOS line and label.
	if (metricsVariant.v === "manyplans") {
		const many = [...Array.from({ length: 120 }, (_, i) => ({ at: at(0.05 + (i / 119) * 0.8), kind: "plan", label: `plan ${i}` })), { at: at(0.95), kind: "bios", label: "ThermalConfig" }];
		return json({ series, markers: many, labels: {} });
	}
	const markers = [{ at: at(0.2), kind: "plan", label: "plan p-41" }, { at: at(0.35), kind: "boot", label: "web-01 boot" }, { at: at(0.5), kind: "firmware", label: "iLO 2.99 <b>x</b>" }, { at: at(0.65), kind: "bios", label: "BIOS" }, { at: at(0.8), kind: "broker", label: "broker start" }, { at: at(0.9), kind: "hardware", label: "fan 6" }];
	return json({ series, markers, labels: Object.fromEntries(MOCK_METRIC_UUIDS.map((u, i) => [`vm.${u}`, MOCK_METRIC_VM_NAMES[i]])) });
}
const refresh = { runningUntil: 0, last: new Map() };
/** Digest tab (Task 5): "on", "off" (AGENT_DIGEST=off: { mode: "off" }) or "capoff" (the capacity view fails as with METRICS_OFF).
 *  `log` keeps every /api/view/digest query string (the ui-test checks a repaint passes the window's start back). */
export const digestVariant = { v: "on" };
export const digestLog = [];
/** Every /api/view/capacity query string: a stored digest must never ask for it (it carries its own figures). */
export const capacityLog = [];
/** /api/view/digest and /api/view/digests as the agent answers them (ui.ts): since (with or without a start), daily, weekly. */
function mockDigest(p, url) {
	if (digestVariant.v === "off") return json({ mode: "off" });
	const kind = url.searchParams.get("kind") ?? (p === "/api/view/digest" ? "since" : "");
	if (p === "/api/view/digests") return kind === "daily" || kind === "weekly" ? json({ mode: "on", kind, items: MOCK_DIGEST.list[kind] }) : json({ error: "kind must be daily or weekly" }, 400);
	digestLog.push(url.search);
	if (kind === "since") {
		const s = url.searchParams.get("since"), t = s ? Date.parse(s) : MOCK_DIGEST.defaultFrom;
		if (s && !Number.isFinite(t)) return json({ error: "since must be an ISO time such as 2026-12-11T09:00:00Z" }, 400);
		const clamped = t < MOCK_DIGEST.defaultFrom - 29 * 86_400_000;
		return json(MOCK_DIGEST.since(clamped ? MOCK_DIGEST.defaultFrom - 29 * 86_400_000 : t, clamped ? "clamped to the last 30 days" : undefined));
	}
	if (kind !== "daily" && kind !== "weekly") return json({ error: "kind must be since, daily or weekly" }, 400);
	const id = url.searchParams.get("id") || MOCK_DIGEST.list[kind][0].id;
	return Object.hasOwn(MOCK_DIGEST[kind], id) ? json(MOCK_DIGEST[kind][id]) : json({ error: `no ${kind} digest ${id}` }, 404);
}

export async function mockApi(path, opts = {}) {
	const url = new URL(path, "http://mock.invalid");
	if (url.pathname === "/api/ui/client-error" || url.pathname === "/api/ui/logout") return json({ ok: true });
	const p = url.pathname, method = opts.method ?? "GET", body = opts.body ? JSON.parse(opts.body) : {};
	const name = url.searchParams.get("name");
	await delay(60 + Math.random() * 120);
	if (method === "GET") {
		if (p === "/api/conversations") return json(Object.fromEntries([...transcripts.keys()].map((k) => [k, MOCK_MISC.conversations[k] ?? transcripts.get(k).length])));
		if (p === "/api/conversations/list") return json({ auto_days: 3, protected: PROTECTED, conversations: convRows() });
		if (p === "/api/status") return json(MOCK_MISC.status);
		if (p === "/api/approvals") return json(MOCK_MISC.approvals);
		if (p === "/api/delegations") { if (delegationsDelay.ms) await delay(delegationsDelay.ms); return json(MOCK_MISC.delegations.filter((w) => !w.ended)); }
		if (p === "/api/watch") return json(MOCK_MISC.watch);
		// The passkeys page (served by serve-dev.mjs; ui-test audits its style): one placeholder credential, so the page
		// draws its list (fingerprint and id are dummies; nothing here is a real key).
		if (p === "/api/passkeys") return json({ credentials: [{ label: "owner · mac touch id", fingerprint: "SHA256:placeholder0000", alg: "ES256", created: "2026-12-01T09:00:00Z", id: "mock-credential-01" }] });
		const job = p.match(/^\/api\/plans\/(p-[a-z0-9]+)\/job$/);
		if (job) return MOCK_JOB_OUTPUT[job[1]] === undefined ? json({ error: `no plan ${job[1]}` }, 404) : json({ id: job[1], status: "executing", output: MOCK_JOB_OUTPUT[job[1]] });
		// Incident reports (Task 6): the agent's own views (src/reports-view.ts), not broker verbs.
		if (p === "/api/view/reports") return json(MOCK_REPORTS.list);
		const rep = p.match(/^\/api\/view\/report\/([^/]+)$/);
		if (rep) return Object.hasOwn(MOCK_REPORTS.detail, rep[1]) ? json(MOCK_REPORTS.detail[rep[1]]) : json({ error: `no report ${rep[1]}` }, 404);
		// Digest (Task 5): the agent's own views, not broker verbs.
		if (p === "/api/view/digest" || p === "/api/view/digests") return mockDigest(p, url);
		const verb = p.match(/^\/api\/view\/([a-z-]+)$/)?.[1];
		if (simFailing.has(verb)) return json({ error: `mock: /api/view/${verb} failing on purpose (test)` }, 502);
		switch (verb) {
			case "vms": return json(MOCK_VMS);
			case "inventory": return json({ ...MOCK_INVENTORY, running: Date.now() < refresh.runningUntil });
			case "networks": return json(MOCK_NETWORKS);
			case "hardware": return json(hwVariant.v === "slotcold" ? mockHardwareSlotCold() : hwVariant.v === "critical" ? mockHardwareCritical() : hwVariant.v === "between" ? mockHardwareBetween() : MOCK_MISC.hardware);
			case "metrics": return mockMetrics(url);
			case "availability": case "outages": case "arc-gaps": {
				availLog.push(`${verb}${url.search}`);
				if (availVariant.v === "error") return json({ error: "availability unavailable" });
				if (verb === "availability") return json(availVariant.v === "empty" ? { vms: [] } : mockAvailability(url.searchParams.get("vm"), url.searchParams.get("days") === "30" ? 30 : 7, availVariant.v));
				if (verb === "outages") return json(availVariant.v === "empty" ? { outages: [] } : mockOutages(url.searchParams.get("vm")));
				return json(availVariant.v === "empty" ? (url.searchParams.get("format") === "csv" ? { format: "csv", csv: "vm,uuid,from,to,minutes,cls,cause,source\n" } : { rows: [] }) : mockArcGaps(url.searchParams.get("format")));
			}
			case "capacity": {
				capacityLog.push(url.search);
				if (digestVariant.v === "capoff") return json({ error: "broker: metrics off" }, 502);
				const to = Date.parse(url.searchParams.get("to") ?? "") || Date.now(), from = Date.parse(url.searchParams.get("from") ?? "") || to - 86_400_000;
				return json(MOCK_DIGEST.capacity(from, to));
			}
			case "restores":
				if (restoresVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (restoresVariant.v === "error") return json({ policy: "owner", off: false, error: true, max_age_days: 35, next: { vm: null, due_at: null, state: "none", plan: null, plan_status: null }, vms: [], leftovers: [] });
				if (restoresVariant.v === "off") return json({ ...MOCK_MISC.restores, off: true, next: { vm: null, due_at: null, state: "off", plan: null, plan_status: null } });
				return json(MOCK_MISC.restores);
			case "firmware": return json(fwVariant.v === "none" ? { latest: null, schedule: null } : MOCK_MISC.firmware);
			case "audit":
				auditLog.push(url.search);
				if (auditVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (auditVariant.v === "error") return json({ error: true, key: false, appending: false, note: null, notes: [], head: null, count: null, torn: null, verify: null, records: [] });
				return json(mockAudit(auditVariant.v));
			case "memory":
				if (memoryVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (memoryVariant.v === "error") return json({ entries: [], drafts_open: null, error: true, approve_at: "http://localhost:8471/approve/memory" });
				// Final review I4: an entry's history (the only query the agent passes for this view); logged for the UI test.
				if (url.searchParams.has("history")) { memoryLog.push(url.search); return json(mockMemoryHistory(url.searchParams.get("history"))); }
				return json(mockMemory(memoryVariant.v));
			case "bios":
				if (biosVariant.v === "missing") return json({ error: "no such view" }, 404);
				if (biosVariant.v === "error") return json({ error: true, active: null, pending: null, readable: false, catalogue: null, running: null, experiments: [], budget_ms: null, latest_start_today: null });
				return json(mockBios(biosVariant.v));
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
	const stop = p.match(/^\/api\/plans\/(p-[a-z0-9]+)\/stop$/);
	if (stop && method === "POST") {
		stopLog.push({ path: p, body });
		const plan = MOCK_MISC.approvals.running.find((x) => x.id === stop[1]);
		return plan?.verb === "host_maintenance" ? json({ id: plan.id, status: plan.status }) : json({ error: "only host_maintenance can be stopped" }, 409);
	}
	// Roadmap 3.2 stage 2: the console's only decision is deny (approving is on the broker's page, which the mock-up does not
	// serve); approve and approve-options are not routes any more, so they fall through to the 404 below.
	const appr = p.match(/^\/api\/approvals\/([^/]+)\/deny$/);
	if (appr && method === "POST") {
		// The denied plan leaves "pending" and shows under "recent decisions".
		const plan = MOCK_MISC.approvals.pending.find((x) => x.id === appr[1]) ?? MOCK_MISC.approvals.recent.find((x) => x.id === appr[1]);
		MOCK_MISC.approvals.pending = MOCK_MISC.approvals.pending.filter((x) => x.id !== appr[1]);
		MOCK_MISC.approvals.recent = [{ ...plan, status: "denied", decision: { at: new Date().toISOString() } }, ...MOCK_MISC.approvals.recent.filter((x) => x.id !== appr[1])];
		return json({ plan: { status: "denied" }, wake: "woken" });
	}
	if (method === "POST" && p === "/api/conversations/archive") {
		const { action, names } = body;
		if (action !== "archive" && action !== "restore") return json({ error: 'action must be "archive" or "restore"' }, 400);
		if (!Array.isArray(names) || !names.length) return json({ error: "names must be a non-empty list" }, 400);
		const bad = names.find((n) => !transcripts.has(n)); if (bad) return json({ error: `no conversation called ${bad}` }, 400);
		if (action === "archive" && names.includes("ops")) return json({ error: "ops is the main conversation and cannot be archived" }, 400);
		const changed = names.filter((n) => (action === "archive" ? !archived.has(n) : archived.has(n)));
		for (const n of changed) action === "archive" ? archived.set(n, { at: new Date().toISOString(), by: "owner" }) : archived.delete(n);
		return json({ action, changed });
	}
	const msg = p.match(/^\/api\/conversations\/([^/]+)\/messages$/);
	if (msg) {
		const conv = decodeURIComponent(msg[1]);
		// As the agent (archive.ts askRefusal, fix round 1 I3): incident-* is reserved for the automatic investigation.
		if (conv.startsWith("incident-")) return { status: 403, body: { error: "incident-* conversations are read-only: they belong to the automatic investigation; ask in another conversation (for example ops)" } };
		archived.delete(conv); // a message to an archived conversation restores it (as the agent does)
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
