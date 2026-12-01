// duties-test.ts: unit tests for the standing duties' own logic (src/duties.ts), with no broker, no model, no host and
// no durable store. Run: node projects/management-agent/agent/tests/duties-test.ts   (PASS/FAIL per check; exit 1 on a failure)
// The broker is faked by replacing global fetch, so each duty's check() sees exactly the reply a test gives it.
// duties.ts reads the container's SITE_* environment at import (src/site.ts), so made-up documentation values are set
// first and the module is imported afterwards (a static import would run before these lines).
for (const [k, v] of Object.entries({ SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.11", SITE_AGW: "192.0.2.12", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" }))
	process.env[k] ??= v;
const { DUTIES, feedText } = await import("../src/duties.ts");

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
/** The durable runtime hands a duty its previous state deep-frozen (pi-durable cached-storage freeze()). */
const deepFreeze = <T>(o: T): T => { if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
/** Fake broker: GET /v1/<verb> answers with replies[verb]. */
let replies: Record<string, unknown> = {};
globalThis.fetch = (async (url: string) => {
	const verb = String(url).replace(/^.*\/v1\//, "");
	return Object.hasOwn(replies, verb) ? new Response(JSON.stringify(replies[verb]), { status: 200 }) : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
}) as unknown as typeof fetch;
// startedAt an hour ago: the agent is not in its first minutes after a start (REVIEW-3), unless a test says otherwise.
const deps: any = { broker: { url: "http://broker.invalid", token: "t" }, ollamaUrl: "http://llm.invalid/v1", modelId: "m", dbFile: "/nonexistent", statSize: () => undefined, logAlerts: false, log: () => {}, startedAt: Date.now() - 3600_000 };

// F03: the feed-text choke point (every event text and status summary goes through feedText before the commit).
check("F03: feedText shows controls as visible escapes and makes one line; ordinary text unchanged",
	feedText("a\x1b[2Kb\nfake item\u009b") === "a\\x1b[2Kb fake item\\x9b" && feedText("host health: 12/12 checks pass") === "host health: 12/12 checks pass", feedText("a\x1b[2Kb\nfake item\u009b"));
check("F03: feedText still redacts secret shapes", feedText("XO_TOKEN=abcdefgh1234") === "XO_TOKEN=[REDACTED]", feedText("XO_TOKEN=abcdefgh1234"));

// E008: the autopilot duty reports "not running" once when it starts and once when it ends, not on every 2-minute run.
{
	const ap = DUTIES.autopilot;
	replies = { autopilot: { running: false } };
	const a1 = await ap.check(null, deps);
	const a2 = await ap.check(deepFreeze(structuredClone(a1.state)), deps);
	replies = { autopilot: { running: true, enabled: true, recent: [], breaker: {}, halted_waiting: {}, liveness: {} } };
	const a3 = await ap.check(deepFreeze(structuredClone(a2.state)), deps);
	const a4 = await ap.check(deepFreeze(structuredClone(a3.state)), deps);
	check("E008: autopilot not running: one alert when it starts, none on the next run",
		a1.events.length === 1 && a1.events[0].level === "alert" && !a1.ok && a2.events.length === 0 && !a2.ok, JSON.stringify([a1.events, a2.events]));
	check("E008: autopilot running again: one 'recovered' event, then quiet",
		a3.events.length === 1 && a3.events[0].level === "recovered" && /autopilot/.test(a3.events[0].text) && a3.ok && a4.events.length === 0, JSON.stringify([a3.events, a4.events]));
}

// E052: a guard switched off makes the duty not ok with one alert (and one recovery), and a scope's mode change is
// reported. Before, only the summary said OFF and the status row stayed green.
{
	const gd = DUTIES.guard;
	const g = (enabled: boolean, sandboxes = "observe", others = "observe") => ({ guard: { config: { enabled, sandboxes, others }, errors: 0, findings: [], contained: [] } });
	replies = g(true);
	const g1 = await gd.check(null, deps);
	replies = g(false);
	const g2 = await gd.check(deepFreeze(structuredClone(g1.state)), deps);
	const g3 = await gd.check(deepFreeze(structuredClone(g2.state)), deps);
	replies = g(true, "act");
	const g4 = await gd.check(deepFreeze(structuredClone(g3.state)), deps);
	const g5 = await gd.check(deepFreeze(structuredClone(g4.state)), deps);
	check("E052: guard on is ok and quiet", g1.ok && g1.events.length === 0, JSON.stringify(g1));
	check("E052: guard switched off: not ok, one alert, then no repeat", !g2.ok && g2.events.length === 1 && g2.events[0].level === "alert" && /OFF/.test(g2.events[0].text) && !g3.ok && g3.events.length === 0, JSON.stringify([g2, g3.events]));
	check("E052: guard on again: ok, a recovery, and the sandboxes' mode change reported once",
		g4.ok && g4.events.some((e) => e.level === "recovered") && g4.events.some((e) => /sandboxes.*observe.*act/.test(e.text)) && g5.events.length === 0, JSON.stringify([g4.events, g5.events]));
}

// E053: a duty whose task ended is created again at start-up, and the 'self' duty flags a sibling duty whose next run
// is more than one interval in the past.
{
	const { createDuties, overdueDuties } = await import("../src/duties.ts");
	const names = Object.keys(DUTIES);
	const byDuty: Record<string, number> = Object.fromEntries(names.map((n, i) => [n, i + 1]));
	delete byDuty[names[1]]; // never created
	const records: Record<number, any> = Object.fromEntries(names.map((n, i) => [i + 1, { id: i + 1, state: { status: "sleeping" } }]));
	records[byDuty.health] = { id: byDuty.health, state: { status: "terminal", outcome: { status: "aborted" } } };
	delete records[byDuty.storage]; // record gone
	const created: string[] = [];
	const doc = { byDuty: { ...byDuty } };
	const harness = {
		snapshot: async () => deepFreeze(structuredClone(doc)),
		getTask: async (id: number) => records[id],
		commit: async (fn: any) => fn({ createTask: async (_t: any, input: any) => { created.push(input.duty); return 100 + created.length; }, doc: async () => doc }),
	};
	const D = createDuties(deps, () => {});
	await D.ensure(harness, 1, {});
	check("E053: ensure() creates missing duties and re-creates ended or vanished ones, and leaves live ones alone",
		JSON.stringify(created.sort()) === JSON.stringify([names[1], "health", "storage"].sort()) && doc.byDuty.health > 100, JSON.stringify({ created, byDuty: doc.byDuty }));
	const now = Date.parse("2026-12-01T12:00:00Z");
	const st = (next: string) => ({ last: "x", ok: true, summary: "", next });
	const od = overdueDuties({ health: st("2026-12-01T11:40:00Z"), storage: st("2026-12-01T11:30:00Z"), backups: st("2026-12-01T07:00:00Z"), patching: st("2026-11-29T09:00:00Z"), self: st("2026-12-01T13:00:00Z") }, now);
	check("E053: overdueDuties flags only duties more than one interval late (health 20 min late with a 15 min interval, patching 51 h late on a daily one)",
		JSON.stringify(od) === JSON.stringify(["health", "patching"]), JSON.stringify(od));

	// The 'self' duty's run phase, driven with a fake runtime: the feed's status table says 'health' is long overdue.
	const taskDef: any = (D.extension as any).tasks?.[0]?.definition;
	const nowIso = (ms: number) => new Date(Date.now() + ms).toISOString();
	const feed: any = { items: [], status: { health: { last: "x", ok: true, summary: "", next: nowIso(-2 * 3600_000) }, self: { last: "x", ok: true, summary: "", next: nowIso(-60_000) } } };
	let committed: any = null;
	const runtime = { snapshot: async () => deepFreeze(structuredClone(feed)), commit: async (fn: any) => { committed = await fn({ doc: async () => feed }); } };
	replies = { ping: { ok: true }, models: { data: [{ id: "m" }] } };
	await taskDef.phases.run({ input: { duty: "self" }, state: { checkpoint: deepFreeze({ phase: "run", state: { down: [], overdue: [] } }) } }, runtime, {});
	const selfStatus = feed.status.self;
	check("E053: the 'self' duty is not ok and alerts once when a sibling duty is overdue",
		!!taskDef && selfStatus.ok === false && /OVERDUE: health/.test(selfStatus.summary) && feed.items.some((i: any) => i.level === "alert" && /duty health is overdue/.test(i.text))
		&& JSON.stringify(committed?.checkpoint?.state?.overdue) === JSON.stringify(["health"]), JSON.stringify({ selfStatus, items: feed.items, cp: committed?.checkpoint }));

	// REVIEW-3: right after an agent (re)start, siblings that fell due during the downtime may not have committed their
	// new `next` yet when 'self' reads the table: no verdict (and no alert) in the first 10 minutes after start.
	const fresh = createDuties({ ...deps, startedAt: Date.now() - 60_000 }, () => {});
	const freshDef: any = (fresh.extension as any).tasks?.[0]?.definition;
	const feed2: any = { items: [], status: structuredClone(feed.status) };
	feed2.status.self = { last: "x", ok: true, summary: "", next: nowIso(-60_000) };
	let committed2: any = null;
	const runtime2 = { snapshot: async () => deepFreeze(structuredClone(feed2)), commit: async (fn: any) => { committed2 = await fn({ doc: async () => feed2 }); } };
	await freshDef.phases.run({ input: { duty: "self" }, state: { checkpoint: deepFreeze({ phase: "run", state: { down: [], overdue: [] } }) } }, runtime2, {});
	check("REVIEW-3 (E053): no overdue verdict in the first minutes after the agent started (no false alert at a restart)",
		feed2.status.self.ok === true && !/OVERDUE/.test(feed2.status.self.summary) && !feed2.items.some((i: any) => /overdue/.test(i.text)) && JSON.stringify(committed2?.checkpoint?.state?.overdue) === "[]",
		JSON.stringify({ s: feed2.status.self, items: feed2.items }));
}

// E009: the log sweep is scheduled from the START of its run, so a slow sweep does not eat the 5 minutes of overlap
// between its 65-minute windows; other duties keep "every N after the run ended".
{
	const { nextAfter } = await import("../src/duties.ts");
	const t0 = Date.parse("2026-12-01T10:00:00Z"), M = 60_000;
	check("E009: log sweep that took 9 min is next due 60 min after it started; one that overran its hour falls back to 60 min after the end; health unchanged",
		typeof nextAfter === "function" && nextAfter(DUTIES.logs, t0, t0 + 9 * M) === t0 + 60 * M && nextAfter(DUTIES.logs, t0, t0 + 61 * M) === t0 + 121 * M && nextAfter(DUTIES.health, t0, t0 + 2 * M) === t0 + 17 * M,
		typeof nextAfter === "function" ? String([nextAfter(DUTIES.logs, t0, t0 + 9 * M) - t0, nextAfter(DUTIES.health, t0, t0 + 2 * M) - t0]) : "no nextAfter");
}

// H13 (guard E103/E027): the guard duty alerts on the guard's own trouble that it reported only in its status: a state
// file it cannot save, an unreadable guard.json, a state file found unreadable at start, and a guard whose rules stopped
// running (last_tick does not move across two duty runs while it is on). One alert each, one "resolved" each.
{
	const gd = DUTIES.guard;
	const base = (extra: any = {}) => ({ guard: { config: { enabled: true, sandboxes: "observe", others: "observe" }, errors: 0, findings: [], contained: [], ...extra } });
	const seq = async (replyList: any[]) => { const out: any[] = []; let st: any = null; for (const r of replyList) { replies = r; const x = await gd.check(st === null ? null : deepFreeze(structuredClone(st)), deps); out.push(x); st = x.state; } return out; };
	const t = (m: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + m * 60_000).toISOString();
	const s = await seq([base({ last_tick: t(0) }), base({ last_tick: t(2), save_error: "EACCES: permission denied" }), base({ last_tick: t(4), save_error: "EACCES: permission denied" }), base({ last_tick: t(6) })]);
	check("H13: a state file the guard cannot save: not ok, one alert, no repeat, one 'resolved' when it saves again",
		s[0].ok && !s[1].ok && s[1].events.length === 1 && s[1].events[0].level === "alert" && /cannot save/.test(s[1].events[0].text) && /EACCES/.test(s[1].summary)
		&& s[2].events.length === 0 && s[3].ok && s[3].events.length === 1 && s[3].events[0].level === "recovered", JSON.stringify(s.map((x) => [x.ok, x.events, x.summary])));
	const c = await seq([base({ last_tick: t(0), config_error: "Unexpected token" }), base({ last_tick: t(2), state_lost: t(-5) })]);
	check("H13: an unreadable guard.json and a state file lost at start each give one alert",
		!c[0].ok && c[0].events.some((e: any) => e.level === "alert" && /guard\.json/.test(e.text)) && !c[1].ok && c[1].events.some((e: any) => e.level === "alert" && /state file was unreadable/.test(e.text))
		&& c[1].events.some((e: any) => e.level === "recovered" && /guard\.json/.test(e.text)), JSON.stringify(c.map((x) => x.events)));
	const st = await seq([base({ last_tick: t(0) }), base({ last_tick: t(0) }), base({ last_tick: t(0) }), base({ last_tick: t(0) }), base({ last_tick: t(8) })]);
	check("H13: rules that stop running (last_tick unchanged on two later runs) give one alert, and one 'resolved' when it moves",
		st[0].ok && st[1].ok && !st[2].ok && st[2].events.length === 1 && /has not run its checks/.test(st[2].events[0].text) && st[3].events.length === 0 && st[4].ok && st[4].events.length === 1 && st[4].events[0].level === "recovered",
		JSON.stringify(st.map((x) => [x.ok, x.events])));
	const old = await seq([base(), base(), base(), base()]);
	check("H13: a broker without last_tick (older code) gives no staleness alert", old.every((x) => x.ok && !x.events.length), JSON.stringify(old.map((x) => x.events)));
	const off = (await seq([base({ last_tick: t(0) }), { guard: { ...base({ last_tick: t(0) }).guard, config: { enabled: false, sandboxes: "observe", others: "observe" } } }, { guard: { ...base({ last_tick: t(0) }).guard, config: { enabled: false, sandboxes: "observe", others: "observe" } } }, { guard: { ...base({ last_tick: t(0) }).guard, config: { enabled: false, sandboxes: "observe", others: "observe" } } }]));
	check("H13: a guard switched off (its ticks stop on purpose) gives no staleness alert", !off.some((x) => x.events.some((e: any) => /has not run its checks/.test(e.text))), JSON.stringify(off.map((x) => x.events)));
}

// H14 (guard E016): the sources that failed in the guard's last tick are shown in the duty's summary (the alert itself
// still comes from errors >= 4, as before), so a partial outage is visible before that.
{
	replies = { guard: { config: { enabled: true, sandboxes: "observe", others: "observe" }, errors: 1, findings: [], contained: [], last_tick: "2026-12-01T10:00:00.000Z", source_errors: ["agent-gw: ssh timed out"] } };
	const x = await DUTIES.guard.check(null, deps);
	check("H14: the guard duty's summary names the sources that failed in the last tick, without a new alert", /sources failing: agent-gw: ssh timed out/.test(x.summary) && x.ok && !x.events.length, JSON.stringify(x));
}

// H15 (autopilot E085): a VM whose failed monthly patch the autopilot has since retried successfully (an rb_patch plan
// "done", created in the month of the patch log) is no longer reported as failed for the rest of the month.
{
	const ps = { overdue: false, launch_agent_loaded: true, last_month_done: "2026-11", next_run_day: "2026-12-09", latest_log: "logs/patch-2026-12.log",
		latest_log_summary: ["=== 2026-12-09 03:30:00 patch-monthly start", "=== 2026-12-09 04:40:00 done. ok: lab-c (rebooted); failed: lab-a: dnf exit 1; lab-b: x.service failed after the update; waiting on Arch news review: none; manual: none"] };
	const rb = (vm: string, status: string, created: string) => ({ id: "p-" + vm, verb: "rb_patch", status, created, resolved: { vm, script: "patch-linux.sh" } });
	// The duty asks for done plans only (the broker lists the newest 50 of a status); the failed plan here checks the
	// duty's own filter as well.
	replies = { "patch-status": ps, "plans?status=done": [rb("lab-a", "done", "2026-12-10T03:00:00.000Z"), rb("lab-b", "failed", "2026-12-10T03:05:00.000Z"), rb("lab-b", "done", "2026-11-12T03:05:00.000Z")] };
	const x = await DUTIES.patching.check(null, deps);
	check("H15: a VM retried successfully this month is not reported as failed; one retried in another month or failed again still is",
		!x.ok && x.summary.includes("last run failed on: lab-b: x.service failed after the update") && !/failed on: lab-a/.test(x.summary) && /retried successfully: lab-a/.test(x.summary), x.summary);
	replies = { "patch-status": ps, "plans?status=done": [rb("lab-a", "done", "2026-12-10T03:00:00.000Z"), rb("lab-b", "done", "2026-12-10T03:05:00.000Z")] };
	const y = await DUTIES.patching.check(deepFreeze(structuredClone(x.state)), deps);
	check("H15: when every failed VM was retried successfully the duty is ok and reports the failure as cleared", y.ok && y.events.some((e: any) => e.level === "recovered" && /lab-b/.test(e.text)), JSON.stringify(y));
	replies = { "patch-status": ps };
	const z = await DUTIES.patching.check(null, deps);
	check("H15: when the plans cannot be read the failure is reported as before (the first failure, as the old pattern reads it)", z.summary === "last run failed on: lab-a: dnf exit 1", z.summary);
}

// H16 (agent-main E060): feed items are stamped inside the commit, so the feed's order (commit order) and its stamps
// agree; they were stamped before the duty awaited its notifications and the commit, so a slower duty could commit an
// earlier stamp after a later one (the triage cursor had to work around that).
{
	const { createDuties } = await import("../src/duties.ts");
	(DUTIES as any).h16test = { title: "h16 test", every: 60_000, quiet: true, check: async () => ({ ok: true, summary: "s", state: {}, events: [{ level: "info", text: "x" }] }) };
	try {
		const def: any = (createDuties(deps, () => {}).extension as any).tasks?.[0]?.definition;
		const feed: any = { items: [], status: {} };
		let commitAt = 0;
		const runtime = { snapshot: async () => feed, commit: async (fn: any) => { await new Promise((r) => setTimeout(r, 40)); commitAt = Date.now(); return fn({ doc: async () => feed }); } };
		await def.phases.run({ input: { duty: "h16test" }, state: { checkpoint: deepFreeze({ phase: "run", state: null }) } }, runtime, {});
		const at = Date.parse(feed.items[0]?.at ?? "");
		check("H16: a feed item carries the time of its commit, not a time taken before the commit was awaited", at >= commitAt, `item ${feed.items[0]?.at}, commit ${new Date(commitAt).toISOString()}`);
	} finally { delete (DUTIES as any).h16test; }
}

// H10 (E002): a duty's macOS notification is titled with the event's own level; an "info" event was titled "recovered".
{
	const { createDuties } = await import("../src/duties.ts");
	const notes: any[] = [];
	const savedFetch = globalThis.fetch;
	globalThis.fetch = (async (url: string, init: any) => {
		if (String(url).endsWith("/v1/notify")) { notes.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); }
		return savedFetch(url as any, init);
	}) as unknown as typeof fetch;
	// A throw-away duty that is not quiet and reports one event of each level (removed again below).
	(DUTIES as any).h10test = { title: "h10 test", every: 60_000, check: async () => ({ ok: true, summary: "s", state: {}, events: [{ level: "info", text: "an info" }, { level: "alert", text: "an alert" }, { level: "recovered", text: "a recovery" }] }) };
	try {
		const def: any = (createDuties(deps, () => {}).extension as any).tasks?.[0]?.definition;
		const feed: any = { items: [], status: {} };
		await def.phases.run({ input: { duty: "h10test" }, state: { checkpoint: deepFreeze({ phase: "run", state: null }) } }, { snapshot: async () => feed, commit: async (fn: any) => fn({ doc: async () => feed }) }, {});
		check("H10: notification titles follow the event level (info, alert, recovered)",
			JSON.stringify(notes.map((n) => n.title)) === JSON.stringify(["vmh000 · info", "vmh000 · alert", "vmh000 · recovered"]), JSON.stringify(notes));
	} finally { delete (DUTIES as any).h10test; globalThis.fetch = savedFetch; }
}

console.log(fails ? `RESULT ${fails} FAILED` : "RESULT all passed");
process.exit(fails ? 1 : 0);
