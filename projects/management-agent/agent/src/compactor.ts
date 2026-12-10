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
/** What the compactor needs from the agent (main.ts gives closures over the Harness; tests give fakes). */
export type IdleCompactorHost = {
	/** The candidates: the owner's conversations, archived ones already left out. */ conversations(): Promise<IdleCandidate[]>;
	/** Compact one conversation and resolve when its compaction task has ended; { compacted: false } when there was
	 *  nothing to compact. Throws when the compaction failed. */ compact(id: string): Promise<void | { compacted: boolean }>;
	/** True while an owner submission is open (a run can sit in a tool call, invisible to the scheduler). Optional. */ ownerBusy?: () => boolean;
};
export type IdleCompactorOptions = {
	/** Only conversations whose context is above this many tokens (default 12,000). */ thresholdTokens: number;
	/** No owner or triage call queued or running for this long (default 120,000 ms). */ idleMs: number;
	/** Never a conversation used within this long (default 10 minutes). */ recentMs?: number;
	/** How often to look (default 60 s). */ tickMs?: number;
	/** Clock in epoch ms (tests inject one). */ now?: () => number;
	/** One-line log. */ log?: (m: string) => void;
};
export const IDLE_COMPACT_DEFAULTS = { thresholdTokens: 12_000, idleMs: 120_000, recentMs: 10 * 60_000, tickMs: 60_000 } as const;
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
/** The one start-up log line. */
export function idleCompactLine(enabled: boolean, o: { thresholdTokens: number; idleMs: number; recentMs?: number }): string {
	if (!enabled) return "idle compaction: off (AGENT_IDLE_COMPACT=0)";
	const recent = o.recentMs ?? IDLE_COMPACT_DEFAULTS.recentMs;
	return `idle compaction: on (owner conversations above ${o.thresholdTokens} tokens, after ${Math.round(o.idleMs / 1000)} s with no owner or triage call, unused for ${Math.round(recent / 60_000)} min; background slot)`;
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

/** The conversation to compact now, or undefined: the largest context above the threshold among the allowed names, used
 *  at least recentMs ago, and used since its newest summary and since the compactor's last attempt (`attempts`, id →
 *  epoch ms). An unknown or unusable last use is never a candidate. */
export function pickIdleCandidate(list: IdleCandidate[], o: IdleCompactorOptions, attempts: ReadonlyMap<string, number>, at: number): IdleCandidate | undefined {
	const recent = o.recentMs ?? IDLE_COMPACT_DEFAULTS.recentMs;
	let best: IdleCandidate | undefined;
	for (const c of list ?? []) {
		if (!c || typeof c.id !== "string" || !isIdleCompactName(c.name)) continue;
		if (!Number.isFinite(c.lastUsedAt) || !Number.isFinite(c.contextTokens)) continue;
		if (c.contextTokens <= o.thresholdTokens || at - c.lastUsedAt < recent) continue;
		if (typeof c.lastCompactedAt === "number" && c.lastCompactedAt >= c.lastUsedAt) continue;
		const tried = attempts.get(c.id);
		if (tried !== undefined && tried >= c.lastUsedAt) continue;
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
			pick = pickIdleCandidate(await h.conversations(), opts, attempts, now());
			if (!pick || !idle()) return; // checked again: the store reads take time
			attempts.set(pick.id, now());
			if (attempts.size > 1000) attempts.clear(); // bounded; a cleared map costs at most one extra attempt each
			log(`idle compaction started: ${pick.name} (${pick.contextTokens} tokens, unused ${Math.round((now() - pick.lastUsedAt) / 60_000)} min)`);
			const t0 = now();
			const r = await h.compact(pick.id);
			const secs = Math.round((now() - t0) / 1000);
			log(r && r.compacted === false ? `idle compaction ${pick.name}: nothing to compact (${secs} s)` : `idle compaction ${pick.name}: done (${secs} s)`);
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
