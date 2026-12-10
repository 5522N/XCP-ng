// compaction.ts: the harness's compaction thresholds, as pure functions (kept out of main.ts so tests can import them).
//
// pi-durable compacts a conversation by two thresholds (dist/harness/generation.js):
//   blocking   = contextWindow - reserveTokens        above this a run waits for a compaction (the owner's question waits)
//   background = blocking - backgroundTokens          above this a compaction starts in the background; 0 disables it
// pi-durable's defaults (reserve 16384, background 32768) put background compaction at 16384 tokens of a 65536 window,
// so conversations compacted very often (one 107 s compaction landed on an owner question, 2026-12-10). The agent now
// sets them from model.conf (AGENT_COMPACT_RESERVE / _BACKGROUND / _KEEP_RECENT; defaults 12288 / 12288 / 20000), which
// for a 65536 window gives blocking at 53248 and background at 40960.
//
// Limits (the same ones model.sh enforces, so a bad value stops `up.sh` before the container starts):
//   reserve >= the longest reply (an answer always fits), background >= 0, reserve + background < context (the
//   background threshold stays above zero), keepRecent a whole number below the blocking threshold.

export const DEFAULT_RESERVE = 12288;
export const DEFAULT_BACKGROUND = 12288;
export const DEFAULT_KEEP_RECENT = 20000;

export type CompactionPolicy = { reserveTokens: number; backgroundTokens: number; keepRecentTokens: number };

/** The two thresholds in tokens for a context window; `background` is 0 when background compaction is off. */
export function compactionThresholds(context: number, reserve: number, background: number): { blocking: number; background: number } {
	const blocking = context - reserve;
	return { blocking, background: background > 0 ? blocking - background : 0 };
}

/**
 * Check the three settings against the context window and the longest reply and return them as the harness's
 * settings. `raw` values are strings (the environment) or numbers; an unset or empty one takes its default.
 * Throws an Error naming the setting and the rule on the first violation.
 */
export function resolveCompaction(context: number, maxTokens: number, raw: { reserve?: string | number; background?: string | number; keepRecent?: string | number } = {}): CompactionPolicy {
	const num = (name: string, v: string | number | undefined, d: number): number => {
		if (v === undefined || v === "") return d;
		const s = String(v).trim();
		if (!/^[0-9]{1,9}$/.test(s)) throw new Error(`${name} must be a whole number of tokens: "${s}"`);
		return Number(s);
	};
	const reserveTokens = num("AGENT_COMPACT_RESERVE", raw.reserve, DEFAULT_RESERVE);
	const backgroundTokens = num("AGENT_COMPACT_BACKGROUND", raw.background, DEFAULT_BACKGROUND);
	const keepRecentTokens = num("AGENT_COMPACT_KEEP_RECENT", raw.keepRecent, DEFAULT_KEEP_RECENT);
	if (reserveTokens < maxTokens) throw new Error(`AGENT_COMPACT_RESERVE (${reserveTokens}) must be at least the longest reply (${maxTokens}) so an answer always fits`);
	if (reserveTokens + backgroundTokens >= context) throw new Error(`AGENT_COMPACT_RESERVE + AGENT_COMPACT_BACKGROUND (${reserveTokens + backgroundTokens}) must be below the context window (${context})`);
	if (keepRecentTokens >= context - reserveTokens) throw new Error(`AGENT_COMPACT_KEEP_RECENT (${keepRecentTokens}) must be below the blocking threshold (${context - reserveTokens})`);
	return { reserveTokens, backgroundTokens, keepRecentTokens };
}

/** The one start-up log line. */
export function compactionLine(context: number, p: CompactionPolicy): string {
	const t = compactionThresholds(context, p.reserveTokens, p.backgroundTokens);
	return `compaction: blocking at ${t.blocking}, ${t.background > 0 ? `background at ${t.background}` : "background off"} tokens (context ${context}), keep recent ${p.keepRecentTokens}`;
}
