// inventory-test.ts: offline unit tests for phase 9 on the agent's side: the inventory duty's decisions (src/duties.ts
// inventoryFindings and the duty itself), the console's new views and their routing and validation (src/ui.ts), the
// vm-activity merge with the agent's own Watch-feed items, POST /api/inventory/refresh, the vm_inventory tool
// (src/skills.ts), and the AGENT_INVENTORY_ALERTS switch in model.sh. No broker, no model, no host, no Docker.
// Run: node projects/management-agent/agent/tests/inventory-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// How it stays offline (the same tricks as duties-test.ts and tools-test.ts):
//   - the broker is a stub of globalThis.fetch that answers per path and records every call;
//   - ui.ts routes are called through createUi(...) with a fake Harness whose snapshot() answers per document;
//   - the duty's run phase is driven with a fake runtime, so the "quiet" rule (no notification) is tested for real.
// Not covered here: main.ts's access gate (bearer, or session + CSRF header) in front of handleAuthed(); main.ts cannot
// be imported (importing it starts the server). Its text is read to check the triage tool list and the phase.
// Fixtures use placeholder VM names and no addresses (the pre-commit hook refuses site values in tracked files).
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// site.ts refuses to load without these (up.sh sets them in the container): documentation values only, set BEFORE the
// modules load (static imports are hoisted, so the modules are imported dynamically below).
for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
	process.env[k] ??= v;
const { DUTIES, createDuties, inventoryFindings, INVENTORY_LIMITS, Feed } = await import("../src/duties.ts");
const { createUi, viewPath, namesVm, mergeActivity, validVmName } = await import("../src/ui.ts");
const { createSkills, compactInventory } = await import("../src/skills.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
/** The durable runtime hands a duty its previous state deep-frozen (pi-durable cached-storage freeze()). */
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
const frozen = (s: any) => deepFreeze(structuredClone(s));
const HOUR = 3600_000, DAY = 24 * HOUR;

// ---- fake broker: replies by path (after /v1/), each { status, body }; every call recorded.
type Reply = { status: number; body: unknown };
let replies: Record<string, Reply> = {};
const calls: { path: string; method: string; body: any }[] = [];
globalThis.fetch = (async (url: string, init: any = {}) => {
	const path = String(url).replace(/^.*?\/v1\//, "");
	calls.push({ path, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
	const r = Object.hasOwn(replies, path) ? replies[path] : { status: 404, body: { error: `no VM called ${path}` } };
	return new Response(JSON.stringify(r.body), { status: r.status });
}) as unknown as typeof fetch;

// ---- fixtures: one inventory entry per VM, overridable per test.
const T0 = Date.parse("2026-12-01T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
function entry(vm: string, over: any = {}): any {
	return {
		vm, uuid: `uuid-${vm}`, kind: "linux", status: "ok", collected_at: iso(T0 - HOUR), stale: false, policy: "auto",
		os: { pretty: "Rocky Linux 10", kernel_running: "6.12.0-1", kernel_installed: "6.12.0-1", kernel_current: true },
		patch: { manager: "dnf", pending: 0, security: 0, reboot_needed: false, last_update: iso(T0 - 5 * DAY), pending_list: [],
			monthly: { month: "2026-12", result: "ok", detail: null } },
		uptime_s: 86400, load: [0.1, 0.2, 0.3], memory: { total_mib: 4096, available_mib: 2048 },
		disks: [{ mount: "/", size_gib: 20, used_pct: 40 }],
		processes: { top_cpu: [{ pid: 1, user: "root", cpu: 1, mem: 1, etime: "1-00:00:00", command: "systemd" }], top_mem: [] },
		units: { failed: [], watched: [{ unit: "nginx.service", active: "active", sub: "running", enabled: "enabled", since: null, restartable: true }] },
		ports: [{ proto: "tcp", local: "*:22", process: "sshd" }],
		...over,
	};
}
const inventory = (vms: any[], generatedAt: string | null = iso(T0 - HOUR)) => ({
	generated_at: generatedAt, next_run: iso(T0 + 5 * HOUR), running: false, schedule: "every 6 h, and after each monthly patch run",
	summary: { vms: vms.length, collected: vms.filter((v) => v.status === "ok").length, unreachable: 0, skipped: 0, patched_this_month: 0, patch_failed: 0,
		pending_updates: 0, security_updates: 0, reboot_pending: 0, kernel_behind: 0, failed_units: 0, watched_down: 0 },
	vms,
});
/** An inventory collected an hour before `now`, for tests that move the clock (so no "stale" finding joins in). */
const invAt = (vms: any[], now: number) => inventory(vms, iso(now - HOUR));

// =====================================================================================================================
// 1. The inventory duty's decisions (inventoryFindings)
// =====================================================================================================================
{
	// Observe mode: a watched unit down is reported at once, as info; it ends as info too.
	const down = entry("web-01", { units: { failed: [], watched: [{ unit: "nginx.service", active: "failed", sub: "failed", enabled: "enabled", since: null, restartable: true }] } });
	const r1 = inventoryFindings(inventory([down]), null, T0, false);
	check("observe mode: a watched unit not active is one INFO event at once; the duty stays ok (it ran) and counts it in the summary",
		r1.ok && /findings standing: 1; observe mode$/.test(r1.summary) && r1.events.length === 1 && r1.events[0].level === "info" && /web-01: watched unit nginx\.service is failed\/failed/.test(r1.events[0].text), JSON.stringify(r1.events));
	const r2 = inventoryFindings(inventory([down]), frozen(r1.state), T0 + 30 * 60_000, false);
	check("observe mode: the same finding is not repeated on the next run (a frozen previous state is not mutated)", r2.events.length === 0 && r2.ok, JSON.stringify(r2.events));
	const r3 = inventoryFindings(inventory([entry("web-01")]), frozen(r2.state), T0 + HOUR, false);
	check("observe mode: the unit active again is one info 'resolved' line, and the duty is ok",
		r3.ok && r3.events.length === 1 && r3.events[0].level === "info" && /resolved: web-01: watched unit nginx/.test(r3.events[0].text), JSON.stringify(r3.events));
	const al = inventoryFindings(inventory([entry("web-01", { units: { failed: [], watched: [{ unit: "nginx.service", active: "failed", sub: "failed", enabled: null, since: null, restartable: true }] } })]), null, T0, true);
	check("alerts mode: the duty is NOT ok while a finding stands, and says FINDINGS", !al.ok && /FINDINGS: 1; alerts on$/.test(al.summary), al.summary);
	check("the summary names the mode", /observe mode$/.test(r3.summary) && /alerts on$/.test(inventoryFindings(inventory([]), null, T0, true).summary), r3.summary);
}
{
	// Housekeeping 2026-12-04: XO / Node behind on the xo VM (the broker's xo_updates), reported at once; "cannot tell"
	// (null) keeps the finding; current again resolves it; a text from the internet is clipped.
	const xu = (xo: boolean | null, node: boolean | null) => entry("xo", { xo_updates: { status: "ok", installed: { xo_server: "5.214.1", node: "v26.13.1", commit_date: "2026-11-27" }, upstream: { xo_server: "5.215.0", node_lts: "v26.14.0" }, xo_behind: xo, node_behind: node } });
	const a = inventoryFindings(inventory([xu(true, true)]), null, T0, false);
	check("xo: XO and Node behind are two findings at once, naming both versions and the owner's Touch ID",
		a.events.length === 2 && a.events.some((e) => /xo: Xen Orchestra is behind \(xo-server 5\.214\.1 installed, 5\.215\.0 on master; checkout of 2026-11-27\): updating it is the owner's decision, with Touch ID/.test(e.text))
		&& a.events.some((e) => /xo: Node\.js is behind \(v26\.13\.1 installed, newest LTS v26\.14\.0\)/.test(e.text)), JSON.stringify(a.events));
	const b = inventoryFindings(inventory([xu(null, null)]), frozen(a.state), T0 + HOUR, false);
	check("xo: a check that cannot tell keeps both findings (no event)", b.events.length === 0 && Object.keys(b.state.problems).filter((k) => /^(xo|node):xo$/.test(k)).length === 2, JSON.stringify(b.state.problems));
	const c = inventoryFindings(inventory([xu(false, true)]), frozen(b.state), T0 + 2 * HOUR, false);
	check("xo: XO current again resolves its finding; Node's stands", c.events.length === 1 && /resolved: xo: Xen Orchestra is behind/.test(c.events[0].text) && !!c.state.problems["node:xo"], JSON.stringify(c.events));
	const d = inventoryFindings(inventory([entry("web-01", { xo_updates: "junk" })]), null, T0, false);
	check("xo: a malformed xo_updates is ignored", d.events.length === 0);
	const long = entry("xo", { xo_updates: { xo_behind: true, installed: { xo_server: "1".repeat(500) }, upstream: { xo_server: "2" } } });
	check("xo: a long version text is clipped", (inventoryFindings(inventory([long]), null, T0, false).events[0]?.text.length ?? 999) < 400);
}
{
	// A Windows service state "Running" counts as up (the broker may not normalise it); "Stopped" does not.
	const w = (active: string) => entry("win-app-01", { kind: "windows", units: { failed: [], watched: [{ unit: "W3SVC", active, sub: "", enabled: "auto", since: null, restartable: false }] } });
	check("a Windows service reported as 'Running' counts as up", inventoryFindings(inventory([w("Running")]), null, T0, true).events.length === 0);
	const st = inventoryFindings(inventory([w("Stopped")]), null, T0, true);
	check("a Windows service reported as 'Stopped' is a finding (no empty '/' when sub is empty)", st.events.length === 1 && /W3SVC is Stopped$/.test(st.events[0].text), JSON.stringify(st.events));
}
{
	// Security updates: the 14-day clock, kept across runs, untouched by "cannot tell" (null) and by an unreachable run.
	const sec = (n: number | null, over: any = {}) => entry("db-01", { patch: { ...entry("db-01").patch, security: n, pending: n ?? null }, ...over });
	const a = inventoryFindings(invAt([sec(3)], T0), null, T0, false);
	check("security updates pending: no finding on day 0, but the clock starts", a.events.length === 0 && a.ok && a.state.since["security:db-01"]?.at === iso(T0), JSON.stringify(a.state.since));
	const b = inventoryFindings(invAt([sec(null)], T0 + 5 * DAY), frozen(a.state), T0 + 5 * DAY, false);
	check("security count null (cannot tell) keeps the clock's start", b.state.since["security:db-01"]?.at === iso(T0), JSON.stringify(b.state.since));
	const c = inventoryFindings(invAt([sec(null, { status: "unreachable", collected_at: iso(T0 + 6 * DAY) })], T0 + 6 * DAY), frozen(b.state), T0 + 6 * DAY, false);
	check("an unreachable collection keeps the clock's start", c.state.since["security:db-01"]?.at === iso(T0), JSON.stringify(c.state.since));
	const d = inventoryFindings(invAt([sec(2)], T0 + 14 * DAY - HOUR), frozen(c.state), T0 + 14 * DAY - HOUR, false);
	check("security updates pending just under 14 days: still no finding", d.events.length === 0, JSON.stringify(d.events));
	const e = inventoryFindings(invAt([sec(2)], T0 + 15 * DAY), frozen(d.state), T0 + 15 * DAY, false);
	check("security updates pending over 14 days: one info finding in observe mode",
		e.events.length === 1 && e.events[0].level === "info" && /db-01 has had security updates pending for 15 days \(2 now; first seen 2026-12-01\)/.test(e.events[0].text), JSON.stringify(e.events));
	// The owner switches to alerts (AGENT_INVENTORY_ALERTS=1): the standing finding is raised once, as an alert.
	const f = inventoryFindings(invAt([sec(2)], T0 + 15 * DAY + HOUR), frozen(e.state), T0 + 15 * DAY + HOUR, true);
	check("switch to alerts: the standing finding is raised once as an ALERT", f.events.length === 1 && f.events[0].level === "alert" && /security updates/.test(f.events[0].text), JSON.stringify(f.events));
	const g = inventoryFindings(invAt([sec(5)], T0 + 15 * DAY + 2 * HOUR), frozen(f.state), T0 + 15 * DAY + 2 * HOUR, true);
	check("alerts mode: not raised again when the count changes (fixed key)", g.events.length === 0, JSON.stringify(g.events));
	const h = inventoryFindings(invAt([sec(0)], T0 + 16 * DAY), frozen(g.state), T0 + 16 * DAY, true);
	check("alerts mode: security updates installed -> one RECOVERED event and the clock stops",
		h.events.length === 1 && h.events[0].level === "recovered" && !h.state.since["security:db-01"] && h.ok, JSON.stringify([h.events, h.state.since]));
	// A switch back to observe mode raises nothing.
	const i = inventoryFindings(invAt([sec(0)], T0 + 16 * DAY + HOUR), frozen(h.state), T0 + 16 * DAY + HOUR, false);
	check("switch back to observe mode: no events", i.events.length === 0);
}
{
	// A finding raised before an unreachable collection is kept (not cleared) while the VM cannot be read.
	const down = entry("build-arch-01", { units: { failed: [], watched: [{ unit: "sshd.service", active: "inactive", sub: "dead", enabled: "enabled", since: null, restartable: false }] } });
	const a = inventoryFindings(invAt([down], T0), null, T0, true);
	const b = inventoryFindings(invAt([entry("build-arch-01", { status: "unreachable", collected_at: iso(T0 + 6 * HOUR), detail: "ssh: connection timed out" })], T0 + 6 * HOUR), frozen(a.state), T0 + 6 * HOUR, true);
	check("an unreachable collection keeps an earlier unit finding (no false 'resolved')", b.events.length === 0 && Object.hasOwn(b.state.problems, "unit:build-arch-01:sshd.service"), JSON.stringify([b.events, Object.keys(b.state.problems)]));
	const c = inventoryFindings(invAt([entry("build-arch-01", { status: "ok", stale: true })], T0 + 7 * HOUR), frozen(b.state), T0 + 7 * HOUR, true);
	check("a stale entry is not judged either (finding kept)", c.events.length === 0 && Object.hasOwn(c.state.problems, "unit:build-arch-01:sshd.service"));
}
{
	// Reboot pending > 3 days, read from windows.reboot_pending when patch.reboot_needed cannot tell.
	const w = (rp: boolean | null) => entry("win-app-01", { kind: "windows", patch: { ...entry("x").patch, manager: "windows-update", reboot_needed: null }, windows: { reboot_pending: rp, defender_sig_age_days: 1, last_hotfix: null, stopped_auto_services: [] } });
	const a = inventoryFindings(invAt([w(true)], T0), null, T0, true);
	const b = inventoryFindings(invAt([w(true)], T0 + 3 * DAY - HOUR), frozen(a.state), T0 + 3 * DAY - HOUR, true);
	const c = inventoryFindings(invAt([w(true)], T0 + 3 * DAY + HOUR), frozen(b.state), T0 + 3 * DAY + HOUR, true);
	check("Windows reboot pending: nothing before 3 days, one alert after", a.events.length === 0 && b.events.length === 0 && c.events.length === 1 && c.events[0].level === "alert" && /win-app-01 has needed a reboot for 3 days/.test(c.events[0].text), JSON.stringify(c.events));
	const d = inventoryFindings(invAt([w(false)], T0 + 4 * DAY), frozen(c.state), T0 + 4 * DAY, true);
	check("Windows reboot done: recovered", d.events.length === 1 && d.events[0].level === "recovered", JSON.stringify(d.events));
}
{
	// Running kernel not the installed one > 3 days.
	const k = (cur: boolean | null) => entry("web-01", { os: { pretty: "Rocky Linux 10", kernel_running: "6.12.0-1", kernel_installed: "6.12.0-2", kernel_current: cur } });
	const a = inventoryFindings(invAt([k(false)], T0), null, T0, true);
	const b = inventoryFindings(invAt([k(null)], T0 + 2 * DAY), frozen(a.state), T0 + 2 * DAY, true);
	const c = inventoryFindings(invAt([k(false)], T0 + 3 * DAY + HOUR), frozen(b.state), T0 + 3 * DAY + HOUR, true);
	check("kernel behind: clock kept through a null, one alert after 3 days naming both kernels",
		a.events.length === 0 && b.state.since["kernel:web-01"]?.at === iso(T0) && c.events.length === 1 && /runs kernel 6\.12\.0-1 but 6\.12\.0-2 is installed, for 3 days/.test(c.events[0].text), JSON.stringify(c.events));
}
{
	// Unreachable in two COLLECTIONS in a row, not two duty runs.
	const u = (at: number) => entry("gw-01", { status: "unreachable", collected_at: iso(at), detail: "ssh: no route" });
	const a = inventoryFindings(inventory([u(T0)]), null, T0, true);
	const b = inventoryFindings(inventory([u(T0)]), frozen(a.state), T0 + 30 * 60_000, true);
	check("unreachable once, the same collection read again by the next duty run: no finding", a.events.length === 0 && b.events.length === 0 && b.state.unreach["gw-01"].n === 1, JSON.stringify(b.state.unreach));
	const c = inventoryFindings(inventory([u(T0 + 6 * HOUR)]), frozen(b.state), T0 + 6 * HOUR, true);
	check("unreachable in a second collection: one alert", c.events.length === 1 && c.events[0].level === "alert" && /gw-01 was unreachable in 2 inventory collections in a row \(ssh: no route\)/.test(c.events[0].text), JSON.stringify(c.events));
	const d = inventoryFindings(inventory([entry("gw-01", { collected_at: iso(T0 + 12 * HOUR) })]), frozen(c.state), T0 + 12 * HOUR, true);
	check("reachable again: recovered, and the count back to 0", d.events.length === 1 && d.events[0].level === "recovered" && d.state.unreach["gw-01"].n === 0, JSON.stringify([d.events, d.state.unreach]));
	// Without collected_at the inventory's generated_at tells collections apart.
	const v = (gen: number) => inventory([entry("gw-01", { status: "unreachable", collected_at: null })], iso(gen));
	const e = inventoryFindings(v(T0), null, T0, true);
	const f = inventoryFindings(v(T0), frozen(e.state), T0 + HOUR, true);
	const g = inventoryFindings(v(T0 + 6 * HOUR), frozen(f.state), T0 + 6 * HOUR, true);
	check("unreachable with no collected_at: counted by generated_at", f.events.length === 0 && g.events.length === 1 && /unreachable in 2/.test(g.events[0].text), JSON.stringify([f.state.unreach, g.events]));
}
{
	// Collection age: over 13 h is a finding; no collection at all only after this duty has seen none for 13 h.
	const fresh = inventory([], null);
	const a = inventoryFindings(fresh, null, T0, true);
	const b = inventoryFindings(fresh, frozen(a.state), T0 + 12 * HOUR, true);
	const c = inventoryFindings(fresh, frozen(b.state), T0 + 14 * HOUR, true);
	check("no collection yet (fresh broker): no finding at once nor at 12 h, one after 13 h", a.events.length === 0 && b.events.length === 0 && c.events.length === 1 && /no inventory has been collected/.test(c.events[0].text), JSON.stringify(c.events));
	const d = inventoryFindings(inventory([], iso(T0 + 14 * HOUR)), frozen(c.state), T0 + 15 * HOUR, true);
	check("a collection arrives: resolved, and the 'never' clock is gone", d.events.length === 1 && d.events[0].level === "recovered" && !d.state.since.never, JSON.stringify(d.events));
	const e = inventoryFindings(inventory([], iso(T0 - INVENTORY_LIMITS.staleHours * HOUR - HOUR)), null, T0, true);
	check("the newest collection 14 h old: one finding saying how old", e.events.length === 1 && /is 14 h old/.test(e.events[0].text), JSON.stringify(e.events));
}
{
	// A VM that left the inventory loses its findings (resolved) and its clocks.
	const down = entry("sbx-alpha-01", { units: { failed: [], watched: [{ unit: "x.service", active: "failed", sub: "failed", enabled: null, since: null, restartable: false }] }, patch: { ...entry("x").patch, security: 1 } });
	const a = inventoryFindings(inventory([down]), null, T0, true);
	const b = inventoryFindings(inventory([]), frozen(a.state), T0 + HOUR, true);
	check("a VM gone from the inventory: its finding resolved, its clocks dropped", b.events.length === 1 && b.events[0].level === "recovered" && Object.keys(b.state.since).length === 0, JSON.stringify(b));
	// A watched unit "unknown" (no data) neither raises a finding nor clears an earlier one; "inactive"/"not-found" does raise.
	const w = (active: string, sub: string) => inventory([entry("db-01", { units: { failed: [], watched: [{ unit: "pg.service", active, sub, enabled: null, since: null, restartable: false }] } })]);
	const u1 = inventoryFindings(w("unknown", ""), null, T0, true);
	const u2 = inventoryFindings(w("inactive", "not-found"), frozen(u1.state), T0 + HOUR, true);
	const u3 = inventoryFindings(w("unknown", ""), frozen(u2.state), T0 + 2 * HOUR, true);
	check("watched unit 'unknown': no finding; 'inactive/not-found': one; 'unknown' again keeps it (no false resolved)",
		u1.events.length === 0 && u1.ok && u2.events.length === 1 && /pg\.service is inactive\/not-found/.test(u2.events[0].text) && u3.events.length === 0 && !u3.ok, JSON.stringify([u1.events, u2.events, u3.events]));
	// Review 2: VMs and units named "__proto__" / "constructor" are ordinary keys (no prototype reads or writes), through a
	// structuredClone (frozen) and a JSON round trip of the state.
	const evil = (status: string, at: number) => ["__proto__", "constructor", "hasOwnProperty"].map((vm) => entry(vm, { status, collected_at: iso(at), detail: "x",
		units: { failed: [], watched: [{ unit: "__proto__", active: "failed", sub: "failed", enabled: null, since: null, restartable: false }] } }));
	const p1 = inventoryFindings(inventory(evil("unreachable", T0)), null, T0, true);
	const p2 = inventoryFindings(inventory(evil("unreachable", T0 + 6 * HOUR)), JSON.parse(JSON.stringify(p1.state)), T0 + 6 * HOUR, true);
	const p3 = inventoryFindings(invAt(evil("ok", T0 + 12 * HOUR), T0 + 12 * HOUR), frozen(p2.state), T0 + 12 * HOUR, true);
	const p4 = inventoryFindings(invAt(evil("ok", T0 + 12 * HOUR), T0 + 13 * HOUR), JSON.parse(JSON.stringify(p3.state)), T0 + 13 * HOUR, true);
	check("review 2: VMs called __proto__/constructor are counted like any other (unreachable twice -> 3 alerts, all own keys)",
		p1.events.length === 0 && p2.events.filter((e) => /unreachable in 2/.test(e.text)).length === 3
		&& Object.hasOwn(p2.state.unreach, "__proto__") && p2.state.unreach["__proto__"].n === 2 && Object.getPrototypeOf(p2.state.unreach) === null, JSON.stringify([p1.events, p2.events]));
	check("review 2: then reachable with a unit '__proto__' failed: unreachable resolved, unit findings raised, nothing on the next run; Object.prototype untouched",
		p3.events.filter((e) => e.level === "recovered").length === 3 && p3.events.filter((e) => /watched unit __proto__ is failed/.test(e.text)).length === 3
		&& p4.events.length === 0 && Object.hasOwn(p3.state.problems, "unit:__proto__:__proto__") && !("n" in Object.prototype) && !("mark" in Object.prototype) && ({} as any).vm === undefined,
		JSON.stringify([p3.events, p4.events]));
	// Malformed broker data does not throw.
	let threw = "";
	try { inventoryFindings({ vms: [null, { vm: 7 }, { vm: "web-01", units: { watched: "x" } }] }, null, T0, true); inventoryFindings(null, null, T0, false); } catch (e: any) { threw = String(e?.message ?? e); }
	check("malformed inventory data does not throw", threw === "", threw);
}

// =====================================================================================================================
// 2. The duty itself: reads /v1/inventory only, every 30 min, quiet (no notification), mode from deps.inventoryAlerts
// =====================================================================================================================
{
	const duty = DUTIES.inventory;
	check("duty 'inventory' exists, runs every 30 min, is quiet, and sits before 'self'",
		!!duty && duty.every === 30 * 60_000 && duty.quiet === true && Object.keys(DUTIES).indexOf("inventory") === Object.keys(DUTIES).indexOf("self") - 1, JSON.stringify(Object.keys(DUTIES)));
	const deps: any = { broker: { url: "http://broker.invalid", token: "t" }, ollamaUrl: "http://llm.invalid/v1", modelId: "m", dbFile: "/nonexistent", statSize: () => undefined, logAlerts: false, log: () => {}, startedAt: Date.now() - 3600_000 };
	const down = entry("web-01", { units: { failed: [], watched: [{ unit: "nginx.service", active: "failed", sub: "failed", enabled: "enabled", since: null, restartable: true }] } });
	replies = { inventory: { status: 200, body: inventory([down], new Date().toISOString()) } };
	calls.length = 0;
	const obs = await duty.check(null, deps);
	check("duty: reads GET /v1/inventory and nothing else (never a refresh)", calls.length === 1 && calls[0].path === "inventory" && calls[0].method === "GET", JSON.stringify(calls));
	check("duty: observe mode by default (deps without inventoryAlerts)", obs.events.length === 1 && obs.events[0].level === "info");
	const act = await duty.check(null, { ...deps, inventoryAlerts: true });
	check("duty: AGENT_INVENTORY_ALERTS=1 (deps.inventoryAlerts) makes it an alert", act.events.length === 1 && act.events[0].level === "alert");

	// The run phase with a fake runtime: the event reaches the Watch feed, and no notification is sent (quiet).
	const D = createDuties({ ...deps, inventoryAlerts: true }, () => {});
	const taskDef: any = (D.extension as any).tasks?.[0]?.definition;
	const feed: any = { items: [], status: {} };
	let committed: any = null;
	const runtime = { snapshot: async () => deepFreeze(structuredClone(feed)), commit: async (fn: any) => { committed = await fn({ doc: async () => feed }); } };
	calls.length = 0;
	await taskDef.phases.run({ input: { duty: "inventory" }, state: { checkpoint: deepFreeze({ phase: "run", state: null }) } }, runtime, {});
	// Final-review fix I1 (spec 0.4): the inventory duty is quiet, but a NEW alert-level finding is now notified once at level
	// "alert" (the broker pushes it); its repeats, info and recoveries stay off the Mac and the phone (duties-test I1 checks).
	const nf = calls.filter((c) => c.path === "notify");
	check("run phase: the finding is in the Watch feed, the state is checkpointed, and exactly ONE notification (level alert) was sent",
		feed.items.length === 1 && feed.items[0].duty === "inventory" && feed.items[0].level === "alert" && nf.length === 1 && nf[0].body?.level === "alert" && nf[0].body?.duty === "inventory"
		&& committed?.checkpoint?.state?.problems?.["unit:web-01:nginx.service"] && feed.status.inventory?.ok === false /* alerts on */,
		JSON.stringify({ items: feed.items, calls, cp: committed?.checkpoint }));
	// The broker without the route yet (older broker): one "could not check" alert, as for every duty.
	replies = {};
	const fail = await (async () => { try { await duty.check(null, deps); return "no throw"; } catch (e: any) { return String(e?.message ?? e); } })();
	check("duty: a broker without /v1/inventory makes the check throw (the run loop turns it into 'could not check')", /broker:/.test(fail), fail);
	// The run loop's "could not check" (a deploy gap: broker without the route) and its end: info in observe mode, so no
	// triage starts; alert and recovered with alerts on. Other duties are unchanged (still alert).
	const runOnce = async (alertsOn: boolean, duty: string, cpState: any, erroring: boolean) => {
		const Dx = createDuties({ ...deps, inventoryAlerts: alertsOn }, () => {});
		const def: any = (Dx.extension as any).tasks?.[0]?.definition;
		const fx: any = { items: [], status: {} };
		await def.phases.run({ input: { duty }, state: { checkpoint: deepFreeze({ phase: "run", state: cpState, erroring }) } }, { snapshot: async () => fx, commit: async (fn: any) => fn({ doc: async () => fx }) }, {});
		return fx.items;
	};
	replies = {};
	const eObs = await runOnce(false, "inventory", null, false), eAct = await runOnce(true, "inventory", null, false), eOther = await runOnce(false, "backups", null, false);
	check("could not check: INFO in observe mode, ALERT with alerts on; another duty still alerts",
		eObs.length === 1 && eObs[0].level === "info" && /inventory: could not check/.test(eObs[0].text) && eAct[0]?.level === "alert" && eOther[0]?.level === "alert", JSON.stringify([eObs, eAct, eOther]));
	replies = { inventory: { status: 200, body: inventory([], new Date().toISOString()) } };
	const bObs = await runOnce(false, "inventory", null, true), bAct = await runOnce(true, "inventory", null, true);
	check("checking works again: info in observe mode, recovered with alerts on",
		bObs.length === 1 && bObs[0].level === "info" && /checking works again/.test(bObs[0].text) && bAct[0]?.level === "recovered", JSON.stringify([bObs, bAct]));
}

// =====================================================================================================================
// 3. Console views: routing and validation (viewPath, validVmName, namesVm, mergeActivity)
// =====================================================================================================================
{
	const q = (s: string) => new URLSearchParams(s);
	const paths = {
		inventory: viewPath("inventory", q("")), guard: viewPath("guard", q("")), autopilot: viewPath("autopilot", q("")), sandboxes: viewPath("sandboxes", q("")),
		vmInv: viewPath("vm-inventory", q("name=web-01")), vmStats: viewPath("vm-stats", q("name=web-01")), vmAct: viewPath("vm-activity", q("name=web-01")),
		spaced: viewPath("vm-inventory", q("name=%5Brestore%20test%5D%20lab-rhel")), vm: viewPath("vm", q("name=db-01")),
	};
	check("viewPath: the new plain views map to the broker verbs of the same name",
		(paths.inventory as any).path === "inventory" && (paths.guard as any).path === "guard" && (paths.autopilot as any).path === "autopilot" && (paths.sandboxes as any).path === "sandboxes", JSON.stringify(paths));
	check("viewPath: per-VM views map to vms/<name>/inventory|stats|activity, and vm still to vms/<name>",
		(paths.vmInv as any).path === "vms/web-01/inventory" && (paths.vmStats as any).path === "vms/web-01/stats" && (paths.vmAct as any).path === "vms/web-01/activity" && (paths.vm as any).path === "vms/db-01", JSON.stringify(paths));
	check("viewPath: a name with spaces and brackets is encoded", (paths.spaced as any).path === "vms/%5Brestore%20test%5D%20lab-rhel/inventory", JSON.stringify(paths.spaced));
	const bad = ["", "name=", "name=a%2Fb", `name=${"x".repeat(201)}`].map((s) => viewPath("vm-activity", q(s)));
	check("viewPath: a missing, empty, slashed or over-long name is refused for every per-VM view",
		bad.every((b) => (b as any).error === "bad VM name") && ["vm", "vm-inventory", "vm-stats"].every((v) => (viewPath(v, q("name=a/b")) as any).error === "bad VM name"), JSON.stringify(bad));
	check("viewPath: an unknown view is refused; log entries still clamped",
		(viewPath("plans", q("")) as any).error === "no such view" && (viewPath("log", q("entries=999")) as any).path === "log?entries=50", JSON.stringify(viewPath("log", q("entries=999"))));
	const dots = [".", "..", "%2E%2E"].flatMap((n) => ["vm", "vm-inventory", "vm-stats", "vm-activity"].map((v) => viewPath(v, q(`name=${n}`))));
	check("review 5: '.' and '..' are refused for every per-VM view (they would climb the broker path)", dots.every((b) => (b as any).error === "bad VM name") && !validVmName(".") && !validVmName("..") && validVmName("...") && validVmName(".x"), JSON.stringify(dots));
	check("validVmName: types and limits", validVmName("web-01") && !validVmName(7) && !validVmName("") && !validVmName("a/b") && validVmName("x".repeat(200)) && !validVmName("x".repeat(201)));

	check("namesVm: whole word only ('web-01' not inside 'my-web-01', 'web-01b' or 'web-01_x'; fine before punctuation)",
		namesVm("autopilot rb_restart web-01: ok", "web-01") && namesVm("(web-01)", "web-01") && namesVm("ends with web-01.", "web-01")
		&& !namesVm("my-web-01 is down", "web-01") && !namesVm("web-01b is down", "web-01") && !namesVm("web-01_x", "web-01") && !namesVm("anything", ""), "");
	check("review 4: namesVm uses the broker's rule: 'lab.xo', 'xo.sh', 'xo/x' and 'XO' do not name xo; 'xo.', 'xo:', '(xo)', 'xo/' do",
		!namesVm("backup of lab.xo done", "xo") && !namesVm("ran xo.sh", "xo") && !namesVm("path xo/x", "xo") && !namesVm("XO is up", "xo")
		&& namesVm("restarted xo.", "xo") && namesVm("xo: ok", "xo") && namesVm("(xo)", "xo") && namesVm("dir xo/ empty", "xo") && namesVm("a xo.-b", "xo"), "");
	check("namesVm: names with regexp characters are matched literally", namesVm("guard probe [restore test] lab-rhel: paused", "[restore test] lab-rhel") && !namesVm("web-0x1", "web-0.1") && namesVm("web-0.1 ok", "web-0.1"));

	const items = [
		...Array.from({ length: 20 }, (_, i) => ({ at: iso(T0 + i * 60_000), duty: "autopilot", level: "info", text: `autopilot rb_restart web-01: ok #${i}` })),
		{ at: iso(T0 + 30 * 60_000), duty: "guard", level: "alert", text: "guard probe my-web-01: paused" },
		{ at: iso(T0 + 31 * 60_000), duty: "inventory", level: "info", text: "inventory: db-01: watched unit x is failed" },
		{ at: iso(T0 + 32 * 60_000), duty: "triage", level: "info", text: "SUMMARY: web-01 restarted fine", extra: "dropped" },
	];
	const merged = mergeActivity({ vm: "web-01", plans: [{ id: "p-1" }], log: [{ day: "2026-12-01", text: "web-01 patched" }] }, items, "web-01");
	check("mergeActivity: keeps the broker's plans and log, adds at most 15 Watch items naming the VM, newest first",
		merged.plans.length === 1 && merged.log.length === 1 && merged.vm === "web-01" && merged.watch.length === 15
		&& merged.watch[0].duty === "triage" && merged.watch[1].text.endsWith("#19") && merged.watch[14].text.endsWith("#6")
		&& merged.watch.every((w: any) => !/my-web-01|db-01/.test(w.text)) && !("extra" in merged.watch[0]), JSON.stringify(merged.watch.slice(0, 3)));
	check("mergeActivity: no feed (undefined) gives an empty watch list", JSON.stringify(mergeActivity({ vm: "x", plans: [], log: [] }, undefined, "x").watch) === "[]");
}

// =====================================================================================================================
// 4. Console routes through createUi: /api/view/<new verbs>, caching, error pass-through, POST /api/inventory/refresh
// =====================================================================================================================
function fakeReq(method: string, headers: Record<string, string> = {}) {
	const r: any = new EventEmitter();
	Object.assign(r, { method, headers, destroyed: false, destroy() { r.destroyed = true; } });
	return r;
}
function fakeRes() {
	const r: any = { status: 0, headers: {}, body: "", headersSent: false, ended: false,
		writeHead(s: number, h: any = {}) { r.status = s; r.headers = h; r.headersSent = true; return r; },
		write(c: any) { r.body += String(c); return true; },
		end(c?: any) { if (c !== undefined) r.body += String(c); r.ended = true; return r; } };
	return r;
}
{
	// The fake Harness answers snapshot() per document: the Watch feed for Feed, the sessions doc otherwise.
	const feed = { items: [{ at: iso(T0), duty: "autopilot", level: "info", text: "autopilot rb_restart web-01: ok" }, { at: iso(T0 + 1), duty: "guard", level: "alert", text: "guard probe db-01" }], status: {} };
	const sessions: any = { byHash: {} };
	const harness = { snapshot: async (doc: any) => (doc === Feed ? feed : sessions), commit: async (fn: any) => fn({ doc: async () => sessions }), signal: async () => ({ kind: "delivered" }) };
	const ui = createUi({ harness, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {},
		conversationByName: async () => undefined, simplify: (e: any) => e, textOf: () => "" } as any);
	const get = async (pathAndQuery: string) => {
		const res = fakeRes();
		const handled = await ui.handleAuthed(fakeReq("GET"), res, new URL(`http://agent${pathAndQuery}`));
		return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : undefined };
	};
	const post = async (path: string, body?: string) => {
		const req = fakeReq("POST", { "x-requested-with": "vmh000-ui" }), res = fakeRes();
		const done = ui.handleAuthed(req, res, new URL(`http://agent${path}`));
		if (body !== undefined) req.emit("data", body);
		req.emit("end");
		const handled = await done;
		return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : undefined };
	};

	replies = {
		inventory: { status: 200, body: inventory([entry("web-01")]) },
		"vms/web-01/inventory": { status: 200, body: entry("web-01") },
		"vms/web-01/stats": { status: 200, body: { cpu_pct: 3 } },
		"vms/web-01/activity": { status: 200, body: { vm: "web-01", plans: [], log: [] } },
		guard: { status: 200, body: { running: true } }, autopilot: { status: 200, body: { running: true } }, sandboxes: { status: 200, body: { sandboxes: [] } },
	};
	calls.length = 0;
	const views = await Promise.all(["inventory", "guard", "autopilot", "sandboxes"].map((v) => get(`/api/view/${v}`)));
	check("route: /api/view/inventory|guard|autopilot|sandboxes answer 200 from the broker verb of the same name",
		views.every((v) => v.handled && v.status === 200) && ["inventory", "guard", "autopilot", "sandboxes"].every((p) => calls.some((c) => c.path === p)), JSON.stringify(calls));
	const inv1 = await get("/api/view/vm-inventory?name=web-01");
	const stats = await get("/api/view/vm-stats?name=web-01");
	check("route: vm-inventory and vm-stats reach vms/<name>/inventory and /stats", inv1.status === 200 && inv1.json.vm === "web-01" && stats.status === 200 && stats.json.cpu_pct === 3);
	const act = await get("/api/view/vm-activity?name=web-01");
	check("route: vm-activity merges the agent's Watch items that name the VM", act.status === 200 && act.json.watch.length === 1 && /web-01/.test(act.json.watch[0].text) && Array.isArray(act.json.plans), JSON.stringify(act.json));
	// Cache: inside the TTL the broker is not asked again, but the Watch part is read fresh.
	const before = calls.filter((c) => c.path === "vms/web-01/activity").length;
	feed.items.push({ at: iso(T0 + 2), duty: "inventory", level: "info", text: "inventory: web-01: watched unit nginx.service is failed" });
	const act2 = await get("/api/view/vm-activity?name=web-01");
	check("route: vm-activity is cached (15 s) on the broker side only; a new Watch item shows at once",
		calls.filter((c) => c.path === "vms/web-01/activity").length === before && act2.json.watch.length === 2 && /inventory/.test(act2.json.watch[0].text), JSON.stringify(act2.json.watch));
	const badName = await get("/api/view/vm-stats?name=a%2Fb");
	const noName = await get("/api/view/vm-inventory");
	check("route: a bad or missing name is a 400 and never reaches the broker", badName.status === 400 && noName.status === 400 && !calls.some((c) => c.path.includes("a/b") || c.path.includes("a%2Fb")), JSON.stringify([badName, noName]));
	const unknown = await get("/api/view/vm-inventory?name=nope-01");
	check("route: the broker's 404 for an unknown VM passes through (not 502), with its text", unknown.status === 404 && /broker: no VM called/.test(unknown.json.error), JSON.stringify(unknown));
	const noView = await get("/api/view/inventory-all");
	check("route: an unknown view is a 404", noView.status === 404);

	// Atlas Task 17 (Codex 003-03): the vms view marks the Xen Orchestra guest and the sandbox gateway by ADDRESS, as the broker
	// identifies XO, against the agent's own SITE_XO / SITE_AGW (read back from the environment: they are set with ??= above).
	// Only the role WORD reaches the console; a role the broker or a guest sent is replaced; a sandbox never takes a role.
	{
		const xoIp = process.env.SITE_XO!, agwIp = process.env.SITE_AGW!;
		const net = (n: string, d: number) => ({ device: d, network: n, network_uuid: `u-${n}` });
		replies.vms = { status: 200, body: [
			{ name: "orch-01", uuid: "u-1", ip: xoIp, tags: [], networks: [net("lan", 0)] },
			{ name: "gw-01", uuid: "u-2", ip: agwIp, tags: [], networks: [net("lan", 0), net("agents-alpha", 1)] },
			{ name: "dual-01", uuid: "u-3", ip: "192.0.2.77", tags: [], networks: [net("lan", 0), net("agents-alpha", 1)], role: "gateway" },
			{ name: "deb-01", uuid: "u-4", ip: "192.0.2.78", tags: [], networks: [net("lan", 0)] },
			{ name: "halted-01", uuid: "u-5", ip: null, tags: [], networks: [net("lan", 0)] },
			{ name: "sbx-01", uuid: "u-6", ip: xoIp, tags: ["sandbox"], networks: [net("agents-alpha", 0)] },
		] };
		calls.length = 0;
		const v1 = await get("/api/view/vms"), v2 = await get("/api/view/vms");
		const roles = (v: any) => JSON.stringify(Array.isArray(v.json) ? v.json.map((x: any) => [x.name, x.role]) : v.json);
		const want = JSON.stringify([["orch-01", "xo"], ["gw-01", "gateway"], ["dual-01", null], ["deb-01", null], ["halted-01", null], ["sbx-01", null]]);
		check("Task 17: /api/view/vms marks role xo and gateway by the SITE addresses; a spoofed role, a halted guest and a sandbox get null",
			v1.status === 200 && roles(v1) === want, roles(v1));
		check("Task 17: the cached answer is marked the same and the broker's own body is not changed in place (one broker call)",
			roles(v2) === want && calls.filter((c) => c.path === "vms").length === 1 && (replies.vms.body as any[])[2].role === "gateway" && !("role" in (replies.vms.body as any[])[0]), JSON.stringify(calls));
		check("Task 17: no field beyond the role word is added (the SITE values are only compared, never sent)",
			JSON.stringify(Object.keys(v1.json[0]).sort()) === JSON.stringify(["ip", "name", "networks", "role", "tags", "uuid"]), JSON.stringify(Object.keys(v1.json[0])));
		// The pure helper with explicit site values (the pre-commit hook's self-test range), and a body that is not a list.
		const cv = ((await import("../src/ui.ts")) as any).consoleVms;
		const site = { xo: "172.16.5.8", agw: "172.16.5.9" };
		const pure = typeof cv === "function" ? cv([{ name: "a", ip: "172.16.5.8", tags: [] }, { name: "b", ip: "172.16.5.9", tags: [] }, { name: "c", ip: "172.16.5.10", tags: [], role: "xo" }], site) : null;
		check("Task 17: consoleVms(body, site) marks by the given addresses and passes a non-list body through untouched",
			JSON.stringify(pure?.map((x: any) => x.role)) === '["xo","gateway",null]' && typeof cv === "function" && JSON.stringify(cv({ error: "x" }, site)) === '{"error":"x"}', JSON.stringify(pure));
	}

	// POST /api/inventory/refresh
	replies["inventory/refresh"] = { status: 200, body: { started: true, vms: ["web-01"] } };
	calls.length = 0;
	const r1 = await post("/api/inventory/refresh", JSON.stringify({ vm: "web-01" }));
	check("refresh: one VM is passed to the broker as {vm} and its answer returned",
		r1.handled && r1.status === 200 && r1.json.started === true && calls.length === 1 && calls[0].method === "POST" && calls[0].path === "inventory/refresh" && calls[0].body?.vm === "web-01", JSON.stringify([r1, calls]));
	calls.length = 0;
	await get("/api/view/inventory");
	await get("/api/view/vm-inventory?name=web-01");
	check("refresh: the cached inventory views are dropped (the next view asks the broker again)",
		calls.filter((c) => c.path === "inventory" || c.path === "vms/web-01/inventory").length === 2, JSON.stringify(calls));
	calls.length = 0;
	const r2 = await post("/api/inventory/refresh");
	check("refresh: no body means all VMs (an empty object to the broker)", r2.status === 200 && JSON.stringify(calls[0]?.body) === "{}", JSON.stringify(calls));
	replies["inventory/refresh"] = { status: 409, body: { error: "a collection is already running" } };
	const r3 = await post("/api/inventory/refresh", "{}");
	replies["inventory/refresh"] = { status: 429, body: { error: "the same scope ran less than 2 minutes ago" } };
	const r4 = await post("/api/inventory/refresh", JSON.stringify({ vm: "web-01" }));
	check("refresh: the broker's 409 and 429 pass through with its error text",
		r3.status === 409 && /already running/.test(r3.json.error) && r4.status === 429 && /less than 2 minutes/.test(r4.json.error), JSON.stringify([r3, r4]));
	calls.length = 0;
	const r5 = await post("/api/inventory/refresh", JSON.stringify({ vm: "../x/y" }));
	const r6 = await post("/api/inventory/refresh", JSON.stringify({ vm: 42 }));
	check("refresh: a bad VM name is a 400 and never reaches the broker", r5.status === 400 && r6.status === 400 && calls.length === 0, JSON.stringify([r5, r6, calls]));
	replies["inventory/refresh"] = { status: 500, body: { error: "boom" } };
	const r7 = await post("/api/inventory/refresh", "{}");
	check("refresh: any other broker error is a 502", r7.status === 502);
	const g = await get("/api/inventory/refresh");
	check("refresh: GET is not a route", g.handled === false);
}

{
	// The console's ES modules at web/'s root are served (any lower-case root .js); nothing outside the whitelist is.
	const sessions: any = { byHash: {} };
	const ui = createUi({ harness: { snapshot: async () => sessions, commit: async () => {} }, context: {}, broker: { url: "http://broker.invalid", token: "t".repeat(40) }, log: () => {},
		conversationByName: async () => undefined, simplify: (e: any) => e, textOf: () => "" } as any);
	const st = async (p: string) => { const res = fakeRes(); const handled = await ui.handle(fakeReq("GET"), res, new URL(`http://agent${p}`), false); return { handled, status: res.status }; };
	const ok = await Promise.all(["/app.js", "/passkeys.js", "/shell.js", "/dock.js", "/poll.js", "/runtime.js", "/reviews.js", "/palette.js", "/chat.js", "/chat-logic.js", "/activity.js", "/drafts.js", "/composer.js"].map(st)); // (shell.js: Atlas Task 3; dock.js: Task 2; poll.js, runtime.js: Task 4; reviews.js: Task 5; palette.js: Task 6; chat.js, chat-logic.js: Task 9; activity.js: Task 10; drafts.js, composer.js: Task 11)
	const routedOnly = await st("/fleet-view.js"); // not in web/ here: matched, then 404 from sendFile
	const refused = await Promise.all(["/App.js", "/x.min.js", "/../src/ui.js", "/sub/x.js", "/-x.js", "/.js", "/app.ts"].map(st));
	check("static: app.js, passkeys.js, shell.js, dock.js, poll.js, runtime.js, reviews.js, palette.js, chat.js, chat-logic.js, activity.js, drafts.js and composer.js served (200)", ok.every((r) => r.handled && r.status === 200), JSON.stringify(ok));
	check("static: another lower-case root module name is routed (404 only because the file does not exist here)", routedOnly.handled && routedOnly.status === 404, JSON.stringify(routedOnly));
	check("static: upper case, dotted, nested, leading '-', empty and .ts names are not static routes", refused.every((r) => !r.handled), JSON.stringify(refused));
	// The 3D tab: its stylesheet and exactly the two vendored three.js files; nothing else under vendor/, no other css.
	const s3 = await Promise.all(["/scene3d.css", "/vendor/r185/three.module.min.js", "/vendor/r185/three.core.min.js", "/scene3d.js", "/scene3d-gfx.js", "/scene3d-layout.js"].map(st));
	const s3no = await Promise.all(["/vendor/three.core.min.js", "/vendor/three.module.min.js", "/vendor/r185/three.module.js", "/vendor/r185/three.webgpu.min.js", "/vendor/x.js", "/vendor/r185/x.js", "/vendor/rx/three.core.min.js", "/vendor/r185/three.core.min.js.map", "/vendor/r185/../r185/x.js", "/other.css", "/vendor/", "/Vendor/three.core.min.js"].map(st));
	check("static: the 3D tab's css, modules and both vendored three.js files are served (200)", s3.every((r) => r.handled && r.status === 200), JSON.stringify(s3));
	check("static: nothing else under vendor/ (unversioned names included) and no other css is a static route", s3no.every((r) => !r.handled), JSON.stringify(s3no));
	// Atlas phase 1 Task 1: the Atlas theme's stylesheet is served (200), and since Task 3 the shell's too (the header, the
	// grid, the dock and the chat's rich-text rules); the CSS alternation stays a closed list, so /other.css above is still not a route.
	const atlasCss = await st("/atlas.css"), shellCss = await st("/shell.css");
	check("static: /atlas.css and /shell.css are served (200); /other.css still is not", atlasCss.handled && atlasCss.status === 200 && shellCss.handled && shellCss.status === 200 && s3no.every((r) => !r.handled), JSON.stringify([atlasCss, shellCss]));
	{ const res = fakeRes(); await ui.handle(fakeReq("GET"), res, new URL("http://agent/vendor/r185/three.core.min.js"), false);
		const cc = res.headers?.["cache-control"];
		check("static: the vendored three.js may be cached for a day", /max-age=86400/.test(String(cc)), String(cc)); }
}

// =====================================================================================================================
// 5. vm_inventory tool, triage tool list, phase, model.conf switch
// =====================================================================================================================
{
	const ext: any = createSkills({ url: "http://broker.invalid", token: "t".repeat(40) });
	const tool = (ext.tools ?? []).map((t: any) => t.definition ?? t).find((t: any) => t?.name === "vm_inventory");
	check("vm_inventory: defined, replay safe, its name parameter optional", !!tool && tool.replay === "safe" && !(tool.parameters?.required ?? []).includes("name"), JSON.stringify(Object.keys(ext)));
	const big = entry("web-01", { patch: { ...entry("x").patch, pending: 2, security: 1, pending_list: [{ name: "openssl", version: "3.5.1", security: true }, { name: "vim", version: "9.1", security: false }] },
		last_ok: entry("web-01"), units: { failed: ["bad.service"], watched: [{ unit: "nginx.service", active: "failed", sub: "failed", enabled: "enabled", since: null, restartable: true }, { unit: "sshd.service", active: "active", sub: "running", enabled: "enabled", since: null, restartable: false }] } });
	replies = { inventory: { status: 200, body: inventory([big]) }, "vms/web-01/inventory": { status: 200, body: { ...big, note: "XO_TOKEN=‹redacted:XO_TOKEN:abcdef1234567890›" } } };
	calls.length = 0;
	const all = JSON.parse((await tool.execute({}, {})).output[0].text);
	check("vm_inventory without a name: summary plus a condensed entry per VM (no package, process, port lists or last_ok copy)",
		calls[0]?.path === "inventory" && all.summary?.vms === 1 && all.vms.length === 1 && all.vms[0].patch.security === 1 && !("pending_list" in all.vms[0].patch)
		&& !("processes" in all.vms[0]) && !("ports" in all.vms[0]) && !("last_ok" in all.vms[0]) && typeof all.vms[0].last_ok_collected_at === "string"
		&& all.vms[0].units.watched_not_active.length === 1 && all.vms[0].units.failed[0] === "bad.service" && /with a name/.test(all.note), JSON.stringify(all).slice(0, 400));
	calls.length = 0;
	const oneText = (await tool.execute({ name: "web-01" }, {})).output[0].text;
	const one = JSON.parse(oneText);
	check("vm_inventory with a name: the full entry from vms/<name>/inventory", calls[0]?.path === "vms/web-01/inventory" && one.patch.pending_list.length === 2 && one.processes && one.ports, JSON.stringify(calls));
	check("vm_inventory: secret shapes are scrubbed in the result", !oneText.includes("abcdef1234567890"), oneText.slice(-200));
	check("compactInventory: survives an empty or malformed body", JSON.stringify(compactInventory(null).vms) === "[]" && compactInventory({ vms: [null] }).vms.length === 1);

	const here = fileURLToPath(new URL(".", import.meta.url));
	const mainTs = readFileSync(join(here, "../src/main.ts"), "utf8");
	// Since Wave 1.4 the triage prompt's text lives in src/triage-prompt.ts (shared with the eval harness).
	const triageTs = readFileSync(join(here, "../src/prompts/triage.ts"), "utf8");
	check("prompts/triage.ts: vm_inventory is in the triage prompt's tool list", /Investigate with the read-only tools \([^)]*\bvm_inventory\b/.test(triageTs));
	check("main.ts: AGENT_PHASE is 13 (W0.6: phase 13 reported, as the broker's BROKER_PHASE)", /const AGENT_PHASE = 13;/.test(mainTs));
	check("main.ts: the duties get inventoryAlerts from INVENTORY_ALERTS", /inventoryAlerts: env\("INVENTORY_ALERTS", "0"\) === "1"/.test(mainTs));
	// F23 (2026-12-02): the LLM proxy's token reaches the model client and the duties, and Compose/up.sh mount it.
	const composeY = readFileSync(join(here, "../compose.yaml"), "utf8"), upSh = readFileSync(join(here, "../up.sh"), "utf8");
	check("F23: main.ts reads the llm_token secret and uses it as the model client's key and for the duties",
		/readSecret\("llm_token"\)/.test(mainTs) && /apiKey: LLM_TOKEN \?\?/.test(mainTs) && /ollamaToken: LLM_TOKEN/.test(mainTs));
	check("F23: compose.yaml mounts llm_token from AGENT_LLM_TOKEN, and up.sh loads and unsets it",
		/- llm_token/.test(composeY) && /llm_token:\s*\n\s*environment: AGENT_LLM_TOKEN/.test(composeY) && /secret_load [^\n]*AGENT_LLM_TOKEN/.test(upSh) && /unset [^\n]*AGENT_LLM_TOKEN/.test(upSh));
	// F23 (rv-agent's answers, 2026-12-02): set-model.sh pins the model it switches to, BEFORE model.conf changes, and the
	// pf loader re-asserts every 30 s. (The guard's behaviour is tested by llm/ollama-guarded-test.sh and the digest by
	// llm/model-digest.py --selftest.)
	const setModel = readFileSync(join(here, "../set-model.sh"), "utf8"), installer = readFileSync(join(here, "../../llm/install-llm-isolation.sh"), "utf8");
	check("F23: set-model.sh pins the model's digest (model-digest.py record) before it replaces model.conf",
		/model-digest\.py record/.test(setModel) && setModel.indexOf("model-digest.py record") < setModel.indexOf("\\mv -f -- $tmp $conf"));
	// Staged deploy (team lead, 2026-12-03): the store to pin is the RUNNING job's OLLAMA_MODELS, falling back to Ollama's
	// default, never an empty path; OLLAMA_AGENT_MODELS still overrides.
	check("F23: set-model.sh pins against OLLAMA_AGENT_MODELS, else the running job's OLLAMA_MODELS, else ~/.ollama/models, and refuses a store without manifests",
		/pin_models=\$\{OLLAMA_AGENT_MODELS-\}/.test(setModel) && /launchctl print gui\/\$\(id -u\)\/local\.vmh000\.agent-llm/.test(setModel)
		&& /\|\| pin_models=\$HOME\/\.ollama\/models/.test(setModel) && /\[\[ -n \$pin_models && -d \$pin_models\/manifests \]\]/.test(setModel)
		&& !/HOME\/\.ollama-agent\/models\}/.test(setModel));
	check("F23: the pf loader daemon runs every 30 s and pf-load.sh re-enables pf and reloads a missing or changed anchor",
		/<key>StartInterval<\/key><integer>30<\/integer>/.test(installer) && /pf was not enabled: enabling it/.test(installer) && /cmp -s \$S\.now \$S/.test(installer));

	// model.sh accepts AGENT_INVENTORY_ALERTS (0 or 1, default 0) and refuses anything else, as it does AGENT_LOGSWEEP_ALERTS.
	const dir = mkdtempSync(join(tmpdir(), "inventory-test-"));
	const modelSh = join(here, "../model.sh");
	const load = (conf: string) => {
		const f = join(dir, "model.conf");
		writeFileSync(f, conf);
		const env = { ...process.env, MODEL_CONF: f };
		for (const k of ["AGENT_MODEL", "AGENT_MODEL_CONTEXT", "AGENT_MODEL_MAX_TOKENS", "AGENT_LOGSWEEP_ALERTS", "AGENT_INVENTORY_ALERTS"]) delete (env as any)[k];
		const r = spawnSync("zsh", ["-f", "-c", `source ${JSON.stringify(modelSh)} && print -r -- "inv=$AGENT_INVENTORY_ALERTS log=$AGENT_LOGSWEEP_ALERTS"`], { env, encoding: "utf8" });
		return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
	};
	try {
		const absent = load("AGENT_MODEL=m:1\n");
		const on = load("AGENT_MODEL=m:1\nAGENT_INVENTORY_ALERTS=1\n");
		const bad = load("AGENT_MODEL=m:1\nAGENT_INVENTORY_ALERTS=2\n");
		const other = load("AGENT_MODEL=m:1\nAGENT_INVENTORYX=1\nAGENT_OTHER=1\n");
		const example = load(readFileSync(join(here, "../model.conf.example"), "utf8"));
		check("model.sh: AGENT_INVENTORY_ALERTS absent -> 0", absent.code === 0 && absent.out === "inv=0 log=0", JSON.stringify(absent));
		check("model.sh: AGENT_INVENTORY_ALERTS=1 is read", on.code === 0 && on.out === "inv=1 log=0", JSON.stringify(on));
		check("model.sh: AGENT_INVENTORY_ALERTS=2 is refused loudly", bad.code !== 0 && /AGENT_INVENTORY_ALERTS .* must be 0 or 1/.test(bad.err), JSON.stringify(bad));
		check("model.sh: an unknown key is still refused", other.code !== 0 && /malformed line/.test(other.err), JSON.stringify(other));
		check("model.sh: the tracked model.conf.example loads, with inventory alerts off", example.code === 0 && example.out === "inv=0 log=0", JSON.stringify(example));
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log(fails ? `\n${fails} check(s) FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
