// compactor.ts: the idle compactor (Wave 1 speed plan task 2; roadmap 1.6): compaction off the owner's critical path.
//
// Why: pi-durable compacts a conversation when a generation crosses a threshold, so the summary (about 100 s on the local
// model) lands exactly when the owner has just asked something: one 107 s compaction did, 2026-12-10. Here the agent
// compacts the owner's idle conversations itself, while nobody is waiting, so they come back small.
//
// What it does: every tick (default 60 s), when no owner or triage call has been queued or running for idleMs (the
// scheduler's idleFor) and the host reports no owner submission open, it compacts the owner conversation with the
// largest context above thresholdTokens that has not been used for recentMs (10 minutes), one at a time. The host's
// compact() uses pi-durable's public entry point Conversation.compact() (a MANUAL compaction task; harness/types.d.ts,
// "Admit a manual compaction task") and waits for the task to end; main.ts marks the conversation while it runs so the
// scheduler's classifier classes its summary request background, not owner (scheduler.ts idleCompacting).
//
// Rules worth knowing:
//   - Candidates: the owner's conversations only (classForConversation "owner"), never "watch" (the duties' conversation,
//     which classForConversation counts as owner), "triage" or "incident-*"; archived ones are left out by the host.
//   - A conversation is not tried again until it has been used since the last attempt or since its newest compaction
//     summary. Without this a conversation above the threshold but within pi-durable's keepRecentTokens (20,000 since the
//     compaction hotfix: nothing to cut, the task completes without a summary), or one still above the threshold after a
//     summary, would be picked at every tick. Attempts are kept in memory: after a restart each idle conversation may be
//     tried once more (the newest summary in its transcript still stops a repeat after a successful one).
//   - Limits: the gate is checked before the store is read and again just before compact(); an owner question that
//     arrives after that waits behind at most the one summary already holding the model slot (summaries are not
//     interrupted). The owner's cancel aborts the conversation's non-background tasks, this compaction included (pi-durable
//     creates a manual one as non-background); it is tried again after the next use.
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { classForConversation, type CallClass, type Scheduler } from "./scheduler.ts";

/** One conversation as the host reports it. lastUsedAt and lastCompactedAt are epoch ms (archive.ts lastActivity and
 *  lastCompaction); contextTokens is the estimated size of its next request. */
export type IdleCandidate = { id: string; name: string; contextTokens: number; lastUsedAt: number; lastCompactedAt?: number };
/** One conversation as listed BEFORE its context is read (fix round 1, I2): contextTokens may be left out, and then the
 *  compactor asks host.contextTokens(id) only for the conversations that pass every other rule. */
export type IdleListing = Omit<IdleCandidate, "contextTokens"> & { contextTokens?: number };
/** What the compactor needs from the agent (main.ts gives closures over the Harness; tests give fakes). */
export type IdleCompactorHost = {
	/** The candidates: the owner's conversations, archived ones already left out. Cheap: no context read. */ conversations(): Promise<IdleListing[]>;
	/** The context size of one conversation (the expensive read), asked only for survivors of the other rules; needed
	 *  when conversations() leaves contextTokens out. */ contextTokens?(id: string): Promise<number>;
	/** Compact one conversation and resolve when its compaction task has ended; { compacted: false } when there was
	 *  nothing to compact. Throws when the compaction failed. */ compact(id: string): Promise<void | { compacted: boolean }>;
	/** Extra guard: true while an owner submission is open (its run can sit in a tool call longer than the idle window, which the scheduler's idle check cannot see). The main protection, for owner and triage runs alike, is the scheduler's idle check: a run's own model calls keep idleFor(owner, triage) under idleMs. Optional. */ ownerBusy?: () => boolean;
};
export type IdleCompactorOptions = {
	/** Only conversations whose context is above this many tokens (default 32,768; see resolveIdleCompact). */ thresholdTokens: number;
	/** No owner or triage call queued or running for this long (default 300,000 ms). */ idleMs: number;
	/** Never a conversation used within this long (default 10 minutes). */ recentMs?: number;
	/** How often to look (default 60 s). */ tickMs?: number;
	/** Clock in epoch ms (tests inject one). */ now?: () => number;
	/** One-line log. */ log?: (m: string) => void;
};
// Fix round 1 (controller ruling on review I1): the brief's 12,000 tokens / 120 s gave no-op tasks below pi-durable's
// keepRecentTokens (20,000: nothing to cut) and ~100 s summaries that saved a few thousand tokens just above it, each one a
// window in which an owner question waits; and a 2-minute reading pause opened the gate. Now 32,768 tokens (below the
// background line, 40,960 with the deployed settings) and 5 minutes. waitMs bounds the wait for one compaction task.
export const IDLE_COMPACT_DEFAULTS = { thresholdTokens: 32_768, idleMs: 300_000, recentMs: 10 * 60_000, tickMs: 60_000, waitMs: 10 * 60_000 } as const;
/** The threshold is never below keepRecentTokens + this: under it a compaction has little or nothing to cut. */
export const IDLE_COMPACT_HEADROOM = 4096;
/** Bounds of AGENT_IDLE_COMPACT_IDLE_S (the same in model.sh). */
export const IDLE_S_MIN = 30, IDLE_S_MAX = 86_400;
/** The classes the compactor keeps out of the way of. Background work (the log sweep, other summaries) does not count. */
const WAIT_FOR: readonly CallClass[] = ["owner", "triage"];

/** AGENT_IDLE_COMPACT (model.conf; IDLE_COMPACT in the container): "0" off; "1", empty or unset on; anything else throws,
 *  so a typo stops the agent at start instead of quietly choosing. */
export function idleCompactEnabled(v: string | undefined): boolean {
	const s = (v ?? "").trim();
	if (s === "" || s === "1") return true;
	if (s === "0") return false;
	throw new Error(`AGENT_IDLE_COMPACT must be 0 or 1: "${s.slice(0, 20)}"`);
}
/** The compactor's threshold and idle period from the environment (AGENT_IDLE_COMPACT_THRESHOLD in tokens and
 *  AGENT_IDLE_COMPACT_IDLE_S in seconds; THRESHOLD and IDLE_S as the container sees them, passed in here) and the
 *  resolved keepRecentTokens of the harness's compaction settings. An unset or empty value takes its default; a value
 *  that is not a whole number, or an idle period outside 30 s to 1 day, throws (the agent stops at start, as model.sh
 *  would have refused it). A threshold below keepRecent + 4096 is raised to that floor and `raisedFrom` says so. */
export function resolveIdleCompact(raw: { threshold?: string; idleS?: string }, keepRecentTokens: number): { thresholdTokens: number; idleMs: number; raisedFrom?: number } {
	const num = (name: string, v: string | undefined, d: number): number => {
		const s = (v ?? "").trim();
		if (s === "") return d;
		if (!/^[0-9]{1,9}$/.test(s)) throw new Error(`${name} must be a whole number: "${s.slice(0, 20)}"`);
		return Number(s);
	};
	const configured = num("AGENT_IDLE_COMPACT_THRESHOLD", raw.threshold, IDLE_COMPACT_DEFAULTS.thresholdTokens);
	const idleS = num("AGENT_IDLE_COMPACT_IDLE_S", raw.idleS, IDLE_COMPACT_DEFAULTS.idleMs / 1000);
	if (idleS < IDLE_S_MIN || idleS > IDLE_S_MAX) throw new Error(`AGENT_IDLE_COMPACT_IDLE_S must be from ${IDLE_S_MIN} to ${IDLE_S_MAX} seconds: "${idleS}"`);
	const floor = keepRecentTokens + IDLE_COMPACT_HEADROOM;
	return configured < floor ? { thresholdTokens: floor, idleMs: idleS * 1000, raisedFrom: configured } : { thresholdTokens: configured, idleMs: idleS * 1000 };
}
/** The one start-up log line. */
export function idleCompactLine(enabled: boolean, o: { thresholdTokens: number; idleMs: number; recentMs?: number; raisedFrom?: number }): string {
	if (!enabled) return "idle compaction: off (AGENT_IDLE_COMPACT=0)";
	const recent = o.recentMs ?? IDLE_COMPACT_DEFAULTS.recentMs;
	const raised = o.raisedFrom === undefined ? "" : ` (raised from the configured ${o.raisedFrom}: never below keep-recent + ${IDLE_COMPACT_HEADROOM})`;
	return `idle compaction: on (owner conversations above ${o.thresholdTokens} tokens${raised}, after ${Math.round(o.idleMs / 1000)} s with no owner or triage call, unused for ${Math.round(recent / 60_000)} min; background slot)`;
}
/** Resolve with p, or reject after ms with a one-line message naming `what` (p is left running; its later rejection is
 *  swallowed so it cannot become an unhandled rejection). The timer is cleared either way. */
export function withTimeLimit<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	p.catch(() => undefined);
	const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end within ${Math.round(ms / 60_000)} min; left running`)), ms); });
	return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
/** May a conversation of this name be compacted by the compactor (R-e)? The owner's only, and never "watch". */
export function isIdleCompactName(name: string): boolean {
	return typeof name === "string" && name !== "watch" && classForConversation(name) === "owner";
}
/** The approximate size in tokens of a request over these model messages (pi-ai's estimator: the newest assistant usage
 *  plus estimates of the messages after it). Close to pi-durable's own threshold check (compaction.js estimateContext, not
 *  exported), except that pi-durable ignores usage recorded before the newest summary: right after a compaction a kept
 *  assistant message still carries its old, larger usage, so this overestimates until the next reply. Harmless here: a
 *  conversation compacted since its last use is not a candidate (pickIdleCandidate). */
export function contextTokens(messages: readonly unknown[]): number {
	return estimateContextTokens(messages as any).tokens;
}

/** May this listed conversation be compacted, size aside? An allowed name, a known last use at least recentMs ago, used
 *  since its newest summary and since the compactor's last attempt (`attempts`, id → epoch ms). Checked BEFORE any
 *  context is read (fix round 1, I2). */
export function idleEligible(c: IdleListing, o: IdleCompactorOptions, attempts: ReadonlyMap<string, number>, at: number): boolean {
	const recent = o.recentMs ?? IDLE_COMPACT_DEFAULTS.recentMs;
	if (!c || typeof c.id !== "string" || !isIdleCompactName(c.name)) return false;
	if (!Number.isFinite(c.lastUsedAt) || at - c.lastUsedAt < recent) return false;
	if (typeof c.lastCompactedAt === "number" && c.lastCompactedAt >= c.lastUsedAt) return false;
	const tried = attempts.get(c.id);
	return !(tried !== undefined && tried >= c.lastUsedAt);
}
/** The conversation to compact now, or undefined: the largest context above the threshold among the eligible ones
 *  (idleEligible). An unknown or unusable last use is never a candidate. */
export function pickIdleCandidate(list: IdleCandidate[], o: IdleCompactorOptions, attempts: ReadonlyMap<string, number>, at: number): IdleCandidate | undefined {
	let best: IdleCandidate | undefined;
	for (const c of list ?? []) {
		if (!idleEligible(c, o, attempts, at) || !Number.isFinite(c.contextTokens) || c.contextTokens <= o.thresholdTokens) continue;
		if (!best || c.contextTokens > best.contextTokens) best = c;
	}
	return best;
}

const oneLine = (e: any) => String(e?.message ?? e).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160);

/** The compactor with its tick exposed (tests drive tick(); startIdleCompactor runs it on a timer). tick() never throws
 *  and returns at once while a compaction is in flight (one at a time). */
export function createIdleCompactor(h: IdleCompactorHost, s: Scheduler, opts: IdleCompactorOptions): { tick(): Promise<void>; stop(): void } {
	const now = opts.now ?? (() => Date.now());
	const log = opts.log ?? (() => undefined);
	const attempts = new Map<string, number>();
	let inFlight = false, stopped = false;
	const idle = () => !stopped && s.idleFor(WAIT_FOR) >= opts.idleMs && !(h.ownerBusy?.() ?? false);
	async function tick() {
		if (inFlight || !idle()) return;
		inFlight = true;
		let pick: IdleCandidate | undefined;
		try {
			// Cheap listing first; the context (the expensive read) only for conversations that pass every other rule.
			const at = now();
			const survivors = (await h.conversations()).filter((c) => idleEligible(c, opts, attempts, at));
			const sized: IdleCandidate[] = [];
			for (const c of survivors) {
				if (typeof c.contextTokens === "number") { sized.push(c as IdleCandidate); continue; }
				if (!h.contextTokens) continue;
				try { sized.push({ ...c, contextTokens: await h.contextTokens(c.id) }); } catch { /* unreadable: skipped this tick */ }
			}
			pick = pickIdleCandidate(sized, opts, attempts, now());
			if (!pick || !idle()) return; // checked again: the store reads take time
			attempts.set(pick.id, now());
			if (attempts.size > 1000) attempts.clear(); // bounded; a cleared map costs at most one extra attempt each
			log(`idle compaction started: ${pick.name} (${pick.contextTokens} tokens, unused ${Math.round((now() - pick.lastUsedAt) / 60_000)} min)`);
			const t0 = now();
			const r = await h.compact(pick.id);
			const secs = Math.round((now() - t0) / 1000);
			log(r && r.compacted === false ? `idle compaction ${pick.name}: nothing to compact (${secs} s)` : `idle compaction ${pick.name}: done, summary submitted (${secs} s)`);
		} catch (e) {
			log(pick ? `idle compaction ${pick.name}: failed: ${oneLine(e)}` : `idle compaction: could not list conversations: ${oneLine(e)}`);
		} finally { inFlight = false; }
	}
	return { tick, stop: () => { stopped = true; } };
}

/** Start the idle compactor on an unref'd timer (it never keeps the process alive); returns a function that stops it. */
export function startIdleCompactor(h: IdleCompactorHost, s: Scheduler, opts: IdleCompactorOptions): () => void {
	const c = createIdleCompactor(h, s, opts);
	const timer = setInterval(() => { c.tick().catch(() => undefined); }, opts.tickMs ?? IDLE_COMPACT_DEFAULTS.tickMs);
	timer.unref?.();
	return () => { c.stop(); clearInterval(timer); };
}
