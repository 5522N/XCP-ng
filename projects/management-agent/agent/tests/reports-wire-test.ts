// reports-wire-test.ts: unit tests for the incident reports' wiring (src/reports-wire.ts, roadmap 2.3, Task 5): the
// AGENT_REPORTS modes, reportsTick around the engine (LOG lines through the broker route, pushes, triage, the alive call,
// the Mac-only close notice), retries, restarts, the triage selection, the feed cursor and the cause from triage.
// No broker, no model, no durable store: the broker is a fake that runs every LOG body and notify title through the
// broker's OWN pure validators (broker/reports-log.ts, which imports nothing; broker.ts is never imported), so a body the
// real route would refuse fails here too. Fixture names only (lab-a ...), no site values.
// Run: node projects/management-agent/agent/tests/reports-wire-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { notifyTitleKind, reportLogLine, REPORT_PUSH_TITLES } from "../../broker/reports-log.ts";
import type { FeedItem } from "../src/duties.ts";
import { MASKED_LEVEL } from "../src/incidents-wire.ts";
import { emptyReports, loadReports, saveReports, type Report, type ReportsState } from "../src/reports.ts";
import { withTimeLimit } from "../src/compactor.ts";
import { causeLines, createReportsRunner, emptySide, feedSince, loadSide, pickAsk, releasedKeys, reportsMode, reportsTick, rewindTriage, saveSide, selectForTriageWithReports, triageBatchFor, vmNamesFrom, type ReportsDeps } from "../src/reports-wire.ts";
import { laneField, nextBatch } from "../src/triage-open.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const T0 = Date.parse("2026-12-11T19:18:00Z"), MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const item = (t: number, duty: string, text: string, scope?: string, level: FeedItem["level"] = "alert", fp?: string): FeedItem =>
	({ at: iso(t), duty, level, text, ...(scope ? { scope } : {}), ...(fp ? { fp } : {}) });
const VMS = ["lab-a", "lab-b", "lab-c", "lab-d"];

/** A fake broker. `down` makes every call throw; `logDown` only the LOG route; `outages` feeds /v1/availability/outages. */
function fakeBroker(o: { outages?: any[]; hardware?: any; plans?: any[] } = {}) {
	const b = {
		down: false, logDown: false, hwDown: false, outagesDown: false,
		logs: [] as { body: any; line: string }[], logIds: new Set<string>(), notifies: [] as any[], alive: [] as any[], gets: [] as string[], logPosts: 0, notifyPosts: 0,
		outages: o.outages ?? [], hardware: o.hardware ?? {}, plans: o.plans ?? [] as any[],
		get: async (path: string): Promise<unknown> => {
			b.gets.push(path);
			if (b.down) throw new Error("broker unreachable");
			if (path === "/v1/hardware") { if (b.hwDown) throw new Error("hardware read failed"); return b.hardware; }
			if (path === "/v1/plans") return b.plans;
			if (path === "/v1/autopilot") return { recent: [] };
			if (path === "/v1/guard") return { findings: [] };
			if (path.startsWith("/v1/metrics")) return { series: [] };
			if (path.startsWith("/v1/availability/outages")) { if (b.outagesDown) throw new Error("outages read failed"); return { outages: b.outages }; }
			throw new Error(`unexpected GET ${path}`);
		},
		post: async (verb: string, body: any): Promise<unknown> => {
			if (verb === "reports/log") b.logPosts++;
			if (verb === "notify") b.notifyPosts++;
			if (b.down) throw new Error("broker unreachable");
			if (verb === "reports/log") {
				if (b.logDown) throw new Error("broker: the LOG.md entry could not be written");
				const { id, shape, line } = reportLogLine(body, VMS); // throws (400) on any body the real route refuses
				const key = `${id}:${shape}`;
				if (b.logIds.has(key)) return { written: false, already: true };
				b.logIds.add(key); b.logs.push({ body, line });
				return { written: true };
			}
			if (verb === "notify") {
				if (notifyTitleKind(String(body?.title)) === "refused") throw new Error("broker: not a report push title");
				b.notifies.push(body); return { ok: true, pushed: true };
			}
			if (verb === "reports/alive") { b.alive.push(body); return { ok: true }; }
			throw new Error(`unexpected POST ${verb}`);
		},
	};
	return b;
}

/** One harness around reportsTick: state saved after each tick (the deps.save callback), triage answers fed back. */
function harness(mode: "on" | "observe" | "off", o: { outages?: any[]; answer?: (r: Report) => string[] | null; state?: ReportsState; hardware?: any; plans?: any[]; vms?: () => Promise<string[]> } = {}) {
	const broker = fakeBroker(o);
	const h = {
		broker, state: o.state ?? emptyReports(), saves: 0, asks: [] as string[], macs: [] as string[], logs: [] as string[],
		answers: new Map<string, string[] | null>(), status: {} as Record<string, { ok: boolean }>, mode, dropped: [] as string[],
		tick: async (items: FeedItem[], now: number) => {
			const deps: ReportsDeps = {
				state: h.state, mode: h.mode, items, windows: [], ledger: undefined, status: h.status, get: broker.get, post: broker.post,
				vms: o.vms ?? (async () => VMS), since: T0 - 60 * MIN, answers: h.answers,
				askTriage: async (r: Report) => { h.asks.push(r.id); return o.answer ? o.answer(r) : ["CAUSE line not used"]; },
				notifyMac: (t: string) => { h.macs.push(t); }, log: (m: string) => { h.logs.push(m); },
				save: (s: ReportsState) => { h.saves++; h.state = s; }, dropped: h.dropped,
			};
			h.state = await reportsTick(deps, now);
			await new Promise((r) => setImmediate(r)); // let a resolved askTriage promise land in `answers`
			return h.state;
		},
	};
	return h;
}
const pushTitles = (b: ReturnType<typeof fakeBroker>) => b.notifies.map((n) => n.title).filter((t) => REPORT_PUSH_TITLES.includes(t));

// ---- mode parsing ----
{
	const logs: string[] = [];
	check("mode: unset is observe", reportsMode(undefined, (m) => logs.push(m)) === "observe" && reportsMode("", () => {}) === "observe");
	check("mode: on, observe, off accepted", reportsMode("on", () => {}) === "on" && reportsMode("off", () => {}) === "off" && reportsMode("observe", () => {}) === "observe");
	check("mode: unknown is observe with one log line", reportsMode("yes", (m) => logs.push(m)) === "observe" && logs.length === 1 && /AGENT_REPORTS/.test(logs[0]), logs.join(" | "));
}


// ---- observe: LOG lines (observe) only; no notify, no triage, no alive ----
{
	const h = harness("observe");
	const feed = [item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")];
	await h.tick(feed, T0);
	h.status = { health: { ok: false } };
	await h.tick([], T0 + 6 * MIN);
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 20 * MIN);
	check("observe: one report", h.state.reports.length === 1);
	check("ids (ruling Q): the LOG lines carry the report's own id", h.broker.logs.length > 0 && h.broker.logs.every((l) => l.body.id === h.state.reports[0].id && /^r-[a-z0-9]{6,24}$/.test(l.body.id)), h.broker.logs.map((l) => l.body.id).join());
	check("observe: LOG open and close written, both marked observe", h.broker.logs.length === 2 && h.broker.logs.every((l) => l.body.observe === true && / \(observe\)$/.test(l.line)), h.broker.logs.map((l) => l.line).join(" | "));
	check("observe: notify never called (no push, no Mac notice through the broker)", h.broker.notifies.length === 0);
	check("observe: askTriage never called", h.asks.length === 0);
	check("observe: no Mac notice either (observe changes nothing)", h.macs.length === 0);
	check("observe: no alive call", h.broker.alive.length === 0);
}

// ---- on: a standard report pushes once after 5 min, is triaged once, alive after a good hardware read ----
{
	const h = harness("on");
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	check("on: no push at open (5-minute delay)", pushTitles(h.broker).length === 0);
	check("on: askTriage once at open", h.asks.length === 1);
	check("on: alive posted with mode on after a good hardware read", h.broker.alive.length === 1 && h.broker.alive[0].mode === "on");
	await h.tick([item(T0 + 2 * MIN, "storage", "lab-a disk full", "lab-a", "alert", "f2")], T0 + 2 * MIN);
	await h.tick([], T0 + 7 * MIN);
	await h.tick([], T0 + 8 * MIN);
	const titles = pushTitles(h.broker);
	check("on: one 'incident open: VM' push after 5 min (scope lab-a)", titles.length === 1 && titles[0] === "incident open: VM", titles.join(","));
	check("on: the push carries the fixed body only", h.broker.notifies.every((n) => n.text === "Open the Watch feed in the console."));
	check("on: a joined alert is not triaged on its own", h.asks.length === 1);
	h.status = { health: { ok: true }, storage: { ok: true } };
	await h.tick([], T0 + 30 * MIN);
	const t2 = pushTitles(h.broker);
	check("on: close pushes 'incident closed' once (lasted over 15 min)", t2.filter((t) => t === "incident closed").length === 1, t2.join(","));
	check("on: LOG lines carry observe false", h.broker.logs.length === 2 && h.broker.logs.every((l) => l.body.observe === false && !/observe/.test(l.line)));
	check("on: the closed report holds facts, insight and a spoken line", (() => { const r: any = h.state.reports[0]; return r.status === "closed" && !!r.facts && typeof r.insight?.spoken === "string"; })());
}

// ---- on: a host-wide report titles its push 'host'; hardware read failure stops the alive call ----
{
	const h = harness("on");
	h.status = { backups: { ok: false } };
	h.broker.hwDown = true;
	await h.tick([item(T0, "backups", "nightly backup failed", undefined, "alert", "b1")], T0);
	check("on: no alive call when the hardware read failed", h.broker.alive.length === 0);
	h.broker.hwDown = false;
	await h.tick([], T0 + 6 * MIN);
	check("on: host scope pushes 'incident open: host'", pushTitles(h.broker).includes("incident open: host"));
	check("on: alive comes back after a good hardware read", h.broker.alive.length === 1);
}

// ---- on: a short standard report closes with a Mac-only notice, never an incident title (ruling D) ----
{
	const h = harness("on");
	h.status = { health: { ok: true } };
	await h.tick([item(T0, "health", "lab-a slow", "lab-a", "alert", "s1"), item(T0 + 1000, "health", "lab-a back", "lab-a", "recovered", "s1")], T0);
	await h.tick([], T0 + 11 * MIN);
	check("on: a blip never pushes", pushTitles(h.broker).length === 0);
	check("on: its close is one Mac notice", h.macs.length === 1, h.macs.join(" | "));
	check("on: the Mac notice title never starts with 'incident'", h.macs.every((t) => !/^\s*incident/i.test(t)));
}

// ---- on: a known pattern never pushes; a guest down lifts the suppression (ruling A, note 4) ----
{
	const past = (k: number): Report => {
		const opened = T0 - (k + 1) * 24 * 60 * MIN, closed = opened + 12 * MIN;
		return { id: `rep-past0000-${k}`, kind: "standard", status: "closed", scope: ["lab-a"], opened, lastItem: opened, closed,
			items: [{ at: iso(opened), duty: "health", level: "alert", text: "lab-a slow", scope: "lab-a", fp: "kp1" }], dropped: 0, links: [],
			pushed: {}, logged: { open: opened, close: closed }, triage: { runs: 1, fpsAtLast: [] },
			facts: { span: { from: iso(opened - 5 * MIN), to: iso(closed + 5 * MIN) }, complete: true, missing: [], plans: [], actions: [], iloLines: [], temps: [], outages: [], guestsDown: [] } } as Report;
	};
	const base = (): ReportsState => ({ version: 1, reports: [past(0), past(1), past(2)] });
	const h = harness("on", { state: base() });
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a slow", "lab-a", "alert", "kp1")], T0);
	await h.tick([], T0 + 6 * MIN);
	check("known pattern: no open push", pushTitles(h.broker).length === 0, pushTitles(h.broker).join(","));
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 20 * MIN);
	check("known pattern: no close push either", pushTitles(h.broker).length === 0, pushTitles(h.broker).join(","));
	check("known pattern: its LOG lines are still written", h.broker.logs.length === 2);

	const g = harness("on", { state: base(), outages: [{ name: "lab-a", start: T0 + MIN, end: T0 + 4 * MIN, cause: { cls: "unexplained", text: "x" } }] });
	g.status = { health: { ok: false } };
	await g.tick([item(T0, "health", "lab-a slow", "lab-a", "alert", "kp1")], T0);
	await g.tick([], T0 + 6 * MIN);
	check("known pattern with a guest down: the open push is sent", pushTitles(g.broker).includes("incident open: VM"), pushTitles(g.broker).join(","));
}

// ---- Review Focus 3: the broker is down while a report closes ----
{
	const h = harness("on");
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	h.status = { health: { ok: true } };
	h.broker.down = true;
	await h.tick([], T0 + 11 * MIN);
	const r: any = h.state.reports[0];
	check("RF3: the report closes while the broker is down", r.status === "closed");
	check("RF3: its facts are marked incomplete", r.facts?.complete === false, JSON.stringify(r.facts?.missing));
	check("RF3: no LOG close yet", !h.broker.logs.some((l) => l.body.shape === "close"));
	h.broker.down = false;
	await h.tick([], T0 + 12 * MIN);
	await h.tick([], T0 + 13 * MIN);
	check("RF3: the LOG close is retried and written once", h.broker.logs.filter((l) => l.body.shape === "close").length === 1 && h.broker.logs.filter((l) => l.body.shape === "open").length === 1, h.broker.logs.map((l) => l.line).join(" | "));
}

// ---- bounded retries: after 10 failures one note, then no more tries ----
{
	const h = harness("observe");
	h.broker.logDown = true;
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	for (let k = 1; k <= 14; k++) await h.tick([], T0 + k * MIN);
	const notes = h.logs.filter((m) => /not written after 10 tries/.test(m));
	check("retries: one note after 10 failed LOG writes", notes.length === 1, h.logs.join(" | "));
	h.broker.logDown = false;
	await h.tick([], T0 + 20 * MIN);
	check("retries: no write once given up", h.broker.logs.filter((l) => l.body.shape === "open").length === 0);
}

// ---- Review Focus 4: triage gives nothing → cause [] and LOG 'none'; rubbish is dropped, never in the LOG ----
{
	const h = harness("on", { answer: () => null });
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 11 * MIN);
	const r: any = h.state.reports[0];
	check("RF4: cause is [] when triage gave nothing", Array.isArray(r.cause) && r.cause.length === 0, JSON.stringify(r.cause));
	const close = h.broker.logs.find((l) => l.body.shape === "close");
	check("RF4: the LOG close says 'cause (probably): none'", !!close && /cause \(probably\): none/.test(close.line), close?.line);

	const bad = harness("on", { answer: () => ["lab-z crashed because the patching duty ran at 03:00", "\u0007bell"] });
	bad.status = { health: { ok: false } };
	await bad.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	bad.status = { health: { ok: true } };
	await bad.tick([], T0 + 11 * MIN);
	const rb: any = bad.state.reports[0], cl = bad.broker.logs.find((l) => l.body.shape === "close");
	check("RF4: every unverifiable line dropped", Array.isArray(rb.cause) && rb.cause.length === 0 && rb.insight?.causeDropped?.count === 2, JSON.stringify(rb.insight?.causeDropped));
	check("RF4: dropped text kept nowhere in the report or the LOG", !JSON.stringify(rb).includes("lab-z crashed") && !cl?.line.includes("lab-z"));

	const ok = harness("on", { answer: () => ["lab-a ran out of memory"] });
	ok.status = { health: { ok: false } };
	await ok.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	ok.status = { health: { ok: true } };
	await ok.tick([], T0 + 11 * MIN);
	const co = ok.broker.logs.find((l) => l.body.shape === "close");
	const nov = harness("on", { answer: () => ["lab-a ran out of memory"], vms: async () => { throw new Error("no VM list"); } });
	nov.status = { health: { ok: false } };
	await nov.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	nov.status = { health: { ok: true } };
	await nov.tick([], T0 + 11 * MIN);
	const rn: any = nov.state.reports[0];
	check("cause: an unreadable VM list keeps no line (fail closed)", Array.isArray(rn.cause) && rn.cause.length === 0 && /VM list/.test(rn.insight?.causeDropped?.reasons?.[0] ?? ""), JSON.stringify(rn.insight?.causeDropped));
	check("cause: a checked line reaches the LOG close", !!co && /cause \(probably\): lab-a ran out of memory/.test(co.line), co?.line);
}

// ---- Review Focus 2: a restart (save, load) repeats no LOG line and no push ----
{
	const dir = mkdtempSync(join(tmpdir(), "rep-t5-wire-"));
	const file = join(dir, "reports.json");
	const h = harness("on");
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	await h.tick([], T0 + 6 * MIN);
	saveReports(file, h.state);
	check("restart: state file mode 600", (statSync(file).mode & 0o777) === 0o600);
	h.state = loadReports(file, () => {});
	await h.tick([], T0 + 7 * MIN);
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 20 * MIN);
	saveReports(file, h.state);
	h.state = loadReports(file, () => {});
	await h.tick([], T0 + 21 * MIN);
	check("restart: one LOG open, one LOG close", h.broker.logs.filter((l) => l.body.shape === "open").length === 1 && h.broker.logs.filter((l) => l.body.shape === "close").length === 1);
	check("restart: one open push, one close push", pushTitles(h.broker).filter((t) => t.startsWith("incident open")).length === 1 && pushTitles(h.broker).filter((t) => t === "incident closed").length === 1, pushTitles(h.broker).join(","));
	check("restart: askTriage once", h.asks.length === 1);
	check("restart: each LOG line and push POSTed exactly once (not saved by the broker's own dedup)", h.broker.logPosts === 2 && h.broker.notifyPosts === 2, `${h.broker.logPosts} ${h.broker.notifyPosts}`);
	check("restart: the report survives load with its wiring record", (h.state.reports[0] as any).wire !== undefined);
}

// ---- a 2026-12-11-style host power-on: ~20 items 19:18-19:38 → one report, one open push, one LOG open + close ----
{
	const feed: FeedItem[] = [
		item(T0, "health", "host check: dom0 answers again", undefined, "alert", "h1"),
		item(T0 + 1 * MIN, "health", "lab-a does not answer", "lab-a", "alert", "p1"),
		item(T0 + 1 * MIN, "health", "lab-b does not answer", "lab-b", "alert", "p2"),
		item(T0 + 2 * MIN, "storage", "storage repository not attached", undefined, "alert", "p3"),
		item(T0 + 3 * MIN, "autopilot", "autopilot started lab-a", "lab-a", "info"),
		item(T0 + 3 * MIN, "health", "lab-c does not answer", "lab-c", "alert", "p4"),
		item(T0 + 4 * MIN, "inventory", "lab-a inventory unreachable", "lab-a", "alert", "p5"),
		item(T0 + 5 * MIN, "health", "lab-a answers again", "lab-a", "recovered", "p1"),
		item(T0 + 6 * MIN, "logs", "lab-b journal: clock jumped", "lab-b", "alert", "p6"),
		item(T0 + 7 * MIN, "health", "lab-b answers again", "lab-b", "recovered", "p2"),
		item(T0 + 8 * MIN, "backups", "backup job missed its window", undefined, "alert", "p7"),
		item(T0 + 9 * MIN, "health", "lab-d does not answer", "lab-d", "alert", "p8"),
		item(T0 + 10 * MIN, "storage", "storage repository attached", undefined, "recovered", "p3"),
		item(T0 + 12 * MIN, "health", "lab-c answers again", "lab-c", "recovered", "p4"),
		item(T0 + 13 * MIN, "inventory", "lab-c inventory unreachable", "lab-c", "alert", "p9"),
		item(T0 + 15 * MIN, "health", "lab-d answers again", "lab-d", "recovered", "p8"),
		item(T0 + 16 * MIN, "logs", "lab-d journal: time sync lost", "lab-d", "alert", "p10"),
		item(T0 + 18 * MIN, "inventory", "lab-a inventory read again", "lab-a", "recovered", "p5"),
		item(T0 + 19 * MIN, "inventory", "lab-c inventory read again", "lab-c", "recovered", "p9"),
		item(T0 + 20 * MIN, "health", "host check: all guests answer", undefined, "recovered", "h1"),
	];
	const h = harness("on");
	h.status = { health: { ok: false }, storage: { ok: false }, inventory: { ok: false }, logs: { ok: true }, backups: { ok: false }, autopilot: { ok: true } };
	for (let m = 0; m <= 20; m++) await h.tick(feed.filter((i) => Date.parse(i.at) >= T0 + m * MIN && Date.parse(i.at) < T0 + (m + 1) * MIN), T0 + m * MIN);
	h.status = { health: { ok: true }, storage: { ok: true }, inventory: { ok: true }, logs: { ok: true }, backups: { ok: true }, autopilot: { ok: true } };
	for (let m = 21; m <= 40; m++) await h.tick([], T0 + m * MIN);
	check("power-on: one report", h.state.reports.length === 1, String(h.state.reports.length));
	check("power-on: one open push", pushTitles(h.broker).filter((t) => t.startsWith("incident open")).length === 1, pushTitles(h.broker).join(","));
	check("power-on: one LOG open and one LOG close", h.broker.logs.filter((l) => l.body.shape === "open").length === 1 && h.broker.logs.filter((l) => l.body.shape === "close").length === 1, h.broker.logs.map((l) => l.line).join(" | "));
	check("power-on: triaged at open, and once more at close because new kinds joined (Global Constraints)", h.asks.length === 2, String(h.asks.length));
	check("power-on: the LOG open names the first alert's duty", /first alert health$/.test(h.broker.logs.find((l) => l.body.shape === "open")?.line ?? ""));
}

// ---- guests down reach the LOG close as a structured list (note 9) ----
{
	const h = harness("on", { outages: [{ name: "lab-a", start: T0 + MIN, end: T0 + 13 * MIN, cause: { cls: "unexplained", text: "x" } }] });
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 11 * MIN);
	const close = h.broker.logs.find((l) => l.body.shape === "close");
	check("guests down: sent as { vm, minutes } and written 'lab-a 12'", !!close && Array.isArray(close.body.guestsDown) && /guests down: lab-a 12,/.test(close.line), close?.line);
}

// ---- the outages read failed: guests down "unknown" in the LOG line and the spoken line, never "none" (ruling on concern 5) ----
{
	const h = harness("on");
	h.broker.outagesDown = true;
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 11 * MIN);
	await h.tick([], T0 + 12 * MIN);
	const close = h.broker.logs.find((l) => l.body.shape === "close"), r: any = h.state.reports[0];
	check("guests unknown: the LOG close says 'guests down: unknown'", !!close && /guests down: unknown,/.test(close.line) && !/guests down: none/.test(close.line), close?.line);
	check("guests unknown: the spoken line never says 'no guests down'", /guest state unknown/.test(r.insight?.spoken ?? "") && !/no guests down/.test(r.insight?.spoken ?? ""), r.insight?.spoken);
}

// ---- serious events from the broker (failed plan): its own report, pushed at once in on; seriousKnown on a failed read ----
{
	const plan = { id: "p-abcdef1234", verb: "vm_clean_reboot", status: "failed", resolved: { vm: "lab-b" }, job: { finished: iso(T0 + 10_000) } };
	const h = harness("on", { plans: [plan] });
	await h.tick([], T0 + MIN);
	check("serious: a failed plan opens a serious report", h.state.reports.length === 1 && h.state.reports[0].kind === "serious");
	check("serious: pushed at once", pushTitles(h.broker).includes("incident open: VM"));
	check("serious: LOG open has a valid first duty with no item", /first alert plans$/.test(h.broker.logs[0]?.line ?? ""), h.broker.logs[0]?.line);
	check("serious: triaged once", h.asks.length === 1);
	const a1 = harness("on", { hardware: { a1: { at: iso(T0), stopped: [], phase: "down" } } });
	await a1.tick([], T0 + MIN);
	a1.broker.hwDown = true;
	await a1.tick([], T0 + 30 * MIN);
	check("serious: an A1 report never closes on a failed hardware read (seriousKnown false)", a1.state.reports[0]?.status === "open");
	a1.broker.hwDown = false; a1.broker.hardware = { a1: { at: iso(T0), stopped: [], phase: "down" }, a1_open: false };
	await a1.tick([], T0 + 31 * MIN);
	check("serious: an A1 report closes once the hardware status shows it closed", a1.state.reports[0]?.status === "closed");
}

// ---- off: nothing at all ----
{
	const h = harness("off");
	await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1")], T0);
	check("off: no report, no broker call", h.state.reports.length === 0 && h.broker.logs.length === 0 && h.broker.gets.length === 0 && h.broker.alive.length === 0);
}

// ---- next step: only a verb whose target VM is in the report's scope (note 6) ----
{
	const pastWith = (k: number, vm: string): Report => {
		const opened = T0 - (k + 1) * 24 * 60 * MIN, closed = opened + 30 * MIN;
		return { id: `rep-past0001-${k}`, kind: "standard", status: "closed", scope: [vm], opened, lastItem: opened, closed,
			items: [{ at: iso(opened), duty: "health", level: "alert", text: "x", scope: vm, fp: "ns1" }], dropped: 0, links: [], pushed: {}, logged: { open: opened, close: closed },
			triage: { runs: 1, fpsAtLast: [] }, facts: { span: { from: iso(opened - 5 * MIN), to: iso(closed + 5 * MIN) }, complete: true, missing: [], plans: [{ id: `p-past${k}xxxx`, verb: "vm_clean_reboot", status: "done", at: iso(opened + 10 * MIN), vm }], actions: [], iloLines: [], temps: [], outages: [], guestsDown: [] } } as Report;
	};
	for (const [vm, want] of [["lab-a", true], ["lab-b", false]] as const) {
		const h = harness("observe", { state: { version: 1, reports: [pastWith(0, vm)] } });
		h.status = { health: { ok: false } };
		await h.tick([item(T0, "health", "lab-a does not answer", "lab-a", "alert", "ns1")], T0);
		h.status = { health: { ok: true } };
		await h.tick([], T0 + 11 * MIN);
		const r: any = h.state.reports.find((x) => x.status === "closed" && x.opened === T0);
		check(`next step: ${want ? "offered" : "not offered"} when the past plan's VM is ${vm}`, want ? r?.insight?.next?.verb === "vm_clean_reboot" : !r?.insight?.next, JSON.stringify(r?.insight?.next));
	}
}

// ---- the triage selection: in on, alerts held by a report are masked (the cursor moves past them) ----
{
	const a = item(T0, "health", "lab-a does not answer", "lab-a", "alert", "f1"), b = item(T0 + MIN, "health", "lab-b x", "lab-b", "alert"), inf = item(T0, "self", "note", undefined, "info");
	const reports: Report[] = [{ id: "rep-x0000000-0", kind: "standard", status: "open", scope: ["lab-a"], opened: T0, lastItem: T0, closed: null, items: [{ ...a, level: "alert" } as any], dropped: 0, links: [], pushed: {}, logged: {}, triage: { runs: 1, fpsAtLast: [] } }];
	const on = selectForTriageWithReports("on", [a, b, inf], reports);
	check("select: on masks an alert held by a report", on[0].level === MASKED_LEVEL && on[0].at === a.at && on[0].text === a.text);
	check("select: on leaves an alert no report holds", on[1].level === "alert" && on[2].level === "info");
	const ob = selectForTriageWithReports("observe", [a, b], reports);
	check("select: observe and off change nothing", ob[0] === a && ob[1] === b && selectForTriageWithReports("off", [a], reports)[0] === a);
}

// ---- ruling S: in on, an urgent-lane alert (guard) that JOINS an already-triaged report is not masked (triaged at once
// as today); an ordinary join stays masked (the report triages once) ----
{
	const h = harness("on");
	h.status = { backups: { ok: false }, guard: { ok: false }, health: { ok: false } };
	const first = item(T0, "backups", "nightly backup failed", undefined, "alert", "b1");
	await h.tick([first], T0);
	const guardJoin = item(T0 + MIN, "guard", "lab-a probes its neighbours", "lab-a", "alert", "g1"), ordJoin = item(T0 + MIN, "health", "lab-b slow", "lab-b", "alert", "h1");
	await h.tick([guardJoin, ordJoin], T0 + MIN);
	check("ruling S: both joins are in the one report", h.state.reports.length === 1 && h.state.reports[0].items.length === 3);
	const sel = selectForTriageWithReports("on", [first, guardJoin, ordJoin], h.state.reports);
	check("ruling S: the report's first alert stays masked (its own batch triages it)", sel[0].level === MASKED_LEVEL);
	check("ruling S: a guard alert joining an already-triaged report is NOT masked (urgent lane, triaged at once)", sel[1].level === "alert", sel[1].level);
	check("ruling S: an ordinary alert joining it stays masked", sel[2].level === MASKED_LEVEL, sel[2].level);
	const g2 = harness("on");
	g2.status = { guard: { ok: false } };
	const gFirst = item(T0, "guard", "lab-a probes", "lab-a", "alert", "g9");
	await g2.tick([gFirst], T0);
	check("ruling S: a guard alert that OPENS a report is triaged by that report's batch (masked in the queue)", selectForTriageWithReports("on", [gFirst], g2.state.reports)[0].level === MASKED_LEVEL);
}

// ---- Minor 3: at most DELIVERY_POSTS_MAX broker posts per tick; the rest go next tick ----
{
	const plans = ["lab-a", "lab-b", "lab-c"].map((vm, k) => ({ id: `p-budget${k}xxxx`, verb: "vm_clean_reboot", status: "failed", resolved: { vm }, job: { finished: iso(T0 + 1000 + k) } }));
	const h = harness("on", { plans });
	await h.tick([], T0 + MIN);
	check("budget: three serious reports open", h.state.reports.length === 3, String(h.state.reports.length));
	check("budget: at most 3 LOG/notify posts in one tick", h.broker.logPosts + h.broker.notifyPosts === 3, `${h.broker.logPosts}+${h.broker.notifyPosts}`);
	await h.tick([], T0 + 2 * MIN);
	check("budget: the rest are sent on the next tick (3 LOG opens, 3 open pushes in all)", h.broker.logs.length === 3 && pushTitles(h.broker).length === 3, `${h.broker.logs.length} ${pushTitles(h.broker).length}`);
}

// ---- fix round 2: delivery order (serious pushes first; failed old entries behind fresh ones) and Mac notices free ----
{
	// Four older standard reports, each with a LOG open that already failed twice (a backlog bigger than the budget).
	const old = (k: number): Report => ({ id: `r-oldbacklog${k}`, kind: "standard", status: "open", scope: ["lab-c"], opened: T0 - 30 * MIN, lastItem: T0 - 30 * MIN, closed: null,
		items: [{ at: iso(T0 - 30 * MIN), duty: "health", level: "alert", text: `old ${k}`, scope: "lab-c", fp: `o${k}` }], dropped: 0, links: [], pushed: { open: T0 - 25 * MIN }, logged: { open: T0 - 30 * MIN },
		triage: { runs: 1, fpsAtLast: [] }, wire: { out: [{ kind: "log-open", at: T0 - 30 * MIN, fails: 2 }], asks: 1 } } as any);
	const plan = { id: "p-ordertest01", verb: "vm_clean_reboot", status: "failed", resolved: { vm: "lab-b" }, job: { finished: iso(T0 + 1000) } };
	const h = harness("on", { plans: [plan], state: { version: 1, reports: [old(0), old(1), old(2), old(3)] } });
	h.status = { health: { ok: false } };
	await h.tick([], T0 + MIN);
	check("order: a new serious report's open push goes out in the first tick despite an older LOG backlog", pushTitles(h.broker).includes("incident open: VM"), JSON.stringify({ push: pushTitles(h.broker), logs: h.broker.logPosts }));
	check("order: still at most 3 broker posts in the tick", h.broker.logPosts + h.broker.notifyPosts === 3, `${h.broker.logPosts}+${h.broker.notifyPosts}`);
	check("order: the new report's own LOG open goes before the failed backlog (fewer failures first)", h.broker.logs.some((l) => l.body.id === h.state.reports.find((r) => r.kind === "serious")?.id), h.broker.logs.map((l) => l.body.id).join());

	// Mac notices spend no budget: a blip closes (LOG close + Mac notice) while three fresh LOG lines of older reports wait.
	const m = harness("on");
	m.status = { health: { ok: true } };
	await m.tick([item(T0, "health", "lab-a slow", "lab-a", "alert", "m1"), item(T0 + 1000, "health", "lab-a back", "lab-a", "recovered", "m1")], T0);
	m.state = { version: 1, reports: [...m.state.reports, ...[0, 1, 2].map((k) => { const r: any = old(k); r.wire.out[0].fails = 0; return r; })] };
	const posts0 = m.broker.logPosts + m.broker.notifyPosts;
	await m.tick([], T0 + 11 * MIN);
	// The three older reports close in the same tick too (their open push never sent: Mac notices), so four Mac notices go
	// out beside the 3 posts the budget allows (7 LOG lines wait): none of them spent budget.
	check("budget: Mac notices are not broker posts (4 sent in the same tick as the 3 budgeted posts)", m.macs.length === 4 && m.broker.logPosts + m.broker.notifyPosts - posts0 === 3, `${m.macs.length} ${m.broker.logPosts + m.broker.notifyPosts - posts0}`);
}

// ---- fix round 2: only the alerts a batch really sent count as asked; older unsent ones go to normal triage ----
{
	const h = harness("on");
	h.status = { health: { ok: false } };
	const many = Array.from({ length: 10 }, (_, k) => item(T0 + k, "health", `lab-a check ${k} failed`, "lab-a", "alert", `q${k}`));
	await h.tick(many, T0);
	const sel = selectForTriageWithReports("on", many, h.state.reports);
	const unmasked = sel.filter((i) => i.level === "alert").map((i) => i.text);
	check("asked: the 2 oldest alerts (not in the 8-alert batch) are not masked; the 8 sent are", unmasked.join("|") === "lab-a check 0 failed|lab-a check 1 failed" && sel.filter((i) => i.level === MASKED_LEVEL).length === 8, unmasked.join("|"));
}

// ---- triage batch for a report, and the cause lines of a triage answer ----
{
	const r: Report = { id: "rep-x0000000-1", kind: "standard", status: "open", scope: ["lab-a"], opened: T0, lastItem: T0, closed: null,
		items: [item(T0, "guard", "lab-a probes", "lab-a") as any, item(T0, "health", "lab-a slow", "lab-a", "recovered") as any], dropped: 0, links: [], pushed: {}, logged: {}, triage: { runs: 1, fpsAtLast: [] } };
	const b = triageBatchFor(r);
	check("batch: alerts only, the guard's in the urgent lane", b.items.length === 1 && b.lane === "urgent");
	const s: Report = { ...r, id: "rep-x0000000-2", kind: "serious", items: [], serious: { kind: "plan-failed", key: "plan-failed:p-1", at: T0, scope: ["lab-a"], pushedByBroker: false } };
	const bs = triageBatchFor(s);
	check("batch: a serious report with no item gets one code-written line", bs.items.length === 1 && bs.lane === "ordinary" && /plan-failed/.test(bs.items[0].text));
	check("cause lines: only the CAUSE section, label stripped", JSON.stringify(causeLines("SUMMARY: x\nEVIDENCE: y\nCAUSE: lab-a ran out of memory (fairly sure)\nACTION: none needed")) === JSON.stringify(["lab-a ran out of memory (fairly sure)"]));
	check("cause lines: 'unknown' gives none", causeLines("SUMMARY: x\nCAUSE: unknown") .length === 0 && causeLines("no structure at all").length === 0);
}

// ---- which ask goes next: urgent-lane asks first, the first whose lane is free; gone or empty reports dropped ----
{
	const mk = (id: string, duty: string): Report => ({ id, kind: "standard", status: "open", scope: ["lab-a"], opened: T0, lastItem: T0, closed: null,
		items: [item(T0, duty, `${duty} x`, "lab-a") as any], dropped: 0, links: [], pushed: {}, logged: {}, triage: { runs: 1, fpsAtLast: [] } });
	const reps = [mk("rep-ord", "health"), mk("rep-grd", "guard"), { ...mk("rep-empty", "health"), items: [] }];
	const p1 = pickAsk(["rep-ord", "rep-grd"], reps, (l) => l === "ordinary");
	check("pickAsk: a guard ask is not stuck behind an ordinary ask whose lane is busy", p1.pick?.id === "rep-grd" && p1.pick.batch.lane === "urgent", JSON.stringify(p1));
	const p2 = pickAsk(["rep-ord", "rep-grd"], reps, () => false);
	check("pickAsk: urgent-lane asks go first when both lanes are free", p2.pick?.id === "rep-grd");
	const p3 = pickAsk(["rep-gone", "rep-empty", "rep-ord"], reps, (l) => l === "ordinary");
	check("pickAsk: gone and empty reports are dropped; nothing picked when the only lane needed is busy", !p3.pick && p3.drop.join() === "rep-gone,rep-empty", JSON.stringify(p3));
}

// ---- the VM names from GET /v1/vms: an unreadable reply throws (the cause check then fails closed) ----
{
	check("vmNamesFrom: names from the broker's list", vmNamesFrom([{ name: "lab-a" }, { name: "lab-b" }, { x: 1 }]).join() === "lab-a,lab-b");
	for (const [what, v] of [["an object", { vms: "x" }], ["an empty list", []], ["a list with no names", [{ x: 1 }]]] as const) {
		let threw = false; try { vmNamesFrom(v); } catch { threw = true; }
		check(`vmNamesFrom: ${what} throws`, threw);
	}
}

// ---- the feed cursor and the side file ----
{
	const dir = mkdtempSync(join(tmpdir(), "rep-t5-side-"));
	const file = join(dir, "reports-wire.json");
	const feed = [item(T0, "health", "a"), item(T0 + MIN, "health", "b"), item(T0 + 2 * MIN, "health", "c")];
	const first = feedSince(feed, emptySide(T0 + 3 * MIN));
	check("cursor: a first start takes nothing old and starts at the end", first.items.length === 0 && first.side.cursor?.text === "c");
	const more = [...feed, item(T0 + 4 * MIN, "health", "d")];
	const next = feedSince(more, first.side);
	check("cursor: only items after the cursor", next.items.length === 1 && next.items[0].text === "d");
	const trimmed = feedSince([item(T0 + 4 * MIN, "health", "d"), item(T0 + 5 * MIN, "health", "e")], first.side);
	check("cursor: when the cursor item was trimmed, items from its time on", trimmed.items.map((i) => i.text).join() === "d,e");
	saveSide(file, { ...next.side, asks: ["rep-a"], subs: { "12": "rep-b" } });
	check("side: mode 600", (statSync(file).mode & 0o777) === 0o600);
	const back = loadSide(file, () => {}, T0);
	check("side: round trip", back.cursor?.text === "d" && back.asks[0] === "rep-a" && back.subs["12"] === "rep-b");
	const logs: string[] = [];
	check("side: a missing file is a fresh side starting now", loadSide(join(dir, "none.json"), (m) => logs.push(m), T0).since === T0 && logs.length === 0);
}

// ---- the plumbing: model.sh accepts AGENT_REPORTS (default observe, only observe|on|off); compose and up.sh pass it on ----
{
	const here = dirname(fileURLToPath(import.meta.url));
	const dir = mkdtempSync(join(tmpdir(), "rep-t5-model-"));
	try {
		let n = 0;
		const sh = (lines: string[], env: Record<string, string> = {}) => {
			const f = join(dir, `m${n++}.conf`);
			writeFileSync(f, ["AGENT_MODEL=test:1", ...lines].join("\n") + "\n");
			const r = spawnSync("zsh", ["-c", 'source "$1" || exit 1; print -r -- "$AGENT_REPORTS"', "x", join(here, "../model.sh")],
				{ env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MODEL_CONF: f, ...env }, encoding: "utf8" });
			return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
		};
		check("model.sh: AGENT_REPORTS defaults to observe", sh([]).out === "observe", sh([]).err);
		for (const v of ["observe", "on", "off"]) check(`model.sh: AGENT_REPORTS=${v} is accepted and passed through`, sh([`AGENT_REPORTS=${v}`]).out === v);
		for (const v of ["ON", "1", "observe;on"]) { const r = sh([`AGENT_REPORTS=${v}`]); check(`model.sh: refuses AGENT_REPORTS=${v} loudly`, !r.ok && /AGENT_REPORTS.*observe, on or off/.test(r.err), r.err); }
		const compose = readFileSync(join(here, "../compose.yaml"), "utf8"), up = readFileSync(join(here, "../up.sh"), "utf8"), ex = readFileSync(join(here, "../model.conf.example"), "utf8");
		check("compose.yaml passes REPORTS from AGENT_REPORTS (default observe)", /REPORTS: \$\{AGENT_REPORTS:-observe\}/.test(compose));
		check("up.sh exports AGENT_REPORTS", /^export .*\bAGENT_REPORTS\b/m.test(up));
		check("model.conf.example documents AGENT_REPORTS=observe", /^AGENT_REPORTS=observe$/m.test(ex));
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- integration with the surfaces (Task 6, ruling T): a state written by the real wiring renders through the views ----
// reportsTick stores facts, insight (memory, next, spoken, causeDropped) and the kept cause lines; reports-view.ts must
// read exactly those names: the id (ruling Q), the dropped count and its reason, the spoken line, and no cause text in MCP.
{
	const { reportsListView, reportDetailView, reportsMcpView } = await import("../src/reports-view.ts");
	const KEPT = "probably KEPTCAUSE a full disk on lab-a", OUT = "lab-d DROPPEDCAUSE did it";
	const h = harness("on", { answer: () => [KEPT, OUT] });
	h.status = { health: { ok: false } };
	await h.tick([item(T0, "health", "lab-a does not answer GUESTTEXT", "lab-a", "alert", "f1")], T0);
	await h.tick([], T0 + 2 * MIN); // the triage answer lands
	h.status = { health: { ok: true } };
	await h.tick([], T0 + 20 * MIN);
	const snap = { mode: "on" as const, state: structuredClone(h.state) };
	const r: any = h.state.reports[0];
	const l = reportsListView(snap), d = reportDetailView(snap, r.id), m = JSON.stringify(reportsMcpView(snap, r.id));
	check("surfaces: the wired report is listed under its r- id with its spoken line",
		l.reports.length === 1 && l.reports[0].id === r.id && /^r-[a-z0-9]{6,24}$/.test(l.reports[0].id) && l.reports[0].spoken === r.insight?.spoken && typeof l.reports[0].spoken === "string", JSON.stringify(l));
	check("surfaces: the detail shows the kept cause line and the dropped count with its reason (from insight.causeDropped)",
		!!d && d.cause.lines.join("|") === KEPT && d.cause.dropped === 1 && d.cause.why.length === 1 && /VM outside/.test(d.cause.why[0]) && !JSON.stringify(d).includes("DROPPEDCAUSE"), JSON.stringify(d?.cause));
	check("surfaces: the MCP view carries no cause text (kept or dropped) and no alert text, only lengths",
		!m.includes("KEPTCAUSE") && !m.includes("DROPPEDCAUSE") && !m.includes("GUESTTEXT") && JSON.parse(m).cause.line_chars[0] === KEPT.length && JSON.parse(m).cause.dropped === 1, m.slice(0, 400));
}

// ---- Final review M8: a dropped report ask unmasks its alerts AND rewinds the triage cursor, so normal triage takes them
// (guard alerts in the urgent lane first, backups after); masked alerts had already let the cursor move past them.
{
	const h = harness("on");
	h.status = { backups: { ok: false }, guard: { ok: false }, health: { ok: false } };
	const bk = item(T0, "backups", "nightly backup failed", undefined, "alert", "b1");
	const gd = item(T0, "guard", "lab-a probes its neighbours", "lab-a", "alert", "g1");
	await h.tick([bk, gd], T0);
	const oth = item(T0 + MIN, "health", "lab-b slow", "lab-b", "alert", "h1");
	await h.tick([oth], T0 + MIN);
	const id = h.state.reports[0].id;
	const feed = [item(T0 - MIN, "health", "older, triaged", undefined, "info"), bk, gd, oth];
	// The ticks before the drop: every alert of the report is masked, so nextBatch takes nothing and moves past them all.
	const st0 = { lastAt: "", seen: {} as Record<string, string> };
	const p0 = nextBatch(selectForTriageWithReports("on", feed, h.state.reports), st0 as any, T0 + 2 * MIN);
	const st = p0.plan!.next;
	check("M8 (setup): one report holds all three alerts; while its ask waits they are masked and the cursor moves past them",
		h.state.reports.length === 1 && !p0.lane && st.cursor?.text === oth.text, JSON.stringify({ n: h.state.reports.length, c: st.cursor }));
	// The ask is dropped (submission failed REPORT_ASK_FAILS_MAX times): the next reports step is told.
	h.dropped.push(id); await h.tick([], T0 + 7 * MIN); h.dropped.length = 0;
	const w: any = (h.state.reports[0] as any).wire;
	const sel = selectForTriageWithReports("on", feed, h.state.reports);
	check("M8: after the drop the report's alerts are no longer masked (asked cleared, all of them left)",
		sel.slice(1).every((i) => i.level === "alert") && (w.asked ?? []).length === 0 && (w.left ?? []).length === 3, JSON.stringify({ w, lv: sel.map((i) => i.level) }));
	const literal = nextBatch(sel, st as any, T0 + 7 * MIN);
	check("M8 (why the rewind): unmasked alone, the alerts behind the cursor are never picked", !literal.lane, JSON.stringify(literal.plan?.todo));
	const rw = rewindTriage(feed, releasedKeys(h.state.reports, [id]), st as any);
	const p1 = nextBatch(sel, rw as any, T0 + 7 * MIN);
	check("M8: with the cursor rewound, the guard alert is picked at once in the urgent lane", p1.lane === "urgent" && p1.plan!.todo.length === 1 && p1.plan!.todo[0].text === gd.text, JSON.stringify(p1));
	const busyUrgent = { ...p1.plan!.next, [laneField("urgent")]: { id: 1, n: 1, key: "k", since: iso(T0), watchFrom: iso(T0) } };
	const p2 = nextBatch(sel, busyUrgent as any, T0 + 7 * MIN);
	check("M8: and the backups alert (and the rest) in the ordinary lane", p2.lane === "ordinary" && p2.plan!.todo.map((i: any) => i.text).join("|") === `${bk.text}|${oth.text}`, JSON.stringify(p2.plan?.todo));
	check("M8: rewind leaves a cursor that has not yet passed the released alerts unchanged",
		rewindTriage(feed, releasedKeys(h.state.reports, [id]), st0 as any) === (st0 as any), "");
	check("M8: an unknown id releases nothing", releasedKeys(h.state.reports, ["r-nosuchone0"]).size === 0);
	// The side file keeps the dropped and rewind lists across a restart; a malformed list is left out, not the whole file.
	const dir = mkdtempSync(join(tmpdir(), "ron-m8-")), f = join(dir, "side.json");
	saveSide(f, { ...emptySide(T0), dropped: [id], rewind: ["r-other00000"] });
	const back = loadSide(f, () => {}, T0);
	writeFileSync(f, JSON.stringify({ ...emptySide(T0), dropped: [1, 2], asks: ["r-keep000000"] }));
	const bad = loadSide(f, () => {}, T0);
	check("M8: the side file keeps dropped and rewind; a malformed dropped list is left out (asks kept)",
		back.dropped?.[0] === id && back.rewind?.[0] === "r-other00000" && bad.dropped === undefined && bad.asks[0] === "r-keep000000", JSON.stringify({ back, bad }));
	rmSync(dir, { recursive: true, force: true });
}

// ---- Re-review N1: the cursor item has been trimmed from the 300-item feed when a dropped ask is released. The rewind
// must not set a cursor at the item before the released alert (a positional scan from there skipped an alert left
// waiting before it); it mirrors triagePlan's time fallback instead.
{
	const a = item(T0, "health", "lab-a disk filling", "lab-a", "alert", "n1a"); // left waiting by an earlier tick
	const inf = item(T0 + MIN, "health", "lab-b note", "lab-b", "info");
	const r = item(T0 + 2 * MIN, "backups", "nightly backup failed (n1)", undefined, "alert", "n1r"); // the released alert
	const feed = [a, inf, r];
	const rep = { id: "r-n1test0001", items: [r] } as unknown as Report;
	const released = releasedKeys([rep], [rep.id]);
	const gone = { at: iso(T0 - 60 * MIN), duty: "health", text: "trimmed from the feed" };
	// Case 1: lastAt kept no later than the waiting alert A (triagePlan's rule), cursor trimmed.
	const st1 = { lastAt: a.at, seen: {} as Record<string, string>, cursor: gone };
	const rw1 = rewindTriage(feed, released, st1 as any);
	const p1 = nextBatch(feed, rw1 as any, T0 + 3 * MIN);
	const t1 = (p1.plan?.todo ?? []).map((i: any) => i.text);
	check("N1: trimmed cursor, lastAt before the released alert: the rewind changes nothing and triage takes both A and R",
		rw1 === (st1 as any) && t1.includes(a.text) && t1.includes(r.text), JSON.stringify({ rw1, t1 }));
	// Case 2: lastAt already past the released alert (it was masked when the time scan moved on), A waiting after it.
	const a2 = item(T0 + 5 * MIN, "health", "lab-a disk filling (n1 case 2)", "lab-a", "alert", "n1a2");
	const feed2 = [inf, r, a2];
	const st2 = { lastAt: iso(T0 + 4 * MIN), seen: {} as Record<string, string>, cursor: gone };
	const rw2 = rewindTriage(feed2, released, st2 as any);
	const p2 = nextBatch(feed2, rw2 as any, T0 + 6 * MIN);
	const t2 = (p2.plan?.todo ?? []).map((i: any) => i.text);
	check("N1: trimmed cursor, lastAt past the released alert: only lastAt is lowered (cursor kept) and triage takes R and the later A",
		(rw2 as any).cursor === gone && (rw2 as any).lastAt < r.at && t2.includes(r.text) && t2.includes(a2.text), JSON.stringify({ rw2, t2 }));
}

// ---- Final review I3: the reports step never holds up the triage pick (a hung broker; one overall deadline; own busy flag)
{
	const MAX = 200;
	const hungGets: ((e: Error) => void)[] = [];
	const hung = fakeBroker();
	// The broker accepts the call and never answers (each GET waits until the test releases it).
	const hungGet = (_p: string) => new Promise<unknown>((_res, rej) => { hungGets.push(rej); });
	const depsFor = (mode: "on" | "observe"): ReportsDeps => ({
		state: emptyReports(), mode, items: [item(T0, "logs", "journal error on lab-a", "lab-a")], windows: [], ledger: undefined, status: {}, get: hungGet, post: hung.post,
		vms: async () => VMS, since: T0 - 60 * MIN, answers: new Map(), askTriage: async () => null, notifyMac: () => {}, log: () => {}, save: () => {},
	});
	const logs: string[] = [];
	const runner = createReportsRunner<ReportsState>(withTimeLimit, (m) => logs.push(m), MAX);
	let calls = 0;
	const step = (mode: "on" | "observe") => () => { calls++; return reportsTick(depsFor(mode), T0); };
	// One "on" triage tick: the reports step, then the pick (stood in for by the clock read after it).
	const t0 = Date.now();
	const got = await runner.run(step("on"));
	const pickAfter = Date.now() - t0;
	check("I3: with a hung broker the 'on' tick's reports step gives up at its deadline: the triage pick follows within the deadline (+ slack), the whole feed is triaged (undefined), logged",
		got === undefined && pickAfter < MAX + 400 && runner.busy() && logs.some((m) => /took over/.test(m)), JSON.stringify({ pickAfter, logs }));
	const t1 = Date.now();
	const second = await runner.run(step("on"));
	check("I3: the next tick, while that step still runs, starts no second step and does not wait (busy flag)",
		second === undefined && Date.now() - t1 < 50 && calls === 1 && logs.some((m) => /still running; skipped/.test(m)), JSON.stringify({ calls, logs }));
	// The hung reads fail at last (each later read too): the step finishes on its own.
	for (let k = 0; k < 100 && runner.busy(); k++) { for (const r of hungGets.splice(0)) r(new Error("broker gone")); await new Promise((r) => setTimeout(r, 10)); }
	check("I3: once the hung step ends (in the background) the runner is free again", !runner.busy());
	// observe: start() returns at once (the step is never awaited), whatever the broker does.
	const obs = createReportsRunner<ReportsState>(withTimeLimit, (m) => logs.push(m), MAX);
	const t2 = Date.now();
	obs.start(step("observe"));
	check("I3: in observe the step starts after the submission and is not awaited (start() returns at once)", Date.now() - t2 < 20 && obs.busy(), String(Date.now() - t2));
	await new Promise((r) => setTimeout(r, MAX + 50));
	check("I3: in observe an overrun of the deadline is logged (not cut short: still running)", obs.busy() && logs.some((m) => /\(observe\) took over/.test(m)), JSON.stringify(logs));
	for (let k = 0; k < 100 && obs.busy(); k++) { for (const r of hungGets.splice(0)) r(new Error("broker gone")); await new Promise((r) => setTimeout(r, 10)); }
	// A step that fails only after its deadline: the overrun and then the failure are both logged.
	const late: string[] = [];
	const lr = createReportsRunner<number>(withTimeLimit, (m) => late.push(m), 50);
	await lr.run(() => new Promise<number>((_r, rej) => setTimeout(() => rej(new Error("late boom")), 120)));
	await new Promise((r) => setTimeout(r, 150));
	check("I3: a step that fails after its deadline is logged twice (overrun, then the failure)", late.length === 2 && /took over/.test(late[0]) && /failed after its deadline: late boom/.test(late[1]), JSON.stringify(late));
	// A step that fails at once: logged as a failure, the runner is free for the next tick.
	const ff: string[] = [];
	const fr = createReportsRunner<number>(withTimeLimit, (m) => ff.push(m), MAX);
	const fv = await fr.run(() => Promise.reject(new Error("state unreadable")));
	check("I3: a failing step gives undefined (whole feed triaged), logged as failed, runner free", fv === undefined && !fr.busy() && /step failed, every alert is triaged this tick: state unreadable/.test(ff[0] ?? ""), JSON.stringify(ff));
}

console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
