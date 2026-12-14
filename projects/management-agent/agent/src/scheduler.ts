// scheduler.ts: one slot in front of the agent's local model (Wave 1 speed plan, task 1; roadmap 1.6).
//
// Why: the agent's Ollama runner serves one request at a time. Without this, an owner question queued inside Ollama behind
// whatever arrived first (a 100-plus-second triage call, a log sweep batch, a compaction summary): the 2026-12-10
// re-measurement found about 70 s of every owner call's time was waiting, not computing. Here the agent keeps the queue
// itself, so it can choose the order: the OWNER first, then TRIAGE, then EXPLAIN (roadmap 3.6), then BACKGROUND work; first come, first served
// within a class. A running call is never interrupted: an owner question waits for at most the one call in progress
// (plus earlier owner calls), never for queued triage or background work. Triage and background may wait without limit.
// A call's class is decided (classifier store reads) BEFORE it joins its queue, so FIFO within a class is by the end of
// classification, not strictly by arrival, and waitMs includes the classification time.
// Compaction summaries: only a non-blocking threshold compaction (nobody waits for it) is background; a BLOCKING one (the
// generation waits on it) or a manual one keeps its conversation's class (ruling of fix round 1), or an owner answer
// could wait behind every queued triage call. Exception (task 2): the idle compactor's manual compaction, which nobody
// waits for, is background (ClassifierReaders.idleCompacting).
//
// Two ways in:
//   - wrapStreams(inner, classOf): wraps pi-ai's ProviderStreams (the OpenAI-completions API object) so every
//     conversation's model call, compaction summaries included, takes the slot. It returns the caller's stream at once
//     (pi-ai's lazyStream) and starts the inner stream only when the slot is granted; the slot is held until the inner
//     stream's done or error event (or its end, or a throw), then passed on.
//   - run(cls, fn): for direct HTTP calls to Ollama (the log sweep's judge and unload): fn starts when the slot is granted
//     and the slot is held until its promise settles. fn must create its own time limit INSIDE itself, so queue time
//     does not count against it.
//
// Metrics: one CallRecord per call (queue wait, run time, token usage from the final message), the last 2,000 kept in
// memory and appended to a JSON-lines file (AGENT_CALLS_LOG, default /data/model-calls.jsonl; moved to .1 past 5 MB).
// A write failure is logged at most once an hour and never affects the call. The records hold no message text.
//
// Retries: pi-durable retries a failed call (maxRetries 3, backoff 2 s, 4 s, 8 s), and the retry re-enters streamSimple.
// A call from the same provider session within retryWindowMs (default 12 s: the largest backoff, 8 s, plus about 4 s for
// pi-durable's failure commit, timer wake and request preparation, since its delay is timed from before that commit)
// after that session's error is a retry: it keeps the failed call's class and is recorded with retry true, and stats()
// does not count it as a new call. The cost of a false positive (a fresh question in the same session within 12 s of a
// non-aborted error) is only in the statistics: the class is that conversation's either way.
//
// Limits: the scheduler sees only calls that pass through it. Anything else that talks to the same Ollama (the duties'
// /v1/models probe, which does not generate) still goes straight to the runner.
import { appendFileSync, renameSync, statSync } from "node:fs";
import { lazyStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, AssistantMessageEvent, Model, ProviderStreams, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";

export type CallClass = "owner" | "triage" | "explain" | "background";
/** Waiting order: the first class with a waiting call gets the slot. "explain" (roadmap 3.6, Ruling D) sits after triage, so
 *  the owner's click on "explain" never delays the automatic investigation of a new alert, and before background, so a click
 *  always overtakes pre-explaining and the log sweep. Exported for tests. */
export const ORDER: readonly CallClass[] = ["owner", "triage", "explain", "background"];
/** One finished (or failed) model call. `at` is when the call arrived (epoch ms); waitMs is arrival to slot grant, runMs
 *  slot grant to the end. Token counts come from the final message's usage (0 for run() calls, which carry none). */
export type CallRecord = { at: number; cls: CallClass; waitMs: number; runMs: number; input: number; cacheRead: number; output: number; ok: boolean; retry: boolean;
	/** "run" for a direct call through run() (no usage); absent for a model stream. */ via?: "run" };
/** Summary over the records since a time. n, p50 and p90 leave retries out (a retry is the same call again);
 *  p50/p90 are of waitMs + runMs, what the caller felt, by nearest rank; uncachedP50 is over model streams only (run()
 *  calls carry no usage); errors counts every record that ended not ok, retries included. Empty sets give 0. */
export type CallStats = { n: Record<CallClass, number>; p50: Record<CallClass, number>; p90: Record<CallClass, number>; uncachedP50: number; waitP90Owner: number; errors: number };

/** Decides a call's class from what the provider receives. May answer asynchronously (a look-up in the store). */
export type ClassOf = (options: SimpleStreamOptions | undefined, context?: { messages?: unknown[] }) => CallClass | Promise<CallClass>;

export interface Scheduler {
	wrapStreams(inner: ProviderStreams, classOf: ClassOf): ProviderStreams;
	run<T>(cls: CallClass, fn: () => Promise<T>): Promise<T>;
	stats(sinceMs: number): CallStats;
	queueDepth(): Record<CallClass, number>;
	/** The records kept in memory, oldest first (a copy). */
	records(): CallRecord[];
	/** How long (ms) no call of any of `classes` has been queued or running: 0 while one waits or runs, otherwise the time
	 *  since the last such call ended (or left its queue), counted from the scheduler's creation when none has been seen,
	 *  so a fresh start waits the full period. Calls still being classified (before they join a queue) are not seen.
	 *  Used by the idle compactor (compactor.ts; Wave 1 speed plan task 2) to stay off the owner's and triage's way. */
	idleFor(classes: readonly CallClass[]): number;
	readonly retryWindowMs: number;
}

export type SchedulerOptions = {
	/** Clock in epoch ms (tests inject one). */ now?: () => number;
	/** One-line log for the agent's log (write failures of the calls log). */ log?: (m: string) => void;
	/** The calls log; default AGENT_CALLS_LOG, else /data/model-calls.jsonl (read when the scheduler is created). */ callsLog?: string;
	/** Rotate the calls log past this many bytes (default 5 MB). */ rotateBytes?: number;
	/** A call within this long after its session's error is a retry (default 12000 ms). */ retryWindowMs?: number;
};

/** Records kept in memory. */
const KEEP = 2000;
const HOUR = 3_600_000;

/** The class of a conversation from its NAME: the automatic investigations ("triage", and the per-incident
 *  conversations "incident-*") are triage; every other conversation (console, CLI, MCP, "ops") is the owner's. An
 *  unknown conversation is the owner's too: putting an owner call too low would starve the owner, the reverse only
 *  costs some ordering. */
export function classForConversation(name: string | undefined): CallClass {
	if (name === "triage" || (typeof name === "string" && name.startsWith("incident-"))) return "triage";
	// Roadmap 3.6: an item's own explanation conversation ("explain-<10 hex>"; by prefix, so a hand-made "explain-foo" is
	// classed the same way) runs in the explain class. Pre-explaining (nobody waiting) is moved to background by the engine,
	// through the classifier's classOfName reader.
	if (typeof name === "string" && name.startsWith("explain-")) return "explain";
	return "owner";
}

/** The first words of pi-durable's compaction summariser system prompt (harness/compaction.js SUMMARIZATION_SYSTEM_PROMPT;
 *  scheduler-test checks it against the installed package, so an upgrade that changes it fails the test). */
export const SUMMARISER_PROMPT_START = "You are a context summarization assistant.";
/** Is this provider request pi-durable's compaction summary? It is the only request sent with cacheRetention "none" and
 *  its fixed system prompt first. */
export function isSummariserRequest(context: { messages?: unknown[] } | undefined, options: { cacheRetention?: unknown } | undefined): boolean {
	if (options?.cacheRetention !== "none") return false;
	const first: any = context?.messages?.[0];
	if (!first || first.role !== "system") return false;
	const text = typeof first.content === "string" ? first.content
		: Array.isArray(first.content) ? first.content.map((p: any) => (p?.type === "text" ? String(p.text ?? "") : "")).join("") : "";
	return text.startsWith(SUMMARISER_PROMPT_START);
}

/** What the conversation classifier reads from the agent's store (main.ts gives closures over the Harness). */
export type ClassifierReaders = {
	/** The root conversation's id (its name is "ops"). */ rootId: () => number;
	/** The names document: conversation name → id. */ names: () => Promise<Record<string, number>>;
	/** pi-durable's provider session id of a conversation (ProviderDoc), undefined when it has none yet. */ sessionOf: (id: number) => Promise<string | undefined>;
	/** The compactions listed in a conversation's LiveDoc (each with trigger and blocking). */ compactionsOf: (id: number) => Promise<{ trigger?: string; blocking?: boolean }[] | undefined>;
	/** Is the idle compactor (compactor.ts) compacting this conversation now? Its compaction is pi-durable's MANUAL one
	 *  (Conversation.compact()), which would otherwise keep the conversation's class: an idle compaction of an owner
	 *  conversation must not jump ahead of triage or count as an owner call. Optional (absent: never). */ idleCompacting?: (id: number) => boolean;
	/** Roadmap 3.6: a class decided by the explain engine for a conversation NAME (background while it pre-explains in that
	 *  conversation), or undefined to keep the name's own class. A value that is not a class is ignored. Optional. */
	classOfName?: (name: string) => CallClass | undefined;
	/** Clock in epoch ms. */ now?: () => number;
};
/** The classifier, plus register(): tell it about a conversation (name and id) as soon as it is created, so its first
 *  model call is classed by name even before the names document has it (the incident-* conversations must be registered
 *  before their first model call, or their first minute of calls would be classed owner). */
export type ConversationClassifier = ClassOf & { register(name: string, id: number): void };
/** How long a session id that matched no conversation is not looked up again. */
export const UNKNOWN_SESSION_MS = 60_000;

/** The ClassOf for the agent's conversations.
 *  pi-durable sends options.sessionId = the conversation's provider session id (a uuid kept in ProviderDoc, NOT the
 *  conversation id). It is mapped to the conversation by reading ProviderDoc of the root and every named conversation on a
 *  miss (ids checked as safe positive integers first: an unchecked id must never reach a Harness call); a session still
 *  unknown after that is not looked up again for UNKNOWN_SESSION_MS. The conversation's NAME gives the class
 *  (classForConversation). A compaction summary is background only when every compaction listed for the conversation is
 *  a non-blocking threshold one (pi-durable's conversation-owned compaction, which nobody waits for); a BLOCKING one (the
 *  generation waits on it) or a manual one takes the conversation's class, or an owner question could wait behind every
 *  queued triage call. Anything unknown, or a reader that throws: owner. */
export function createConversationClassifier(r: ClassifierReaders): ConversationClassifier {
	const now = r.now ?? (() => Date.now());
	const sessionConversation = new Map<string, number>();
	const unknownUntil = new Map<string, number>();
	const okId = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
	/** Conversations registered by register(): id → name (checked first; the names document may not have them yet).
	 *  Bounded to REGISTERED_MAX (oldest first out): by then the names document has long listed them. */
	const registered = new Map<number, string>();
	const REGISTERED_MAX = 500;
	/** Conversations whose session id is already in sessionConversation: a later walk does not read them again (fix
	 *  round 1, I2). A conversation's provider session id does not change, and one with none yet is read again. So a walk
	 *  costs one read per NEW conversation, not one per conversation in the store (which grows with every incident). */
	const resolved = new Set<number>();
	async function conversationOf(sid: string): Promise<number | undefined> {
		const hit = sessionConversation.get(sid);
		if (hit !== undefined) return hit;
		if ((unknownUntil.get(sid) ?? 0) > now()) return undefined;
		const map = await r.names();
		const ids = [...new Set([Number(r.rootId()), ...registered.keys(), ...Object.keys(map).filter((k) => Object.hasOwn(map, k)).map((k) => Number(map[k]))])];
		for (const id of ids) {
			if (!okId(id) || resolved.has(id)) continue;
			const s = await r.sessionOf(id);
			if (typeof s === "string") { sessionConversation.set(s, id); resolved.add(id); }
		}
		const found = sessionConversation.get(sid);
		if (found === undefined) {
			unknownUntil.set(sid, now() + UNKNOWN_SESSION_MS);
			if (unknownUntil.size > 1000) unknownUntil.clear(); // bounded: a stream of new unknown ids cannot grow it without limit
		}
		return found;
	}
	const classify = async (options: SimpleStreamOptions | undefined, context?: { messages?: unknown[] }): Promise<CallClass> => {
		try {
			const sid = typeof options?.sessionId === "string" ? options.sessionId : undefined;
			if (sid === undefined) return "owner";
			const id = await conversationOf(sid);
			if (id === undefined) return "owner";
			let name: string | undefined;
			if (id === Number(r.rootId())) name = "ops";
			else if (registered.has(id)) name = registered.get(id);
			else { const map = await r.names(); name = Object.keys(map).find((k) => Object.hasOwn(map, k) && Number(map[k]) === id); }
			const over = name !== undefined ? r.classOfName?.(name) : undefined;
			const own = over !== undefined && ORDER.includes(over) ? over : classForConversation(name);
			if (isSummariserRequest(context, options as any)) {
				const listed = (await r.compactionsOf(id)) ?? [];
				if (listed.length > 0 && listed.every((c) => c?.blocking === false && c?.trigger !== "manual")) return "background";
				// The idle compactor's own (manual) compaction: background, unless a BLOCKING compaction is listed too (an owner
				// generation that crossed the blocking line meanwhile waits on it, so it keeps the conversation's class).
				if (listed.length > 0 && r.idleCompacting?.(id) === true && listed.every((c) => c?.blocking === false)) return "background";
			}
			return own;
		} catch { return "owner"; }
	};
	return Object.assign(classify, {
		register(name: string, id: number) {
			if (typeof name !== "string" || !okId(id)) return; // an unchecked id must never reach a Harness call
			registered.set(id, name);
			if (registered.size > REGISTERED_MAX) registered.delete(registered.keys().next().value as number);
			unknownUntil.clear(); // a session seen before the registration is looked up again at once
		},
	});
}

/** Nearest-rank percentile of a list of numbers (0 for an empty list). */
function pct(xs: number[], p: number): number {
	if (!xs.length) return 0;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length, Math.max(1, Math.ceil(p * s.length))) - 1];
}

/** The error message a caller's stream ends with when the inner stream could not give one (same shape as pi-ai's). */
function errorMessage(model: Model<Api>, text: string, stopReason: "error" | "aborted", timestamp: number): AssistantMessage {
	return {
		role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason, errorMessage: text, timestamp,
	} as AssistantMessage;
}

export function createScheduler(opts: SchedulerOptions = {}): Scheduler {
	const now = opts.now ?? (() => Date.now());
	const log = opts.log ?? (() => undefined);
	const callsLog = opts.callsLog ?? process.env.AGENT_CALLS_LOG ?? "/data/model-calls.jsonl";
	const rotateBytes = opts.rotateBytes ?? 5 * 1024 * 1024;
	const retryWindowMs = opts.retryWindowMs ?? 12_000;

	// ---- the slot and the queues
	type Waiter = { grant: () => void };
	const queues: Record<CallClass, Waiter[]> = { owner: [], triage: [], explain: [], background: [] };
	let busy = false;
	/** The class of the call holding the slot (undefined while the slot is free). */
	let running: CallClass | undefined;
	/** When a call of each class last ended or left its queue; the scheduler's creation time until then (idleFor). */
	const created = now();
	const lastEnd: Record<CallClass, number> = { owner: created, triage: created, explain: created, background: created };
	/** Give the free slot to the first waiter of the highest class. */
	function pump() {
		if (busy) return;
		for (const c of ORDER) {
			const w = queues[c].shift();
			if (w) { busy = true; running = c; w.grant(); return; }
		}
	}
	/** Wait for the slot. Resolves with a release function (safe to call more than once). A signal that aborts while
	 *  waiting takes the call out of its queue and rejects; once granted, the signal is the inner call's business. */
	function acquire(cls: CallClass, signal?: AbortSignal): Promise<() => void> {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
			let released = false;
			const release = () => { if (released) return; released = true; busy = false; running = undefined; lastEnd[cls] = now(); pump(); };
			const waiter: Waiter = { grant: () => { signal?.removeEventListener("abort", onAbort); resolve(release); } };
			const onAbort = () => {
				const q = queues[cls], i = q.indexOf(waiter);
				if (i >= 0) { q.splice(i, 1); lastEnd[cls] = now(); reject(signal?.reason ?? new Error("aborted")); }
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			queues[cls].push(waiter);
			pump();
		});
	}

	// ---- records
	const mem: CallRecord[] = [];
	let lastWriteFailure = -Infinity;
	function record(r: CallRecord) {
		mem.push(r);
		if (mem.length > KEEP) mem.splice(0, mem.length - KEEP);
		try {
			if ((statSync(callsLog, { throwIfNoEntry: false })?.size ?? 0) > rotateBytes) renameSync(callsLog, `${callsLog}.1`);
			appendFileSync(callsLog, JSON.stringify(r) + "\n", { mode: 0o600 });
		} catch (e: any) {
			// Never affects the call; logged at most once an hour so a full or missing volume cannot flood the log.
			const t = now();
			if (t - lastWriteFailure >= HOUR) {
				lastWriteFailure = t;
				log(`scheduler: calls log ${callsLog} not written: ${String(e?.code ?? e?.message ?? e).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120)}`);
			}
		}
	}

	// ---- retry detection: the time of each provider session's last error, keyed by session (and class, so a failed
	// compaction summary does not mark the conversation's next generation call as a retry).
	const lastError = new Map<string, { at: number; cls: CallClass }>();

	async function classify(classOf: ClassOf, options: SimpleStreamOptions | undefined, context: any): Promise<CallClass> {
		try {
			const c = await classOf(options, context);
			return ORDER.includes(c) ? c : "owner";
		} catch { return "owner"; }
	}

	/** Wrap one stream method (streamSimple or stream) of the inner API. */
	function wrapMethod(call: (m: Model<Api>, c: any, o: any) => AsyncIterable<AssistantMessageEvent>, classOf: ClassOf) {
		return (model: Model<Api>, context: any, options?: any) => {
			const arrived = now();
			return lazyStream(model, async () => {
				let cls = await classify(classOf, options, context);
				const sid = typeof options?.sessionId === "string" ? options.sessionId : undefined;
				let retry = false;
				// A retry keeps the failed call's class. The key is the session plus the KIND of request (a compaction summary
				// or a generation), so a failed summary does not mark the conversation's next generation call as a retry.
				const key = sid === undefined ? undefined : `${sid}\u0000${isSummariserRequest(context, options) ? "summary" : "generation"}`;
				if (key !== undefined) {
					const prev = lastError.get(key);
					if (prev && arrived - prev.at <= retryWindowMs) { retry = true; cls = prev.cls; }
					lastError.delete(key);
				}
				const release = await acquire(cls, options?.signal);
				const granted = now();
				let done = false;
				let inner: AsyncIterable<AssistantMessageEvent>;
				try { inner = call(model, context, options); } catch (e) {
					finish(undefined, false);
					throw e;
				}
				function finish(final: AssistantMessage | undefined, ok: boolean) {
					if (done) return;
					done = true;
					release();
					const end = now();
					// An abort (owner cancelled, or the agent stopping) is not retried by pi-durable: it does not arm the retry window.
					if (!ok && key !== undefined && final?.stopReason !== "aborted" && !options?.signal?.aborted) lastError.set(key, { at: end, cls });
					const u: any = final?.usage ?? {};
					record({ at: arrived, cls, waitMs: granted - arrived, runMs: end - granted,
						input: Number(u.input) || 0, cacheRead: Number(u.cacheRead) || 0, output: Number(u.output) || 0, ok, retry });
				}
				// The caller's view of the inner stream: forwards every event; holds the slot until a terminal event (or the
				// end, or a throw); makes sure the caller always gets a terminal event, so the harness's loop cannot hang.
				return (async function* () {
					let terminal = false;
					try {
						for await (const ev of inner) {
							if (ev.type === "done" || ev.type === "error") {
								const msg: any = ev.type === "done" ? ev.message : ev.error;
								// durationMs on the stored message: the inner stream measured its own run; add the queue wait so the
								// figure stays what the caller felt, comparable with records from before the scheduler.
								if (msg && typeof msg.durationMs === "number") msg.durationMs += granted - arrived;
								terminal = true;
								finish(msg, ev.type === "done");
							}
							yield ev;
						}
						if (!terminal) {
							const msg = errorMessage(model, "model stream ended without a final message", "error", Date.now());
							finish(msg, false);
							yield { type: "error", reason: "error", error: msg } as AssistantMessageEvent;
						}
					} catch (e) {
						finish(undefined, false);
						throw e;
					} finally {
						finish(undefined, terminal);
					}
				})();
			}, undefined, options?.signal);
		};
	}

	return {
		retryWindowMs,
		wrapStreams(inner, classOf) {
			const wrapped: ProviderStreams = {
				stream: wrapMethod((m, c, o) => inner.stream(m, c, o as StreamOptions), classOf),
				streamSimple: wrapMethod((m, c, o) => inner.streamSimple(m, c, o as SimpleStreamOptions), classOf),
			};
			// Deferred responses are not used by the local model; passed through untouched when the inner API has them.
			if (inner.fetchDeferred) wrapped.fetchDeferred = inner.fetchDeferred.bind(inner);
			if (inner.cancelDeferred) wrapped.cancelDeferred = inner.cancelDeferred.bind(inner);
			return wrapped;
		},
		async run<T>(cls: CallClass, fn: () => Promise<T>): Promise<T> {
			const c = ORDER.includes(cls) ? cls : "owner";
			const arrived = now();
			const release = await acquire(c);
			const granted = now();
			let ok = false;
			try {
				const v = await fn();
				ok = true;
				return v;
			} finally {
				release();
				const end = now();
				record({ at: arrived, cls: c, waitMs: granted - arrived, runMs: end - granted, input: 0, cacheRead: 0, output: 0, ok, retry: false, via: "run" });
			}
		},
		stats(sinceMs) {
			const rs = mem.filter((r) => r.at >= sinceMs);
			const fresh = rs.filter((r) => !r.retry);
			const per = (c: CallClass) => fresh.filter((r) => r.cls === c);
			const lat = (c: CallClass) => per(c).map((r) => r.waitMs + r.runMs);
			const map = (f: (c: CallClass) => number) => ({ owner: f("owner"), triage: f("triage"), explain: f("explain"), background: f("background") });
			return {
				n: map((c) => per(c).length),
				p50: map((c) => pct(lat(c), 0.5)),
				p90: map((c) => pct(lat(c), 0.9)),
				uncachedP50: pct(rs.filter((r) => r.via !== "run" && r.ok).map((r) => r.input), 0.5),
				waitP90Owner: pct(per("owner").map((r) => r.waitMs), 0.9),
				errors: rs.filter((r) => !r.ok).length,
			};
		},
		queueDepth: () => ({ owner: queues.owner.length, triage: queues.triage.length, explain: queues.explain.length, background: queues.background.length }),
		records: () => mem.slice(),
		idleFor(classes) {
			let last = -Infinity;
			for (const c of classes) {
				if (!ORDER.includes(c)) continue;
				if (queues[c].length > 0 || running === c) return 0;
				if (lastEnd[c] > last) last = lastEnd[c];
			}
			return last === -Infinity ? 0 : Math.max(0, now() - last);
		},
	};
}

// ---- the agent's one scheduler, for modules that reach the model without going through main.ts's provider (the log
// sweep's direct fetches). main.ts sets it at start; with none set (unit tests), runBackground runs the call directly.
let shared: Scheduler | undefined;
export function setSharedScheduler(s: Scheduler | undefined) { shared = s; }
/** Run a direct model call in the background class of the shared scheduler, or directly when there is none. */
export function runBackground<T>(fn: () => Promise<T>): Promise<T> {
	return shared ? shared.run("background", fn) : fn();
}
