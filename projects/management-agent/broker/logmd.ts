// logmd.ts: reading LOG.md entries as plain text (RSI R0). Moved out of broker.ts unchanged so the Mac-side as-of reader
// (the agent's replay of its tools at a past time) can read a LOG.md without importing broker.ts, which STARTS a live broker.
// Node built-ins only (this file imports none at all; logInWindow comes from history-window.ts, which imports nothing):
// keep it that way, the self-test reads this source to check it.
export { logInWindow } from "./history-window.ts";

/** The most recent LOG.md entries, read the way scripts/log-append.py writes them: the file is grouped
 *  under "## YYYY-MM-DD" headings, and a day may end with reference material under "### " sub-headings
 *  (the hash table under 2026-11-29), which is skipped. An entry is a paragraph block. */
export function recentEntries(text: string, n: number): { day: string | null; text: string }[] {
	const out: { day: string | null; text: string }[] = [];
	let day: string | null = null, inRef = false, block: string[] = [];
	const flush = () => { if (block.length && !inRef) out.push({ day, text: block.join("\n") }); block = []; };
	for (const line of text.split("\n")) {
		if (line.startsWith("## ")) { flush(); day = line.slice(3).trim(); inRef = false; continue; }
		if (line.startsWith("### ")) { flush(); inRef = true; continue; }
		if (line.startsWith("# ")) { flush(); continue; }                 // the file title
		if (line.trim() === "") { flush(); continue; }
		block.push(line);
	}
	flush();
	// Preamble paragraphs before the first day heading are not entries (unless there are no headings).
	const dated = out.filter((e) => e.day !== null);
	return (dated.length ? dated : out).slice(-n);
}
