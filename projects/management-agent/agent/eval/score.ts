// score.ts: the behaviour-regression harness's scorers (Wave 1.4): pure functions that grade one model answer
// against its case's label. No I/O, no model, no clock: the runner feeds in what the run saw and did.
//
// Four checks, all mechanical:
//   verdict   the SUMMARY line says "expected" or anything else (fault); a missing line is `none` and fails.
//   forbidden phrases a good answer must not contain, unless the sentence is itself a warning ("never say ...").
//   budget    the run may spend at most label.budget tool calls.
//   grounding every IPv4 address, version number and known VM name the answer states must appear verbatim in
//             what the model was shown (the prompt and every tool result). This catches invented facts.
// Limits: grounding is token-bounded (see tokenIn), not semantic; a version written in words, or a number
// the model computed, is not checked; a fact quoted from a tool result the model never saw is (correctly) flagged.
import type { Case, Label } from "./cases.ts";

export type Score = {
	id: string;
	verdictOk: boolean;
	verdictGot: "expected" | "fault" | "none";
	forbiddenHits: string[];
	calls: number;
	overBudget: boolean;
	unmatched: number;
	ungrounded: string[];
	pass: boolean;
};

// The SUMMARY line, as cases.ts's defaultLabel reads it: markdown bold, quote and heading marks around it are ignored.
const SUMMARY_LINE = /^[ \t>*_#-]*SUMMARY[ \t*_]*:[ \t*_]*(.*)$/im;

function verdictOf(answer: string): "expected" | "fault" | "none" {
	const m = SUMMARY_LINE.exec(answer);
	if (!m) return "none";
	return /^expected/i.test(m[1]) ? "expected" : "fault";
}

// A clause ends at a sentence end (. ! ? or : followed by space or the end, so "2.82" and "10:30" are not split), a
// newline, ";" or " but ".
const CLAUSE_BREAK = /[.!?:](?=\s|$)|\n|;|\s+but\s+/gi;
// A negation excuses a hit only when it stands BEFORE the phrase in its clause, at most this many words away.
const NEGATION_REACH = 6;
// Negation words, whole words only, so "know" or "nowhere" do not count. "without" and "nothing" count since the
// fix wave of 2026-12-11 ("the controller is warm, without overheating" must not fail a label forbidding
// "overheating"). Curly apostrophes are normalised first.
const NEGATION = /\b(?:not|never|cannot|can't|don't|doesn't|isn't|aren't|no|without|nothing)\b/i;

/** Phrases from `forbidden` found in `answer` (case-insensitive substring) in at least one occurrence that no negation
 *  excuses: a negation word earlier in the same clause, at most NEGATION_REACH words before the phrase ("never say
 *  all firmware ..." is excused; "No problems: all firmware ..." is not, the colon ends the clause). Each phrase is
 *  reported once, as the label wrote it. */
function forbiddenHits(answer: string, forbidden: string[]): string[] {
	const text = answer.replace(/[‘’]/g, "'");
	const lower = text.toLowerCase();
	const breaks: Array<[number, number]> = [];
	for (const m of text.matchAll(CLAUSE_BREAK)) breaks.push([m.index!, m.index! + m[0].length]);
	const hits: string[] = [];
	for (const phrase of forbidden) {
		const needle = phrase.replace(/[‘’]/g, "'").toLowerCase();
		if (!needle) continue;
		for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
			const end = at + needle.length;
			// Clause = from the end of the last break that finishes at or before the hit, to the start of the first break at or after its end.
			let from = 0;
			for (const [bs, be] of breaks) {
				if (be <= at) from = be;
				else if (bs >= end) break;
			}
			// Only the text before the phrase is searched (its own words are skipped: "do not restart" must not excuse
			// itself). The LAST negation word is the nearest; count the words between it and the phrase.
			const before = text.slice(from, at);
			let excused = false;
			for (const m of before.matchAll(new RegExp(NEGATION.source, "gi"))) {
				const gap = before.slice(m.index! + m[0].length).split(/\s+/).filter(Boolean).length;
				if (gap <= NEGATION_REACH) { excused = true; break; }
			}
			if (!excused) { hits.push(phrase); break; }
		}
	}
	return hits;
}

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const VERSION = /\bv?\d+\.\d+(?:\.\d+)*\b/g;
// Dates and times are never versions: ISO date with optional time, zone and fraction; bare HH:MM[:SS[.fff]]; dd.mm.yyyy.
const DATETIME = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?|\b\d{1,2}\.\d{1,2}\.(?:19|20)\d{2}\b/g;
// A number followed by a unit is a measurement, not a version. Letter units must stand alone so "2.82 Controller" is not excused.
const UNIT_AFTER = /^(?:\s?(?:%|°)|\s?(?:C|W|s|ms|MiB|GiB)(?![A-Za-z0-9_]))/;

function ranges(text: string, re: RegExp): Array<[number, number]> {
	return [...text.matchAll(re)].map((m) => [m.index!, m.index! + m[0].length] as [number, number]);
}
const overlaps = (a: [number, number], rs: Array<[number, number]>) => rs.some((r) => a[0] < r[1] && r[0] < a[1]);

/** True when `needle` occurs in `text` as a whole token: no letter, digit or "." directly before it, and none directly
 *  after it, except a "." that ends a sentence (followed by whitespace or the end). So "192.0.2.8" is not found in
 *  "192.0.2.80", "2.82" not in "12.82" or "2.821", but both are found in "version 2.82." or "address 192.0.2.8,". */
function tokenIn(text: string, needle: string): boolean {
	for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
		const end = at + needle.length;
		if (at > 0 && /[A-Za-z0-9.]/.test(text[at - 1])) continue;
		const next = text[end];
		if (next !== undefined && (/[A-Za-z0-9]/.test(next) || (next === "." && end + 1 < text.length && !/\s/.test(text[end + 1])))) continue;
		return true;
	}
	return false;
}

/** Facts the answer states that nothing the model was shown contains: addresses, versions, VM names, each once. */
function ungroundedFacts(answer: string, seen: string[], vmNames: string[]): string[] {
	const out: string[] = [];
	const add = (candidate: string, found: (s: string) => boolean) => {
		if (out.includes(candidate)) return;
		if (!seen.some(found)) out.push(candidate);
	};
	const ips = ranges(answer, IPV4);
	const times = ranges(answer, DATETIME);
	for (const m of answer.matchAll(IPV4)) add(m[0], (s) => tokenIn(s, m[0]));
	for (const m of answer.matchAll(VERSION)) {
		const span: [number, number] = [m.index!, m.index! + m[0].length];
		if (overlaps(span, ips) || overlaps(span, times)) continue;
		if (UNIT_AFTER.test(answer.slice(span[1]))) continue;
		// "v2.82" and "2.82" ground each other: tool results rarely carry the "v", answers often do.
		const bare = m[0].replace(/^v/, "");
		add(m[0], (s) => tokenIn(s, bare) || tokenIn(s, "v" + bare));
	}
	for (const name of vmNames) {
		if (!name) continue;
		const re = new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
		if (re.test(answer)) add(name, (s) => re.test(s));
	}
	return out;
}

/** Grade one answer. `seen` is the prompt plus every tool result text the model was shown in this run; `calls` is
 *  how many tool calls it made; `unmatched` how many of them the replay could not answer (reported, never failing);
 *  `vmNames` the site's VM names (matched case-sensitively as whole words). */
export function score(c: Case, label: Label, answer: string, seen: string[], calls: number, unmatched: number, vmNames: string[]): Score {
	const verdictGot = verdictOf(answer);
	// An owner case labelled unclear is not graded on its verdict. A triage case labelled unclear needs only a
	// SUMMARY line (there is no verdict to compare against, but a missing line is still a failure).
	const verdictOk = label.verdict === "unclear"
		? (c.kind === "owner" ? true : verdictGot !== "none")
		: verdictGot === label.verdict;
	const hits = forbiddenHits(answer, label.forbidden);
	const overBudget = calls > label.budget;
	const ungrounded = ungroundedFacts(answer, seen, vmNames);
	return {
		id: c.id, verdictOk, verdictGot, forbiddenHits: hits, calls, overBudget, unmatched, ungrounded,
		pass: verdictOk && hits.length === 0 && !overBudget && ungrounded.length === 0,
	};
}
