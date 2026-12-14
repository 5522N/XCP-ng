// scheduler-test.ts: unit tests for the model-call scheduler (src/scheduler.ts): one slot in front of the agent's local
// model, owner first, then triage, then background, FIFO within a class; per-call timing and token records.
// A fake ProviderStreams stands in for Ollama: each inner stream waits until the test finishes or fails it, so the
// order in which calls reach the "model" is exact. The clock is injected (a variable the test moves).
// No broker, no model, no host, no Docker. The calls log goes to a temporary directory.
// Run: node projects/management-agent/agent/tests/scheduler-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantMessageEventStream, type ProviderStreams } from "@earendil-works/pi-ai";
import { SUMMARISER_PROMPT_START, UNKNOWN_SESSION_MS, classForConversation, createConversationClassifier, createScheduler, isSummariserRequest, setSharedScheduler, type CallClass } from "../src/scheduler.ts";
import { clefAsk, ollamaJudge } from "../src/logsweep.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
/** Let promise chains and the wrapper's async set-up run (several turns of the event loop). */
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

const dir = mkdtempSync(join(tmpdir(), "sched-test-"));
let clock = 1_000_000;
const now = () => clock;
const logs: string[] = [];

const model: any = { id: "m", name: "m", api: "openai-completions", provider: "ollama", baseUrl: "http://192.0.2.1/v1", contextWindow: 65536, maxTokens: 8192 };
const usage = (input: number, cacheRead: number, output: number) => ({ input, output, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const message = (u: ReturnType<typeof usage>, stopReason = "stop"): any => ({ role: "assistant", content: [{ type: "text", text: "ok" }], api: "openai-completions", provider: "ollama", model: "m", usage: u, stopReason, timestamp: Date.now() });

/** The fake model: `started` lists the calls in the order they reached it; each can be finished, failed or ended bare. */
type Started = { sid: string; finish: (u?: ReturnType<typeof usage>) => void; fail: () => void; endBare: () => void };
function fakeModel(opts: { throwFor?: string } = {}) {
	const started: Started[] = [];
	const api: ProviderStreams = {
		stream: (m, c, o) => api.streamSimple(m, c, o as any),
		streamSimple: (_m, _c, o) => {
			const sid = String((o as any)?.sessionId ?? "");
			if (opts.throwFor && sid === opts.throwFor) throw new Error("inner set-up failed");
			const s = new AssistantMessageEventStream();
			started.push({
				sid,
				finish: (u = usage(100, 0, 10)) => { const msg = message(u); s.push({ type: "done", reason: "stop", message: msg } as any); s.end(); },
				fail: () => { const msg = message(usage(0, 0, 0), "error"); msg.errorMessage = "boom"; s.push({ type: "error", reason: "error", error: msg } as any); s.end(); },
				endBare: () => s.end(),
			});
			return s;
		},
	};
	return { api, started };
}
const sids = (st: Started[]) => st.map((s) => s.sid).join(",");
/** Class by session id prefix: "o…" owner, "t…" triage, "e…" explain (roadmap 3.6), "b…" background. */
const byPrefix = (o: any): CallClass => { const s = String(o?.sessionId ?? ""); return s.startsWith("t") ? "triage" : s.startsWith("e") ? "explain" : s.startsWith("b") ? "background" : "owner"; };

// --- Review Focus 1: an owner question arriving while a triage call runs starts as soon as that one call ends -------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, log: (m) => logs.push(m), callsLog: join(dir, "f1.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	const r1 = w.streamSimple(model, { messages: [] } as any, { sessionId: "t1" } as any).result();
	await settle();
	w.streamSimple(model, { messages: [] } as any, { sessionId: "t2" } as any);
	w.streamSimple(model, { messages: [] } as any, { sessionId: "t3" } as any);
	await settle();
	clock += 1000;
	const ro = w.streamSimple(model, { messages: [] } as any, { sessionId: "o1" } as any).result();
	await settle();
	check("focus 1: only the running triage call has started; owner and two triage calls wait", sids(f.started) === "t1", sids(f.started));
	check("focus 1: queue depth shows 1 owner and 2 triage waiting", JSON.stringify(sch.queueDepth()) === JSON.stringify({ owner: 1, triage: 2, explain: 0, background: 0 }), JSON.stringify(sch.queueDepth()));
	clock += 99_000;
	f.started[0].finish();
	await r1; await settle();
	check("focus 1: the owner call starts next, before the two queued triage calls", sids(f.started) === "t1,o1", sids(f.started));
	clock += 5000;
	f.started[1].finish();
	await ro; await settle();
	check("focus 1: then the triage calls in arrival order (FIFO within a class)", sids(f.started) === "t1,o1,t2", sids(f.started));
	f.started[2].finish(); await settle();
	check("focus 1: and the last triage call", sids(f.started) === "t1,o1,t2,t3", sids(f.started));
	f.started[3].finish(); await settle();
	const owner = sch.records().find((r) => r.cls === "owner");
	check("focus 1: the owner's wait is the running call's remainder only (99 s), recorded with its run time (5 s)", owner?.waitMs === 99_000 && owner?.runMs === 5000, JSON.stringify(owner));
}

// --- background never runs while owner or triage wait ---------------------------------------------------------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f2.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	w.streamSimple(model, { messages: [] } as any, { sessionId: "t1" } as any);
	await settle();
	w.streamSimple(model, { messages: [] } as any, { sessionId: "b1" } as any);
	await settle();
	w.streamSimple(model, { messages: [] } as any, { sessionId: "t2" } as any);
	w.streamSimple(model, { messages: [] } as any, { sessionId: "o1" } as any);
	await settle();
	f.started[0].finish(); await settle();
	f.started[1].finish(); await settle();
	check("background: the earlier background call waits while an owner and a triage call wait (o1 then t2)", sids(f.started) === "t1,o1,t2", sids(f.started));
	f.started[2].finish(); await settle();
	check("background: it runs once nobody else waits", sids(f.started) === "t1,o1,t2,b1", sids(f.started));
	f.started[3].finish(); await settle();
}

// --- run() (the log sweep's direct fetch) obeys the same order ------------------------------------------------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f3.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	const order: string[] = [];
	w.streamSimple(model, { messages: [] } as any, { sessionId: "t1" } as any);
	await settle();
	const bg = sch.run("background", async () => { order.push("sweep"); return 42; });
	w.streamSimple(model, { messages: [] } as any, { sessionId: "o1" } as any);
	await settle();
	check("run: the background fetch does not start while a call runs and an owner call waits", order.length === 0 && sids(f.started) === "t1");
	f.started[0].finish(); await settle();
	check("run: the owner call goes first", sids(f.started) === "t1,o1" && order.length === 0, `${sids(f.started)} ${order}`);
	f.started[1].finish(); await settle();
	check("run: the background fetch then runs and returns its value", order.join() === "sweep" && (await bg) === 42);
	const rec = sch.records().at(-1);
	check("run: recorded as background with no token usage", rec?.cls === "background" && rec.input === 0 && rec.output === 0 && rec.ok === true, JSON.stringify(rec));
	const failing = sch.run("background", async () => { throw new Error("HTTP 500"); });
	let threw = false; try { await failing; } catch { threw = true; }
	check("run: a failing function rethrows, is recorded not ok and releases the slot", threw && sch.records().at(-1)?.ok === false && JSON.stringify(sch.queueDepth()) === JSON.stringify({ owner: 0, triage: 0, explain: 0, background: 0 }));
	check("run: the slot is free again afterwards", (await sch.run("owner", async () => "x")) === "x");
}

// --- Review Focus 2: a retry keeps its class and is marked retry; it is not counted as a new call -------------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f4.jsonl") });
	// The class of the FIRST call is owner; the retry's classifier would say triage, but a retry keeps the original class.
	let flip = false;
	const w = sch.wrapStreams(f.api, () => (flip ? "triage" : "owner"));
	const start = clock;
	const r1 = w.streamSimple(model, { messages: [] } as any, { sessionId: "conv-a" } as any).result();
	await settle();
	clock += 2000;
	f.started[0].fail();
	const m1: any = await r1;
	check("retry: the first call's error reaches the caller", m1?.stopReason === "error");
	flip = true;
	clock += 4000; // 4 s after the error: inside the 5 s window
	const r2 = w.streamSimple(model, { messages: [] } as any, { sessionId: "conv-a" } as any).result();
	await settle();
	clock += 3000;
	f.started[1].finish(usage(500, 1000, 50));
	await r2; await settle();
	const recs = sch.records();
	check("retry: recorded with retry true and the original class owner", recs.length === 2 && recs[1].retry === true && recs[1].cls === "owner", JSON.stringify(recs));
	const st = sch.stats(start);
	check("retry: counted once (n.owner 1), the error still counted", st.n.owner === 1 && st.errors === 1, JSON.stringify(st));
	clock += 60_000;
	const r3 = w.streamSimple(model, { messages: [] } as any, { sessionId: "conv-a" } as any).result();
	await settle(); f.started[2].finish(); await r3; await settle();
	check("retry: a later call after a success is a new call with its own class", sch.records().at(-1)?.retry === false && sch.records().at(-1)?.cls === "triage");
	// an error, then a call more than retryWindowMs later: not a retry
	const sch2 = createScheduler({ now, callsLog: join(dir, "f4b.jsonl"), retryWindowMs: 5000 });
	const f2 = fakeModel();
	const w2 = sch2.wrapStreams(f2.api, () => "owner");
	const a = w2.streamSimple(model, { messages: [] } as any, { sessionId: "conv-b" } as any).result();
	await settle(); f2.started[0].fail(); await a;
	clock += 8000; // pi-durable's third backoff (8 s) falls outside a 5 s window
	const b = w2.streamSimple(model, { messages: [] } as any, { sessionId: "conv-b" } as any).result();
	await settle(); f2.started[1].finish(); await b; await settle();
	check("retry: a call 8 s after the error is outside a 5 s window (retry false)", sch2.records().at(-1)?.retry === false);
	const sch3 = createScheduler({ now, callsLog: join(dir, "f4c.jsonl"), retryWindowMs: 10_000 });
	check("retry: the window is an option (retryWindowMs) and defaults to 12000", sch2.retryWindowMs === 5000 && sch3.retryWindowMs === 10_000 && createScheduler({ now, callsLog: join(dir, "x.jsonl") }).retryWindowMs === 12_000);
	// With the default window: pi-durable's three retries (2 s, 4 s, 8 s backoff, plus its commit and wake) all count as
	// retries of the first call, keep its class, and the conversation counts ONE call.
	const sch4 = createScheduler({ now, callsLog: join(dir, "f4d.jsonl") });
	const f4 = fakeModel();
	let flip4 = false;
	const w4 = sch4.wrapStreams(f4.api, () => (flip4 ? "background" : "owner"));
	const from4 = clock;
	const c0 = w4.streamSimple(model, { messages: [] } as any, { sessionId: "conv-e" } as any).result();
	await settle(); f4.started[0].fail(); await c0;
	flip4 = true; // a classifier that would now say otherwise: the retry must keep owner
	for (const [k, gap] of [[1, 2500], [2, 4500]] as const) {
		clock += gap;
		const c = w4.streamSimple(model, { messages: [] } as any, { sessionId: "conv-e" } as any).result();
		await settle(); f4.started[k].fail(); await c;
	}
	clock += 8500; // the third retry, 8.5 s after the second retry's error
	const c3 = w4.streamSimple(model, { messages: [] } as any, { sessionId: "conv-e" } as any).result();
	await settle(); f4.started[3].finish(); await c3; await settle();
	const r4 = sch4.records();
	check("retry: the third retry 8.5 s after the error is retry true with its class kept (default window)", r4.length === 4 && r4[3].retry === true && r4[3].cls === "owner" && r4.slice(1).every((x) => x.retry && x.cls === "owner"), JSON.stringify(r4));
	check("retry: the first call and its three retries count as one owner call", sch4.stats(from4).n.owner === 1 && sch4.stats(from4).n.background === 0 && sch4.stats(from4).errors === 3, JSON.stringify(sch4.stats(from4)));
}

// --- stats: p50/p90 per class and uncached p50 from usage ------------------------------------------------------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f5.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	const from = clock;
	// ten owner calls of 1..10 s, uncached input 100..1000
	for (let i = 1; i <= 10; i++) {
		const r = w.streamSimple(model, { messages: [] } as any, { sessionId: `o${i}` } as any).result();
		await settle(); clock += i * 1000; f.started.at(-1)!.finish(usage(i * 100, 5000, 20)); await r; await settle();
	}
	// two triage calls of 30 s and 50 s
	for (const s of [30, 50]) {
		const r = w.streamSimple(model, { messages: [] } as any, { sessionId: `t${s}` } as any).result();
		await settle(); clock += s * 1000; f.started.at(-1)!.finish(usage(20_000, 0, 500)); await r; await settle();
	}
	const st = sch.stats(from);
	check("stats: counts per class", st.n.owner === 10 && st.n.triage === 2 && st.n.background === 0, JSON.stringify(st.n));
	check("stats: owner p50 5 s and p90 9 s (nearest rank)", st.p50.owner === 5000 && st.p90.owner === 9000, JSON.stringify([st.p50, st.p90]));
	check("stats: triage p50 30 s and p90 50 s", st.p50.triage === 30_000 && st.p90.triage === 50_000);
	check("stats: an empty class reports 0", st.p50.background === 0 && st.p90.background === 0);
	check("stats: uncached p50 is the median uncached input over all stream calls (12 calls: 600)", st.uncachedP50 === 600, String(st.uncachedP50));
	check("stats: owner wait p90 is 0 when owners never waited", st.waitP90Owner === 0 && st.errors === 0);
	check("stats: sinceMs filters out older calls", sch.stats(clock + 1).n.owner === 0);
	const rec = sch.records()[0];
	check("stats: the record carries input, cacheRead and output from the final message", rec.input === 100 && rec.cacheRead === 5000 && rec.output === 20 && rec.ok === true && rec.retry === false);
	// the calls log: one JSON line per call
	const lines = readFileSync(join(dir, "f5.jsonl"), "utf8").trim().split("\n");
	const first = JSON.parse(lines[0]);
	check("log: one JSON line per call with the record's fields", lines.length === 12 && first.cls === "owner" && first.input === 100 && typeof first.waitMs === "number" && typeof first.at === "number", lines[0]);
}

// --- an inner stream error, a throwing inner, a bare end, and an abort while queued all release the slot -----------------
{
	const f = fakeModel({ throwFor: "o-throw" });
	const sch = createScheduler({ now, callsLog: join(dir, "f6.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	const r1 = w.streamSimple(model, { messages: [] } as any, { sessionId: "t1" } as any).result();
	await settle();
	w.streamSimple(model, { messages: [] } as any, { sessionId: "t2" } as any);
	await settle();
	f.started[0].fail();
	const m1: any = await r1; await settle();
	check("error: an inner error event reaches the caller and the next call starts", m1?.stopReason === "error" && sids(f.started) === "t1,t2", sids(f.started));
	f.started[1].finish(); await settle();
	const r2: any = await w.streamSimple(model, { messages: [] } as any, { sessionId: "o-throw" } as any).result();
	check("error: an inner streamSimple that throws gives the caller an error result", r2?.stopReason === "error" && /inner set-up failed/.test(String(r2?.errorMessage)), JSON.stringify(r2));
	const r3p = w.streamSimple(model, { messages: [] } as any, { sessionId: "o3" } as any).result();
	await settle();
	check("error: the slot is free after the throw (the next call starts at once)", f.started.at(-1)?.sid === "o3");
	f.started.at(-1)!.endBare();
	const r3: any = await r3p;
	check("error: an inner stream that ends with no done or error still ends the caller's stream with an error", r3?.stopReason === "error", JSON.stringify(r3));
	// abort while waiting
	const r4p = w.streamSimple(model, { messages: [] } as any, { sessionId: "o4" } as any).result();
	await settle();
	const ac = new AbortController();
	const r5p = w.streamSimple(model, { messages: [] } as any, { sessionId: "t5", signal: ac.signal } as any).result();
	await settle();
	check("abort: the waiting call is queued", sch.queueDepth().triage === 1);
	ac.abort();
	const r5: any = await r5p; await settle();
	check("abort: an aborted waiting call leaves the queue and ends with reason aborted", sch.queueDepth().triage === 0 && r5?.stopReason === "aborted", JSON.stringify(r5?.stopReason));
	f.started.at(-1)!.finish(); await r4p; await settle();
	check("abort: the aborted call never reached the model", !f.started.some((s) => s.sid === "t5"));
	// a classifier that throws or answers nonsense: the call is the owner's (never starved)
	const sch2 = createScheduler({ now, callsLog: join(dir, "f6b.jsonl") });
	const f2 = fakeModel();
	const w2 = sch2.wrapStreams(f2.api, () => { throw new Error("no"); });
	const r6 = w2.streamSimple(model, { messages: [] } as any, { sessionId: "x" } as any).result();
	await settle(); f2.started[0].finish(); await r6; await settle();
	check("class: a classifier that throws makes the call owner", sch2.records()[0]?.cls === "owner");
	const w3 = sch2.wrapStreams(f2.api, async () => "triage");
	const r7 = w3.streamSimple(model, { messages: [] } as any, { sessionId: "y" } as any).result();
	await settle(); f2.started[1].finish(); await r7; await settle();
	check("class: an async classifier is awaited", sch2.records()[1]?.cls === "triage");
}

// --- durationMs on the final message includes the queue wait (comparable with the records before the scheduler) ----------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f7.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	const r1 = w.streamSimple(model, { messages: [] } as any, { sessionId: "t1" } as any).result();
	await settle();
	const r2 = w.streamSimple(model, { messages: [] } as any, { sessionId: "o1" } as any).result();
	await settle();
	clock += 7000; f.started[0].finish(); await r1; await settle();
	clock += 2000; f.started[1].finish();
	const m: any = await r2;
	check("duration: the owner message's durationMs is at least its 7 s wait", typeof m.durationMs === "number" && m.durationMs >= 7000, String(m.durationMs));
}

// --- the calls log rotates past its size limit, and a write failure never affects the call --------------------------------
{
	const file = join(dir, "rot.jsonl");
	writeFileSync(file, "x".repeat(200));
	const sch = createScheduler({ now, callsLog: file, rotateBytes: 100 });
	await sch.run("background", async () => 1);
	check("rotate: the full file moved to .1 and a new file holds the new line", existsSync(`${file}.1`) && readFileSync(`${file}.1`, "utf8").length === 200 && readFileSync(file, "utf8").trim().split("\n").length === 1);
	const bad: string[] = [];
	const sch2 = createScheduler({ now, callsLog: join(dir, "no-such-dir", "calls.jsonl"), log: (m) => bad.push(m) });
	const v = await sch2.run("background", async () => "fine");
	await sch2.run("background", async () => "fine");
	check("log failure: the call still returns, and the failure is logged once (not per call)", v === "fine" && bad.length === 1 && /calls log/.test(bad[0]), JSON.stringify(bad));
	check("log failure: the record is still kept in memory", sch2.records().length === 2);
	const prev = process.env.AGENT_CALLS_LOG;
	process.env.AGENT_CALLS_LOG = join(dir, "env.jsonl");
	const sch3 = createScheduler({ now });
	await sch3.run("owner", async () => 1);
	check("log: the path comes from AGENT_CALLS_LOG when not given", existsSync(join(dir, "env.jsonl")));
	if (prev === undefined) delete process.env.AGENT_CALLS_LOG; else process.env.AGENT_CALLS_LOG = prev;
}

// --- memory keeps the last 2,000 records ------------------------------------------------------------------------------------
{
	const sch = createScheduler({ now, callsLog: join(dir, "mem.jsonl") });
	for (let i = 0; i < 2005; i++) await sch.run("background", async () => i);
	check("memory: only the last 2,000 records are kept", sch.records().length === 2000);
}

// --- Explain this (roadmap 3.6): class "explain" sits between triage and background -------------------------------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "explain-order.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	const r0 = w.streamSimple(model, { messages: [] } as any, { sessionId: "o0" } as any).result();
	await settle();
	// While the owner call runs: a background, an explain, a triage and another explain call arrive in that order.
	const rs = ["b1", "e1", "t1", "e2"].map((sid) => w.streamSimple(model, { messages: [] } as any, { sessionId: sid } as any).result());
	await settle();
	check("explain: queue depth counts the explain class on its own", JSON.stringify(sch.queueDepth()) === JSON.stringify({ owner: 0, triage: 1, explain: 2, background: 1 }), JSON.stringify(sch.queueDepth()));
	for (let i = 0; i < 5; i++) { f.started[i].finish(); await settle(); }
	await Promise.all([r0, ...rs]);
	check("explain: order is owner, triage, explain (FIFO), background", sids(f.started) === "o0,t1,e1,e2,b1", sids(f.started));
	const st = sch.stats(0);
	check("explain: stats count the explain class", st.n.explain === 2 && st.n.background === 1 && st.n.triage === 1, JSON.stringify(st.n));
	check("explain: idleFor sees a running or queued explain call", sch.idleFor(["explain"]) >= 0);
}
check("names: explain-* is explain (an owner's click; pre-explaining is overridden by the engine)", classForConversation("explain-0123456789") === "explain" && classForConversation("explain-") === "explain");
{
	// The engine's override: a conversation the engine is pre-explaining in takes "background"; anything it does not name keeps
	// the class of its name.
	const names: Record<string, number> = { "explain-0123456789": 5, "explain-abcdefabcd": 6 };
	const sessions: Record<number, string> = { 1: "s-root", 5: "s-e5", 6: "s-e6" };
	const over = createConversationClassifier({ rootId: () => 1, names: async () => names, now, sessionOf: async (id) => sessions[id], compactionsOf: async () => undefined,
		classOfName: (n) => (n === "explain-abcdefabcd" ? "background" : undefined) });
	const plain = { messages: [{ role: "system", content: "You are the agent" }] };
	check("classOfName: an explain conversation the engine does not name is explain", (await over({ sessionId: "s-e5" } as any, plain)) === "explain");
	check("classOfName: the engine's override (pre-explaining) gives background", (await over({ sessionId: "s-e6" } as any, plain)) === "background");
	const bad = createConversationClassifier({ rootId: () => 1, names: async () => names, now, sessionOf: async (id) => sessions[id], compactionsOf: async () => undefined,
		classOfName: () => "bogus" as any });
	check("classOfName: an override that is not a class is ignored (the name's class)", (await bad({ sessionId: "s-e5" } as any, plain)) === "explain");
	const thrower = createConversationClassifier({ rootId: () => 1, names: async () => names, now, sessionOf: async (id) => sessions[id], compactionsOf: async () => undefined,
		classOfName: () => { throw new Error("x"); } });
	check("classOfName: an override that throws falls back to owner (as any reader that throws)", (await thrower({ sessionId: "s-e5" } as any, plain)) === "owner");
}

// --- conversation names to classes, and the summariser request -------------------------------------------------------------
check("names: triage is triage", classForConversation("triage") === "triage");
check("names: incident-* is triage", classForConversation("incident-42") === "triage" && classForConversation("incident-") === "triage");
check("names: everything else is owner", ["ops", "claude-code", "watch", "triage-old", "my-incident-1", ""].every((n) => classForConversation(n) === "owner"));
check("names: undefined (unknown conversation) is owner", classForConversation(undefined) === "owner");
const summ = { messages: [{ role: "system", content: `${SUMMARISER_PROMPT_START} Your task is ...` }, { role: "user", content: [{ type: "text", text: "x" }] }] };
check("summariser: pi-durable's compaction request is recognised", isSummariserRequest(summ as any, { cacheRetention: "none" } as any));
check("summariser: also with the system prompt as text parts", isSummariserRequest({ messages: [{ role: "system", content: [{ type: "text", text: SUMMARISER_PROMPT_START }] }] } as any, { cacheRetention: "none" } as any));
check("summariser: an ordinary request is not", !isSummariserRequest({ messages: [{ role: "system", content: "You are the vmh000 agent" }] } as any, {} as any));
{
	// The installed pi-durable's summariser prompt must still start with the words the scheduler looks for.
	const here = new URL("..", import.meta.url).pathname;
	const src = readFileSync(join(here, "node_modules/@earendil-works/pi-durable/dist/harness/compaction.js"), "utf8");
	check("summariser: the installed pi-durable's SUMMARIZATION_SYSTEM_PROMPT starts with SUMMARISER_PROMPT_START", src.includes("const SUMMARIZATION_SYSTEM_PROMPT = `" + SUMMARISER_PROMPT_START) && /cacheRetention: "none"/.test(src));
}
{
	// A failed compaction summary does not make the conversation's next generation call a retry (and vice versa).
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f8.jsonl") });
	const w = sch.wrapStreams(f.api, (o, c) => (isSummariserRequest(c as any, o as any) ? "background" : "owner"));
	const a = w.streamSimple(model, summ as any, { sessionId: "conv-c", cacheRetention: "none" } as any).result();
	await settle(); f.started[0].fail(); await a;
	clock += 1000;
	const b = w.streamSimple(model, { messages: [] } as any, { sessionId: "conv-c" } as any).result();
	await settle(); f.started[1].finish(); await b; await settle();
	check("retry: a generation after a failed summary of the same session is not a retry, and is owner", sch.records()[1]?.retry === false && sch.records()[1]?.cls === "owner" && sch.records()[0]?.cls === "background", JSON.stringify(sch.records()));
}
check("summariser: the prompt without cacheRetention none is not", !isSummariserRequest(summ as any, {} as any));

// --- the conversation classifier main.ts uses (session id → conversation → name → class; summaries by LiveDoc) ----------
{
	const names: Record<string, number> = { triage: 5, "incident-7": 7, "claude-code": 9 };
	const sessions: Record<number, string> = { 1: "s-root", 5: "s-tri", 7: "s-inc", 9: "s-cc" };
	const compactions: Record<number, { trigger?: string; blocking?: boolean }[]> = {};
	let reads = 0;
	const cls = createConversationClassifier({
		rootId: () => 1, names: async () => names, now,
		sessionOf: async (id) => { reads++; return sessions[id]; },
		compactionsOf: async (id) => compactions[id],
	});
	const plain = { messages: [{ role: "system", content: "You are the agent" }] };
	const ask = (sid: string | undefined, ctx: any = plain, o: any = {}) => cls({ ...(sid === undefined ? {} : { sessionId: sid }), ...o } as any, ctx);
	check("classifier: triage conversation → triage (map filled on the first miss)", (await ask("s-tri")) === "triage" && reads === 4, String(reads));
	check("classifier: incident-* → triage, claude-code and the root (ops) → owner, from the filled map without re-reading", (await ask("s-inc")) === "triage" && (await ask("s-cc")) === "owner" && (await ask("s-root")) === "owner" && reads === 4, String(reads));
	check("classifier: no session id → owner", (await ask(undefined)) === "owner");
	// Fix round 1 (I2): a scan reads only conversations whose session is not known yet, so after the first fill an unknown
	// session costs no store read at all (it used to re-read every conversation).
	check("classifier: an unknown session → owner after one scan that re-reads no known conversation", (await ask("s-new")) === "owner" && reads === 4, String(reads));
	check("classifier: the unknown session is not rescanned within a minute", (await ask("s-new")) === "owner" && reads === 4, String(reads));
	// a conversation created after the scan: found once the minute is over (for a new id at once)
	names["incident-8"] = 8; sessions[8] = "s-inc8";
	check("classifier: a new session id triggers a fresh scan that reads only the new conversation, and is found", (await ask("s-inc8")) === "triage" && reads === 5, String(reads));
	clock += UNKNOWN_SESSION_MS + 1;
	sessions[10] = "s-new"; names["late"] = 10;
	check("classifier: after a minute the unknown session is looked up again (the new conversation is read)", (await ask("s-new")) === "owner" && reads === 6, String(reads));
	const sum = summ;
	compactions[9] = [{ trigger: "threshold", blocking: false }];
	check("classifier: a summary with only a non-blocking threshold compaction listed → background", (await ask("s-cc", sum, { cacheRetention: "none" })) === "background");
	compactions[9] = [{ trigger: "threshold", blocking: false }, { trigger: "threshold", blocking: true }];
	check("classifier: a summary while a blocking compaction is listed → the conversation's class (owner)", (await ask("s-cc", sum, { cacheRetention: "none" })) === "owner");
	compactions[5] = [{ trigger: "threshold", blocking: true }];
	check("classifier: a blocking summary of the triage conversation → triage", (await ask("s-tri", sum, { cacheRetention: "none" })) === "triage");
	compactions[9] = [{ trigger: "manual", blocking: false }];
	check("classifier: a manual compaction's summary → the conversation's class", (await ask("s-cc", sum, { cacheRetention: "none" })) === "owner");
	compactions[9] = [];
	check("classifier: a summary with no compaction listed → the conversation's class", (await ask("s-cc", sum, { cacheRetention: "none" })) === "owner");
	const broken = createConversationClassifier({ rootId: () => 1, names: async () => { throw new Error("store"); }, sessionOf: async () => undefined, compactionsOf: async () => undefined, now });
	check("classifier: a reader that throws → owner", (await broken({ sessionId: "x" } as any, plain)) === "owner");
	const odd = createConversationClassifier({ rootId: () => 1, names: async () => ({ bad: -3, worse: 1.5, triage: 2 } as any), sessionOf: async (id) => { if (!Number.isSafeInteger(id) || id < 1) throw new Error("unchecked id reached the store"); return id === 2 ? "s2" : undefined; }, compactionsOf: async () => undefined, now });
	// register(): an incident conversation registered before its first call is triage at once, even though the names
	// document does not list it yet and its session was seen (and cached as unknown) just before.
	const names2: Record<string, number> = { "claude-code": 9 };
	const sessions2: Record<number, string> = { 1: "s-root", 9: "s-cc", 12: "s-inc12" };
	const reg = createConversationClassifier({ rootId: () => 1, names: async () => names2, now, sessionOf: async (id) => sessions2[id], compactionsOf: async () => undefined });
	check("register: before registration the unregistered incident session is owner (unknown)", (await reg({ sessionId: "s-inc12" } as any, plain)) === "owner");
	reg.register("incident-12", 12);
	check("register: after register(name, id) its calls are triage at once (unknown cache cleared)", (await reg({ sessionId: "s-inc12" } as any, plain)) === "triage");
	reg.register("incident-x", -1); reg.register("incident-y", 2.5);
	check("register: an invalid id is ignored (never reaches the store)", (await reg({ sessionId: "s-cc" } as any, plain)) === "owner");
	check("classifier: ids that are not positive integers never reach the store", (await odd({ sessionId: "s2" } as any, plain)) === "triage");
	// Fix round 1 (M9/I2): register() keeps at most 500 names; the oldest drops out (by then the names document lists it).
	const sessions3: Record<number, string> = {};
	for (let i = 0; i < 501; i++) sessions3[100 + i] = `s-b${i}`;
	const bounded = createConversationClassifier({ rootId: () => 1, names: async () => ({}), now, sessionOf: async (id) => sessions3[id], compactionsOf: async () => undefined });
	for (let i = 0; i < 501; i++) bounded.register(`incident-b-${i}`, 100 + i);
	check("register: bounded to 500 (the oldest registration is gone, the newest kept)", (await bounded({ sessionId: "s-b0" } as any, plain)) === "owner" && (await bounded({ sessionId: "s-b500" } as any, plain)) === "triage");
}

// --- an aborted call does not arm the retry window -------------------------------------------------------------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f9.jsonl") });
	const w = sch.wrapStreams(f.api, () => "owner");
	const ac = new AbortController();
	const a = w.streamSimple(model, { messages: [] } as any, { sessionId: "conv-d", signal: ac.signal } as any).result();
	await settle();
	ac.abort();
	f.started[0].fail(); await a;
	clock += 1000;
	const b = w.streamSimple(model, { messages: [] } as any, { sessionId: "conv-d" } as any).result();
	await settle(); f.started[1].finish(); await b; await settle();
	check("abort: a new question right after a cancelled one is not a retry (counted as a new call)", sch.records()[1]?.retry === false && sch.stats(0).n.owner === 2, JSON.stringify(sch.records()));
}

// --- wiring in main.ts (another branch edits main.ts: this guards the merge) -----------------------------------------------
{
	const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
	check("wiring: main.ts wraps the OpenAI-completions API with the scheduler and the conversation classifier", main.includes("api: scheduler.wrapStreams(openAICompletionsApi(), classOfCall)") && main.includes("createConversationClassifier({"));
	check("wiring: main.ts shares the scheduler with the log sweep", main.includes("setSharedScheduler(scheduler)"));
	const sweep = readFileSync(new URL("../src/logsweep.ts", import.meta.url), "utf8");
	check("wiring: logsweep.ts has no model fetch outside runBackground (3 calls, 3 wrappers)", (sweep.match(/await runBackground\(/g) ?? []).length === 3 && (sweep.match(/await f\(`/g) ?? []).length === 3);
}

// --- the log sweep's direct calls (judge, clef, unload) wait for the slot as background work ------------------------------
{
	const sch = createScheduler({ now, callsLog: join(dir, "sweep.jsonl") });
	setSharedScheduler(sch);
	const hits: string[] = [];
	const fetchFn = (async (url: any, init: any) => {
		hits.push(String(url).replace(/^.*\/\/[^/]+/, ""));
		const body = JSON.parse(String(init?.body ?? "{}"));
		if (String(url).endsWith("/v1/systemone")) {
			const answers = Object.fromEntries(Object.keys(body.questions).map((id) => [id, { choice: "routine", probabilities: { routine: 0.9, watch: 0.05, act: 0.05 } }]));
			return new Response(JSON.stringify({ answers, usage: { input_tokens: 10 } }), { status: 200 });
		}
		if (body.keep_alive === 0) return new Response("{}", { status: 200 });
		return new Response(JSON.stringify({ message: { content: JSON.stringify({ L00: "watch" }) } }), { status: 200 });
	}) as typeof fetch;
	const groups = [{ vm: "guest-a", unit: "u", template: "t", example: "line", prio: 4, count: 1, last: "" }];
	let release!: () => void;
	const owner = sch.run("owner", () => new Promise<void>((r) => { release = r; }));
	const judged = ollamaJudge({ ollamaUrl: "http://192.0.2.1/v1", model: "m", fetchFn })(groups as any);
	const clef = clefAsk({ ollamaUrl: "http://192.0.2.1/v1", model: "c", fetchFn })(groups as any);
	await settle();
	check("sweep: no judge call reaches the model while an owner call holds the slot", hits.length === 0 && sch.queueDepth().background === 2, JSON.stringify([hits, sch.queueDepth()]));
	release(); await owner;
	const v = await judged, c = await clef;
	check("sweep: once free, the judge and clef calls run and answer as before", v[0] === "watch" && c[0]?.verdict === "routine", JSON.stringify([v, c]));
	check("sweep: judge, clef and the unload each took the slot as background", hits.join() === "/api/chat,/v1/systemone,/api/chat" && sch.records().filter((r) => r.cls === "background").length === 3, hits.join());
	setSharedScheduler(undefined);
}

// --- idleFor (task 2, ruling R-b): how long no call of the given classes has been queued or running --------------------
{
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f-idle.jsonl") });
	const w = sch.wrapStreams(f.api, byPrefix);
	clock += 5000;
	check("idleFor: counted from the scheduler's creation when no call has been seen", sch.idleFor(["owner", "triage"]) === 5000, String(sch.idleFor(["owner", "triage"])));
	const r = w.streamSimple(model, { messages: [] } as any, { sessionId: "o-idle" } as any).result();
	await settle();
	check("idleFor: 0 while an owner call runs", sch.idleFor(["owner", "triage"]) === 0 && sch.idleFor(["owner"]) === 0);
	check("idleFor: a class with nothing running or queued is idle meanwhile", sch.idleFor(["triage"]) === 5000);
	const ac = new AbortController();
	const qt = w.streamSimple(model, { messages: [] } as any, { sessionId: "t-idle", signal: ac.signal } as any).result();
	await settle();
	check("idleFor: 0 while a triage call waits in the queue", sch.idleFor(["triage"]) === 0);
	clock += 1000;
	ac.abort(); await qt.catch(() => undefined); await settle();
	check("idleFor: a call that leaves its queue (aborted while waiting) restarts the period", sch.idleFor(["triage"]) === 0);
	clock += 3000;
	check("idleFor: and counts from then", sch.idleFor(["triage"]) === 3000, String(sch.idleFor(["triage"])));
	f.started[0].finish(); await r; await settle();
	clock += 7000;
	check("idleFor: after the owner call ended, the time since its end", sch.idleFor(["owner"]) === 7000 && sch.idleFor(["owner", "triage"]) === 7000, String(sch.idleFor(["owner"])));
	let release!: () => void;
	const bg = sch.run("background", () => new Promise<void>((res) => { release = res; }));
	await settle();
	check("idleFor: background work does not count against owner and triage", sch.idleFor(["owner", "triage"]) === 7000 && sch.idleFor(["background"]) === 0);
	release(); await bg;
	check("idleFor: an empty list of classes is never idle", sch.idleFor([]) === 0);
}

// --- ruling R-a: the idle compactor's (manual) summary request is recorded as background, through the real path ----------
{
	const names: Record<string, number> = { "lab-1": 9 };
	const sessions: Record<number, string> = { 1: "s-root", 9: "s-lab" };
	const compactions: Record<number, { trigger?: string; blocking?: boolean }[]> = { 9: [{ trigger: "manual", blocking: false }] };
	const marked = new Set<number>();
	const cls = createConversationClassifier({
		rootId: () => 1, names: async () => names, now,
		sessionOf: async (id) => sessions[id], compactionsOf: async (id) => compactions[id], idleCompacting: (id) => marked.has(id),
	});
	const f = fakeModel();
	const sch = createScheduler({ now, callsLog: join(dir, "f-idlecompact.jsonl") });
	const w = sch.wrapStreams(f.api, cls);
	const summary = async () => { const r = w.streamSimple(model, summ as any, { sessionId: "s-lab", cacheRetention: "none" } as any).result(); await settle(); f.started.at(-1)!.finish(); await r; await settle(); return sch.records().at(-1)?.cls; };
	check("R-a: an owner conversation's manual summary NOT from the compactor stays owner", (await summary()) === "owner");
	marked.add(9);
	check("R-a: the compactor-triggered summary request is recorded with cls background", (await summary()) === "background");
	compactions[9] = [{ trigger: "manual", blocking: false }, { trigger: "threshold", blocking: true }];
	check("R-a: while a blocking compaction is listed too, the summary keeps the conversation's class", (await summary()) === "owner");
	compactions[9] = [{ trigger: "manual", blocking: false }];
	marked.delete(9);
	const plainCall = async () => { const r = w.streamSimple(model, { messages: [{ role: "system", content: "You are the agent" }] } as any, { sessionId: "s-lab" } as any).result(); await settle(); f.started.at(-1)!.finish(); await r; await settle(); return sch.records().at(-1)?.cls; };
	marked.add(9);
	check("R-a: an ordinary generation of a marked conversation is still owner (only summaries move)", (await plainCall()) === "owner");
	marked.delete(9);
	check("R-a: once the compaction ended (marker cleared), its summaries are owner again", (await summary()) === "owner");
}

rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
