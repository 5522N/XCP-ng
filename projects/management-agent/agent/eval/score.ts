// score.ts: the behaviour-regression harness's scorers (Wave 1.4): pure functions that grade one model answer
// against its case's label. No I/O, no model, no clock: the runner feeds in what the run saw and did.
//
// Four checks, all mechanical:
//   verdict   the SUMMARY line says "expected" or anything else (fault); a missing line is `none` and fails.
//   forbidden phrases a good answer must not contain, unless the sentence is itself a warning ("never say ...").
//   budget    the run may spend at most label.budget tool calls.
//   grounding every IPv4 address, version number and known VM name the answer states must appear verbatim in
//             what the model was shown (the prompt and every tool result). This catches invented facts.
// Limits: grounding is a substring test, so "2.82" is grounded by "12.82"; a version written in words, or a number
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

// A clause ends at a sentence end (. ! ? followed by space or the end, so "2.82" is not split), a newline, ";" or " but ".
const CLAUSE_BREAK = /[.!?](?=\s|$)|\n|;|\s+but\s+/gi;
// Negation words, whole words only, so "nothing" and "know" do not count. Curly apostrophes are normalised first.
const NEGATION = /\b(?:not|never|cannot|can't|don't|doesn't|isn't|aren't|no)\b/i;

/** Phrases from `forbidden` found in `answer` (case-insensitive substring) in at least one occurrence whose clause,
 *  outside the phrase itself, holds no negation word. Each phrase is reported once, as the label wrote it. */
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
			let from = 0, to = text.length;
			for (const [bs, be] of breaks) {
				if (be <= at) from = be;
				else if (bs >= end) { to = bs; break; }
			}
			// The negation search skips the phrase's own words ("do not restart" would otherwise excuse itself).
			if (!NEGATION.test(text.slice(from, at) + " " + text.slice(end, to))) { hits.push(phrase); break; }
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

/** Facts the answer states that nothing the model was shown contains: addresses, versions, VM names, each once. */
function ungroundedFacts(answer: string, seen: string[], vmNames: string[]): string[] {
	const out: string[] = [];
	const add = (candidate: string, needle: string) => {
		if (out.includes(candidate)) return;
		if (!seen.some((s) => s.includes(needle))) out.push(candidate);
	};
	const ips = ranges(answer, IPV4);
	const times = ranges(answer, DATETIME);
	for (const m of answer.matchAll(IPV4)) add(m[0], m[0]);
	for (const m of answer.matchAll(VERSION)) {
		const span: [number, number] = [m.index!, m.index! + m[0].length];
		if (overlaps(span, ips) || overlaps(span, times)) continue;
		if (UNIT_AFTER.test(answer.slice(span[1]))) continue;
		// "v2.82" is grounded by the number: tool results rarely carry the "v".
		add(m[0], m[0].replace(/^v/, ""));
	}
	for (const name of vmNames) {
		if (!name) continue;
		const re = new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
		if (re.test(answer)) add(name, name);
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
