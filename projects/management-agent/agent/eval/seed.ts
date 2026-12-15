// seed.ts: a text-to-seed function for the eval's seeded statistics (RSI R1 Task 3, design 2026-12-15-rsi-r1-lesson-trials,
// section 1: "the seeded bootstrap interval from stats.ts, same seed rule as R0, keyed by lesson and night").
//
// stats.ts takes a numeric seed; a lesson trial needs one that is fixed for a (lesson, night) pair, so the same night's runs
// always give the same interval and a verdict can be reproduced. This is a separate file ON PURPOSE: stats.ts is part of
// run.ts's SCORER_VERSION, and adding a helper there would move the scorer version (making every stored line stale) for no
// change in scoring. PURE: no I/O, no clock.

/** FNV-1a 32-bit offset basis and prime (the published constants). */
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * FNV-1a over the UTF-8 BYTES of `text` (not its UTF-16 code units, so a lesson id or night written by any tool hashes the
 * same), as an unsigned 32-bit integer. The empty string gives the offset basis 0x811c9dc5. Not for anything secret: it only
 * spreads seeds. Trials call it as `seedOf(lessonId + "|" + night)`.
 */
export function seedOf(text: string): number {
	let h = FNV_OFFSET;
	for (const b of Buffer.from(String(text), "utf8")) {
		h ^= b;
		h = Math.imul(h, FNV_PRIME) >>> 0;
	}
	return h >>> 0;
}
