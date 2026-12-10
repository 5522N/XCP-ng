// compactor-test.ts: unit tests for the idle compactor (src/compactor.ts; Wave 1 speed plan task 2): compaction of the
// owner's idle conversations in the background slot, so a compaction no longer lands on an owner question.
// A fake host stands in for the Harness (a list of conversations and a compact() the test settles by hand); the real
// scheduler (src/scheduler.ts) gives the idle signal, with an injected clock. No model, no store, no broker, no Docker.
// Run: node projects/management-agent/agent/tests/compactor-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScheduler } from "../src/scheduler.ts";
import { IDLE_COMPACT_DEFAULTS, contextTokens, createIdleCompactor, idleCompactEnabled, idleCompactLine, isIdleCompactName, pickIdleCandidate, startIdleCompactor, type IdleCandidate } from "../src/compactor.ts";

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
check("defaults: threshold 12,000 tokens, idle 120 s, not used for 10 minutes", IDLE_COMPACT_DEFAULTS.thresholdTokens === 12_000 && IDLE_COMPACT_DEFAULTS.idleMs === 120_000 && IDLE_COMPACT_DEFAULTS.recentMs === 10 * MIN);
check("switch: unset, empty and 1 mean on; 0 means off", idleCompactEnabled(undefined) && idleCompactEnabled("") && idleCompactEnabled("1") && !idleCompactEnabled("0"));
let threw = false; try { idleCompactEnabled("yes"); } catch { threw = true; }
check("switch: anything else stops the agent at start", threw);
check("start line: on, with threshold and idle values", /idle compaction: on.*12000 tokens.*120 s.*10 min/.test(idleCompactLine(true, IDLE_COMPACT_DEFAULTS)), idleCompactLine(true, IDLE_COMPACT_DEFAULTS));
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

rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
