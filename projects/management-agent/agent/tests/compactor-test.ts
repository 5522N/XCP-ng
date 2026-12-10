// compactor-test.ts: unit tests for the idle compactor (src/compactor.ts; Wave 1 speed plan task 2): compaction of the
// owner's idle conversations in the background slot, so a compaction no longer lands on an owner question.
// A fake host stands in for the Harness (a list of conversations and a compact() the test settles by hand); the real
// scheduler (src/scheduler.ts) gives the idle signal, with an injected clock. No model, no store, no broker, no Docker.
// Run: node projects/management-agent/agent/tests/compactor-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScheduler } from "../src/scheduler.ts";
import { IDLE_COMPACT_DEFAULTS, contextTokens, createIdleCompactor, idleCompactEnabled, idleCompactLine, isIdleCompactName, pickIdleCandidate, resolveIdleCompact, startIdleCompactor, withTimeLimit, type IdleCandidate, type IdleListing } from "../src/compactor.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

const dir = mkdtempSync(join(tmpdir(), "compactor-test-"));
let clock = 10_000_000;
const now = () => clock;
const MIN = 60_000;
const opts = { thresholdTokens: 12_000, idleMs: 120_000, now };

/** A fake host: `list` is what conversations() returns; compact() records the id and waits until the test settles it. */
function fakeHost(list: IdleCandidate[]) {
	const calls: string[] = [];
	let finish: ((v?: { compacted: boolean }) => void) | undefined;
	let failNext = false;
	const host = {
		list,
		busy: false,
		conversations: async () => host.list,
		ownerBusy: () => host.busy,
		compact: (id: string) => {
			calls.push(id);
			if (failNext) { failNext = false; return Promise.reject(new Error("summary failed")); }
			return new Promise<{ compacted: boolean } | void>((r) => { finish = r; });
		},
	};
	return { host, calls, done: (v: { compacted: boolean } = { compacted: true }) => { finish?.(v); finish = undefined; }, failNext: () => { failNext = true; } };
}
const conv = (id: string, name: string, contextTokens: number, unusedMin: number, extra: Partial<IdleCandidate> = {}): IdleCandidate =>
	({ id, name, contextTokens, lastUsedAt: clock - unusedMin * MIN, ...extra });

// --- defaults and switches ---------------------------------------------------------------------------------------------
check("defaults (fix round 1): threshold 32,768 tokens, idle 300 s, not used for 10 minutes, wait 10 minutes", IDLE_COMPACT_DEFAULTS.thresholdTokens === 32_768 && IDLE_COMPACT_DEFAULTS.idleMs === 300_000 && IDLE_COMPACT_DEFAULTS.recentMs === 10 * MIN && IDLE_COMPACT_DEFAULTS.waitMs === 10 * MIN);
{
	const d = resolveIdleCompact({}, 20_000);
	check("settings: unset gives the defaults, nothing raised", d.thresholdTokens === 32_768 && d.idleMs === 300_000 && d.raisedFrom === undefined, JSON.stringify(d));
	const e = resolveIdleCompact({ threshold: "40000", idleS: "600" }, 20_000);
	check("settings: configured values are used", e.thresholdTokens === 40_000 && e.idleMs === 600_000 && e.raisedFrom === undefined, JSON.stringify(e));
	const r = resolveIdleCompact({ threshold: "12000" }, 20_000);
	check("settings: a threshold below keep-recent + 4096 is raised to it and says from what", r.thresholdTokens === 24_096 && r.raisedFrom === 12_000, JSON.stringify(r));
	check("settings: the floor follows the resolved keep-recent, not a constant", resolveIdleCompact({}, 30_000).thresholdTokens === 34_096 && resolveIdleCompact({ threshold: "24096" }, 20_000).raisedFrom === undefined);
	check("start line: a raised threshold is named in the start-up line", /above 24096 tokens \(raised from the configured 12000/.test(idleCompactLine(true, { ...r, recentMs: 10 * MIN })), idleCompactLine(true, r));
	const bad = (raw: { threshold?: string; idleS?: string }) => { try { resolveIdleCompact(raw, 20_000); return false; } catch { return true; } };
	check("settings: refuses a non-integer threshold or idle period, and an idle period outside 30 s to 1 day", bad({ threshold: "3e4" }) && bad({ threshold: "-1" }) && bad({ idleS: "1.5" }) && bad({ idleS: "29" }) && bad({ idleS: "86401" }) && !bad({ idleS: "30" }) && !bad({ idleS: "86400" }));
}
{
	let threwT = false, msg = "";
	let resolveLate!: (v: string) => void;
	const late = new Promise<string>((r) => { resolveLate = r; });
	try { await withTimeLimit(late, 20, "compaction task 7"); } catch (e: any) { threwT = true; msg = e.message; }
	check("time limit: a wait past the limit rejects with one line naming what", threwT && /compaction task 7 did not end within .* left running/.test(msg), msg);
	resolveLate("x");
	check("time limit: a result within the limit is passed through", (await withTimeLimit(Promise.resolve(5), 1000, "x")) === 5);
	let unhandled = false; const onU = () => { unhandled = true; }; process.on("unhandledRejection", onU);
	try { await withTimeLimit(new Promise((_, rej) => setTimeout(() => rej(new Error("late")), 40)), 10, "y"); } catch { /* expected */ }
	await new Promise((r) => setTimeout(r, 60));
	process.off("unhandledRejection", onU);
	check("time limit: the abandoned wait's later failure is not an unhandled rejection", !unhandled);
}
check("switch: unset, empty and 1 mean on; 0 means off", idleCompactEnabled(undefined) && idleCompactEnabled("") && idleCompactEnabled("1") && !idleCompactEnabled("0"));
let threw = false; try { idleCompactEnabled("yes"); } catch { threw = true; }
check("switch: anything else stops the agent at start", threw);
check("start line: on, with threshold and idle values", /idle compaction: on.*32768 tokens.*300 s.*10 min/.test(idleCompactLine(true, IDLE_COMPACT_DEFAULTS)), idleCompactLine(true, IDLE_COMPACT_DEFAULTS));
check("start line: off names the switch", /idle compaction: off \(AGENT_IDLE_COMPACT=0\)/.test(idleCompactLine(false, IDLE_COMPACT_DEFAULTS)));

// --- names (R-e): only the owner's conversations ----------------------------------------------------------------------
check("names: ops and named owner conversations are candidates", isIdleCompactName("ops") && isIdleCompactName("claude-code") && isIdleCompactName("lab-1"));
check("names: triage, incident-* and the duties' watch conversation never are", !isIdleCompactName("triage") && !isIdleCompactName("incident-3") && !isIdleCompactName("watch"));

// --- context size --------------------------------------------------------------------------------------------------------
{
	const big = { role: "user", content: [{ type: "text", text: "x".repeat(40_000) }], timestamp: 1 };
	const t = contextTokens([big] as any);
	check("context size: estimated from the messages (40,000 characters is about 10,000 tokens)", t > 8_000 && t < 12_000, String(t));
	check("context size: an empty context is 0", contextTokens([]) === 0);
}

// --- choosing ------------------------------------------------------------------------------------------------------------
{
	const list = [conv("1", "ops", 15_000, 30), conv("2", "lab-1", 30_000, 20), conv("3", "lab-2", 11_000, 60), conv("4", "lab-3", 25_000, 40)];
	check("pick: the largest idle conversation above the threshold", pickIdleCandidate(list, { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock)?.id === "2");
	check("pick: none above the threshold gives nothing", pickIdleCandidate([conv("3", "lab-2", 11_000, 60)], { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock) === undefined);
	const recent = [conv("2", "lab-1", 30_000, 9), conv("1", "ops", 15_000, 30)];
	check("pick: never a conversation used in the last 10 minutes (the smaller idle one instead)", pickIdleCandidate(recent, { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock)?.id === "1");
	check("pick: exactly 10 minutes unused counts as idle", pickIdleCandidate([conv("2", "lab-1", 30_000, 10)], { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock)?.id === "2");
	const named = [conv("5", "watch", 60_000, 60), conv("6", "triage", 60_000, 60), conv("7", "incident-9", 60_000, 60), conv("1", "ops", 15_000, 30)];
	check("pick: watch, triage and incident-* are skipped even when larger", pickIdleCandidate(named, { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock)?.id === "1");
	const compacted = [conv("2", "lab-1", 30_000, 20, { lastCompactedAt: clock - 15 * MIN }), conv("1", "ops", 15_000, 30)];
	check("pick: a conversation compacted after its last use is not compacted again", pickIdleCandidate(compacted, { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock)?.id === "1");
	const attempts = new Map([["2", clock - 5 * MIN]]);
	check("pick: one already attempted since its last use is skipped (nothing to compact stays nothing)", pickIdleCandidate([conv("2", "lab-1", 30_000, 20)], { ...IDLE_COMPACT_DEFAULTS, ...opts }, attempts, clock) === undefined);
	const used = new Map([["2", clock - 30 * MIN]]);
	check("pick: used again after the attempt, it is a candidate again", pickIdleCandidate([conv("2", "lab-1", 30_000, 20)], { ...IDLE_COMPACT_DEFAULTS, ...opts }, used, clock)?.id === "2");
	check("pick: an unknown last use is never a candidate", pickIdleCandidate([{ id: "2", name: "lab-1", contextTokens: 30_000, lastUsedAt: Number.NaN }], { ...IDLE_COMPACT_DEFAULTS, ...opts }, new Map(), clock) === undefined);
}

// --- the loop: idle gate, one at a time ---------------------------------------------------------------------------------
{
	const s = createScheduler({ now, callsLog: join(dir, "c1.jsonl") });
	const f = fakeHost([conv("1", "ops", 15_000, 30), conv("2", "lab-1", 30_000, 20)]);
	const logs: string[] = [];
	const c = createIdleCompactor(f.host, s, { ...opts, log: (m) => logs.push(m) });
	await c.tick();
	check("gate: nothing in the first idle period after start (a fresh start waits the full period)", f.calls.length === 0);
	clock += 121_000;
	// an owner call waits or runs: nothing
	let release!: () => void;
	const owner = s.run("owner", () => new Promise<void>((r) => { release = r; }));
	await settle();
	await c.tick();
	check("gate: does nothing while an owner call runs", f.calls.length === 0, f.calls.join());
	let releaseT!: () => void;
	const tri = s.run("triage", () => new Promise<void>((r) => { releaseT = r; }));
	await settle();
	release(); await owner; await settle();
	await c.tick();
	check("gate: does nothing while a triage call runs (the owner's just ended)", f.calls.length === 0, f.calls.join());
	releaseT(); await tri;
	clock += 119_000;
	await c.tick();
	check("gate: does nothing until 120 s after the last owner or triage call", f.calls.length === 0, f.calls.join());
	// background work does not count against idleness
	let releaseB!: () => void;
	const bg = s.run("background", () => new Promise<void>((r) => { releaseB = r; }));
	await settle();
	clock += 2_000;
	f.host.busy = true;
	await c.tick();
	check("gate: an owner submission still open (e.g. inside a tool call) holds it back too", f.calls.length === 0);
	f.host.busy = false;
	// a tick that starts a compaction resolves only when it has ended: not awaited until the test ends it
	const t1 = c.tick(); await settle();
	check("loop: once idle, it compacts the largest idle conversation", f.calls.join() === "2", f.calls.join());
	releaseB(); await bg;
	await c.tick(); await c.tick();
	check("loop: one compaction at a time (no second start while the first runs)", f.calls.join() === "2", f.calls.join());
	f.done({ compacted: true }); await t1;
	const t2 = c.tick(); await settle();
	check("loop: then the next one", f.calls.join() === "2,1", f.calls.join());
	f.done({ compacted: false }); await t2;
	check("loop: one log line per start and per end, nothing-to-compact named", logs.some((l) => /started: lab-1 \(30000 tokens/.test(l)) && logs.some((l) => /ops: nothing to compact/.test(l)), JSON.stringify(logs));
	await c.tick();
	check("loop: neither is compacted again until it is used again", f.calls.join() === "2,1", f.calls.join());
	clock += 30 * MIN;
	f.host.list = [conv("2", "lab-1", 31_000, 11)]; // used again 11 minutes ago, after the attempt 30 minutes ago
	const t3 = c.tick(); await settle();
	check("loop: used again since, it is compacted again", f.calls.join() === "2,1,2", f.calls.join());
	f.done(); await t3;
	f.failNext();
	f.host.list = [conv("1", "ops", 40_000, 10.5)];
	let thrown = false;
	try { await c.tick(); } catch { thrown = true; }
	check("loop: a failed compaction is logged and never thrown into the timer", !thrown && f.calls.join() === "2,1,2,1" && logs.some((l) => /ops: failed: summary failed/.test(l)), JSON.stringify(logs.slice(-2)));
	c.stop();
	f.host.list = [conv("4", "lab-3", 90_000, 600)];
	await c.tick();
	check("stop: no compaction after stop()", f.calls.join() === "2,1,2,1");
}
{
	const s = createScheduler({ now, callsLog: join(dir, "c2.jsonl") });
	const f = fakeHost([]);
	let threwList = false;
	const c = createIdleCompactor({ ...f.host, conversations: async () => { throw new Error("store"); } }, s, { ...opts, log: () => undefined });
	clock += 200_000;
	try { await c.tick(); } catch { threwList = true; }
	check("loop: a store read that fails is logged, never thrown", !threwList);
	const stop = startIdleCompactor(f.host, s, { ...opts, log: () => undefined });
	check("start: startIdleCompactor returns a stop function", typeof stop === "function");
	stop();
}

// --- fix round 1, I2: the context (the expensive read) only for conversations that pass every other rule ---------------
{
	const s = createScheduler({ now, callsLog: join(dir, "c3.jsonl") });
	clock += 400_000;
	const reads: string[] = [];
	const listing: IdleListing[] = [
		{ id: "1", name: "ops", lastUsedAt: clock - 30 * MIN },
		{ id: "2", name: "lab-1", lastUsedAt: clock - 2 * MIN },                         // used recently
		{ id: "3", name: "watch", lastUsedAt: clock - 60 * MIN },                        // not the owner's
		{ id: "4", name: "triage", lastUsedAt: clock - 60 * MIN },                       // not the owner's
		{ id: "5", name: "incident-4", lastUsedAt: clock - 60 * MIN },                   // not the owner's
		{ id: "6", name: "lab-2", lastUsedAt: clock - 60 * MIN, lastCompactedAt: clock - 30 * MIN }, // compacted since last use
		{ id: "7", name: "lab-3", lastUsedAt: Number.NaN },                              // unknown last use
	];
	const calls: string[] = [];
	let finish!: () => void;
	const host = {
		conversations: async () => listing,
		contextTokens: async (id: string) => { reads.push(id); return 50_000; },
		compact: (id: string) => { calls.push(id); return new Promise<void>((r) => { finish = r; }); },
	};
	const c = createIdleCompactor(host, s, { thresholdTokens: 32_768, idleMs: 300_000, now, log: () => undefined });
	const t = c.tick(); await settle();
	check("I2: the context is read only for the conversation that passed every other rule", reads.join() === "1", reads.join());
	check("I2: a recently used, non-owner, compacted-since-use or unknown-use conversation's context is never read", !["2", "3", "4", "5", "6", "7"].some((id) => reads.includes(id)));
	check("I2: and that conversation is compacted", calls.join() === "1", calls.join());
	finish(); await t;
	await c.tick();
	check("I2: once attempted, its context is not read again until it is used again", reads.join() === "1", reads.join());
	const throwing = createIdleCompactor({ ...host, conversations: async () => [{ id: "8", name: "lab-9", lastUsedAt: clock - 30 * MIN }], contextTokens: async () => { throw new Error("store"); } }, s, { thresholdTokens: 32_768, idleMs: 300_000, now, log: () => undefined });
	let threwC = false; try { await throwing.tick(); } catch { threwC = true; }
	check("I2: an unreadable context skips that conversation and never throws", !threwC && calls.join() === "1");
}

rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
