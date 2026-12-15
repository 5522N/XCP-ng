// trials.ts: the lesson-trial engine (RSI R1 Task 3; design docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md,
// sections 1-3 and "Resolved after the builder check" items 2-6). PURE: no clock, no file reads, no model, no network. The
// runner (run.ts --trial) and the nightly's trial step (Task 4) do the I/O and call these functions.
//
// A TRIAL tests one lesson L (an open draft, or a current or suspended confirmed entry) on its TRIAL CASES: the recorded triage
// cases whose alerts L's match fits (the broker's own matcher, as the R0 memory replay uses it: memory-asof.ts matchEntries with
// the world record's fingerprints and scopes, RSI R1 E6), never the case or cases L came from, at most TRIAL_CASE_MAX, newest
// first. Each case runs in two variants that differ in the CONFIRMED MEMORY section alone:
//   kind entry     (a draft, or a current entry)  with = the as-of context plus L;       without = the as-of context without L
//   kind reinstate (a suspended entry, or a reinstate draft)  with = its head shown as current; without = not shown
//   kind supersede (a draft)                      with = the new content in place of the target; without = the target
//   kind retract   (a draft)                      with = the target removed;              without = the target present
// "The as-of context" is what the R0 memory run serves a case (memory-asof.ts memoryLinesFor: the entries current at the case's
// time that match its alerts), with every line of L's chain taken out first, so the difference between the variants is L alone.
// The shown entry is added whatever its date: a lesson written after the incident is exactly what a trial asks about.
// A draft is rendered under a synthetic id the agent's memory view accepts (m<largest id in the copy + 1>, author "owner",
// Ruling P2): never written to any file.
//
// The verdict (section 2) is the paired per-case difference in pass rate, with minus without, over the OPEN cases, with the
// seeded bootstrap interval of stats.ts; sealed cases give one separate aggregate, and count for the floor rule.
//
// Imports: the broker's pure memory module (no I/O at import), the eval's own pure helpers and the agent's memory view.
import { batchHash, currentOf, foldHeads, suspendedOf, ZERO_HASH, type MemoryContent, type MemoryDraft, type MemoryEntry, type MemoryKind, type MemoryMatch } from "../../broker/memory.ts";
import { caseTime, currentAsOf, matchEntries, scopeByName, withWorldAlerts, type AsOfAlert } from "./memory-asof.ts";
import { caseAt, parseTriagePrompt, promptFor } from "./replay.ts";
import { loadCaseWorld, worldAlertsOf, worldVmNames } from "./world-replay.ts";
import { pairedDiff } from "./stats.ts";
import { flat, EVIDENCE_LINE_MAX, MEMORY_CONTEXT_MAX, MEMORY_NONE, memoryFacts, memorySectionLines } from "../src/memory-view.ts";
import type { Case, Label } from "./cases.ts";
// RSI R1 ruling T3b: a trial case must count as reviewed under R0's own rule (the one the summaries use). review.ts reads
// files only in its own functions; importing it runs nothing, and only its pure predicate is used here.
import { countsAsReviewed, type SpotCheck } from "./review.ts";
import type { ScoreV2 } from "./score.ts";
import type { WorldSnapshot } from "../src/world.ts";

/** At most this many trial cases per lesson per night (plan Global Constraints). */
export const TRIAL_CASE_MAX = 8;
/** Runs per variant per case (one R0 block). */
export const TRIAL_RUNS = 5;
/** The sealed aggregate needs at least this many sealed cases, else "too few" (section 2). */
export const SEALED_TRIAL_MIN = 3;
/** Floor rule: on one case at least this many "with" runs break a hard floor while no "without" run does. */
export const FLOOR_WITH_MIN = 2;

export type LessonKind = "entry" | "supersede" | "retract" | "reinstate";
/**
 * One lesson to trial. `id` is the draft's (d<n>) or the confirmed head's (m<n>). `target` names the entry a supersede, retract
 * or reinstate acts on (for a suspended confirmed entry, trialled as "reinstated", it is the entry's own id). `match` is the
 * content's match. `origin` is what the lesson came from (section 1): the conversations and submissions of its draft(s), the
 * evidence alert lines and plan ids (`plans` also holds the lesson's own plans: a draftless entry's only origin join). `hash`
 * is the broker's batchHash over the one item (kind, target, content), so the broker can recompute it (Task 5). `at` is when
 * the lesson was written (the draft's or head's time; the synthetic entry's date). `originKnown` (ruling T3a) is false when the
 * origin is empty (a seeded or Claude Code entry with no draft and no plans): such a lesson IS trialled on every matching case,
 * one of which may be the incident it was written from, so every surface marks its verdict "origin unknown".
 */
export type Lesson = {
	id: string; kind: LessonKind; target?: string; match: MemoryMatch; content: MemoryContent;
	origin: { conversations: string[]; submissions: string[]; alerts: string[]; plans: string[] }; originKnown: boolean; hash: string; at: string;
	/** ruling T3e: for a supersede, the TARGET's match (a case either match fits is a trial case); not part of the hash */ targetMatch?: MemoryMatch;
};
/** True when the origin names anything to exclude by (ruling T3a). */
export const originKnownOf = (o: Lesson["origin"]): boolean => o.conversations.length + o.submissions.length + o.alerts.length + o.plans.length > 0;

const idNum = (id: string): number => Number(id.slice(1));
const LESSON_KINDS: readonly LessonKind[] = ["entry", "supersede", "retract", "reinstate"];
const contentOf = (x: MemoryContent): MemoryContent => ({ match: x.match, title: x.title, cause: x.cause, fix: x.fix, plans: [...(x.plans ?? [])], refs: [...(x.refs ?? [])] });

/** The lesson's content hash (the broker's batchHash over ONE item: kind, target, match, title, cause, fix, plans, refs). */
export function lessonHash(kind: LessonKind, target: string | undefined, content: MemoryContent): string {
	return batchHash([{ kind: kind as MemoryKind, ...(target ? { target } : {}), ...contentOf(content) }]);
}

/** Every line of the chain `id` belongs to (its root and every supersede, retract, suspend and reinstate after it), by id. */
export function chainOf(all: readonly MemoryEntry[], id: string): Set<string> {
	const rootOf = new Map<string, string>();
	for (const e of all) { const r = e.kind === "entry" ? e.id : rootOf.get(String(e.target)); if (r !== undefined) rootOf.set(e.id, r); }
	const root = rootOf.get(id);
	return new Set(root === undefined ? [] : all.filter((e) => rootOf.get(e.id) === root).map((e) => e.id));
}

const uniq = (xs: Iterable<string>): string[] => [...new Set([...xs].filter((x) => typeof x === "string" && x.length > 0))];

/** The origin of a set of drafts (their conversations, submissions, evidence alert lines and plan ids), plus `plans`. */
function originOf(drafts: readonly MemoryDraft[], plans: readonly string[]): Lesson["origin"] {
	return {
		conversations: uniq(drafts.map((d) => d.source?.conversation)),
		submissions: uniq(drafts.map((d) => (d.source?.submission === undefined ? "" : String(d.source.submission)))),
		alerts: uniq(drafts.flatMap((d) => d.evidence?.alerts ?? [])),
		plans: uniq([...drafts.flatMap((d) => d.evidence?.plans ?? []), ...plans]),
	};
}

/** Two origins as one (each list deduplicated, the first's items first). */
function mergeOrigin(a: Lesson["origin"], b: Lesson["origin"]): Lesson["origin"] {
	return { conversations: uniq([...a.conversations, ...b.conversations]), submissions: uniq([...a.submissions, ...b.submissions]), alerts: uniq([...a.alerts, ...b.alerts]), plans: uniq([...a.plans, ...b.plans]) };
}

/**
 * The lessons to trial: every OPEN draft (oldest first, by draft number), then every current confirmed entry and every
 * suspended one (by id; a suspended entry is trialled as kind "reinstate", section 6 / Resolved item 8). `drafts` should be
 * ALL drafts (any status): a confirmed entry's origin is found through the drafts its chain's lines name (`draft`), and those
 * are confirmed, not open. A supersede, retract or reinstate draft whose target is no longer a head it can act on (retracted,
 * or a reinstate of an entry that is no longer suspended) is left out: it could not be confirmed either. The queue's order
 * by earlier verdicts is the nightly's (Task 4).
 */
export function lessonsFrom(drafts: readonly MemoryDraft[], entries: readonly MemoryEntry[]): Lesson[] {
	const current = currentOf(entries), suspended = suspendedOf(entries);
	const heads = new Map([...current, ...suspended].map((e) => [e.id, e]));
	const isSuspended = new Set(suspended.map((e) => e.id));
	const out: Lesson[] = [];
	const byDraft = new Map(drafts.map((d) => [d.id, d]));
	// Every head's origin (through the drafts its chain's lines name, plus its own plans), worked out first: a draft with a target
	// inherits its target's (controller's ruling T4a, below).
	const headOrigin = new Map<string, Lesson["origin"]>();
	for (const h of [...current, ...suspended]) {
		const chain = chainOf(entries, h.id);
		const from = entries.filter((e) => chain.has(e.id) && typeof e.draft === "string").map((e) => byDraft.get(e.draft!)).filter((d): d is MemoryDraft => !!d);
		headOrigin.set(h.id, originOf(from, contentOf(h).plans));
	}
	const open = drafts.filter((d) => d.status === "open" && /^d[1-9]\d*$/.test(d.id) && LESSON_KINDS.includes(d.kind as LessonKind)).sort((a, b) => idNum(a.id) - idNum(b.id));
	for (const d of open) {
		const kind = d.kind as LessonKind;
		if (kind !== "entry") {
			if (typeof d.target !== "string" || !heads.has(d.target)) continue;
			if (kind === "reinstate" && !isSuspended.has(d.target)) continue;
		}
		const content = contentOf(d);
		const own = originOf([d], content.plans);
		// Controller's ruling T4a: a supersede, retract or reinstate draft is measured on cases its TARGET fits too (the "without"
		// variant shows the target), so the incident the target came from must be excluded as well: the draft's origin is its own
		// merged with its target's, and its origin counts as known only when the target's is known.
		const tOrigin = kind !== "entry" ? headOrigin.get(d.target!) : undefined;
		const origin = tOrigin ? mergeOrigin(own, tOrigin) : own;
		const originKnown = originKnownOf(origin) && (tOrigin ? originKnownOf(tOrigin) : true);
		const targetMatch = kind === "supersede" ? heads.get(d.target!)!.match : undefined;
		out.push({ id: d.id, kind, ...(kind !== "entry" ? { target: d.target } : {}), match: content.match, content, origin, originKnown, hash: lessonHash(kind, kind !== "entry" ? d.target : undefined, content), at: d.at, ...(targetMatch ? { targetMatch } : {}) });
	}
	for (const h of [...current, ...suspended].sort((a, b) => idNum(a.id) - idNum(b.id))) {
		const content = contentOf(h);
		const kind: LessonKind = isSuspended.has(h.id) ? "reinstate" : "entry";
		const target = kind === "reinstate" ? h.id : undefined;
		const origin = headOrigin.get(h.id)!;
		out.push({ id: h.id, kind, ...(target ? { target } : {}), match: content.match, content, origin, originKnown: originKnownOf(origin), hash: lessonHash(kind, target, content), at: h.at });
	}
	return out;
}

/**
 * loadCaseWorld for the TRIAL path (controller's ruling T4b): for a sealed case, world-replay.ts's warning lines (they name the
 * snapshot file and the case id) are held back and replaced by ONE line that says only "a sealed case", since the nightly's log
 * is read outside the eval folder. The loading rules are world-replay.ts's own, unchanged (that file is part of SCORER_VERSION
 * and is not edited): its stderr writes are captured for the duration of this synchronous call. An open case's warnings pass
 * through as they are. The baseline path keeps calling loadCaseWorld directly.
 */
export function caseWorldFor(c: Case, dir: string, sealed: boolean): ReturnType<typeof loadCaseWorld> {
	if (!sealed) return loadCaseWorld(c, dir);
	const held: string[] = [];
	const write = process.stderr.write;
	(process.stderr as any).write = (chunk: unknown) => { held.push(String(chunk)); return true; };
	let r: ReturnType<typeof loadCaseWorld>;
	try { r = loadCaseWorld(c, dir); } finally { (process.stderr as any).write = write; }
	if (held.length) process.stderr.write("eval: the world snapshot of a sealed case does not load or does not belong to it; that case replays as tape only\n");
	return r;
}

/** A case's alerts as the R0 memory replay reads them (with the world record's fingerprints and scopes), or null when the case
 *  is not a triage prompt that parses (it has no alerts, so no lesson can fit it). */
function alertsOf(c: Case, world: WorldSnapshot | null | undefined): { alerts: AsOfAlert[]; scope?: (a: AsOfAlert) => string } | null {
	const p = c.kind === "triage" ? parseTriagePrompt(c.prompt) : null;
	if (!p || !p.alerts.length) return null;
	if (!world) return { alerts: p.alerts };
	return { alerts: withWorldAlerts(p.alerts, worldAlertsOf(world)), scope: scopeByName(worldVmNames(world)) };
}

/** An entry line for the matcher and the view (never written). */
function asEntry(id: string, kind: "entry" | "supersede", target: string | undefined, content: MemoryContent, author: "owner" | "claude-code", at: string): MemoryEntry {
	return { id, kind, ...(target ? { target } : {}), ...contentOf(content), author, at, prev: ZERO_HASH, hash: ZERO_HASH };
}

/** Folded for the alert-line comparison: flattened as an evidence line is (memory-view flat, EVIDENCE_LINE_MAX), lower-case. */
const foldLine = (t: string, n = EVIDENCE_LINE_MAX): string => flat(t, n).toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Is `c` one the lesson came from (so it may never be a trial case)? Any of: the case's `source`, `world` or
 * `meta.conversation` is one of the origin's conversations or submissions (compared as strings: a draft's submission is a
 * number, a case's source a string); one of the case's alert texts (from the prompt or the world record) CONTAINS an origin
 * evidence line, both flattened as an evidence line is (controls and tabs become spaces, runs of spaces fold) and lower-cased,
 * so equal, upper-case, re-spaced and superset texts all exclude (fix round 1, Review Focus 1 variants), and a line cut at
 * EVIDENCE_LINE_MAX is a prefix of the full text; or the case's prompt, reference or recorded calls name one of the origin's
 * plan ids. A matching alert line excludes the case even when its conversation differs. Errs on the side of excluding.
 */
export function isOriginCase(l: Lesson, c: Case, world?: WorldSnapshot | null): boolean {
	const keys = new Set([...l.origin.conversations, ...l.origin.submissions].map(String));
	for (const k of [c.source, c.world, c.meta?.conversation]) if (typeof k === "string" && keys.has(k)) return true;
	const lines = l.origin.alerts.map((a) => foldLine(a)).filter(Boolean);
	if (lines.length) {
		const p = c.kind === "triage" ? parseTriagePrompt(c.prompt) : null;
		const texts = [...(p?.alerts ?? []).map((a) => a.text), ...(worldAlertsOf(world ?? null) ?? []).map((a) => a.text)];
		for (const t of texts) {
			const full = foldLine(String(t), 4000);
			if (lines.some((ln) => full.includes(ln))) return true;
		}
	}
	if (l.origin.plans.length) {
		const hay = [c.prompt, c.reference, JSON.stringify(c.calls ?? [])].join("\n");
		if (l.origin.plans.some((pl) => new RegExp(`(?<![a-z0-9-])${escapeRe(pl)}(?![a-z0-9])`).test(hay))) return true;
	}
	return false;
}

/**
 * The lesson's trial cases: the triage cases that COUNT AS REVIEWED (ruling T3b: review.ts countsAsReviewed over `review.labels`
 * and `review.spot`, R0's rule: an owner label always, a delegated one only while the owner's spot-checks agree), whose alerts L's match fits (pattern or fingerprint, through the same alerts and
 * scope function as the R0 memory replay; no as-of filter on L), minus every origin case (isOriginCase), newest first by
 * replay.ts caseAt (ties by id), sealed and open alike, at most `max`. `sealed` holds the sealed case ids; `worldOf` gives a
 * case's world snapshot (the caller loads it; absent: every alert is "host" and has no recorded fingerprint). For a supersede
 * the new content's match OR the target's (`targetMatch`) picks a case (ruling T3e).
 */
export type TrialReview = { labels: ReadonlyMap<string, Label>; spot: readonly SpotCheck[] };
export function trialCases(l: Lesson, cases: readonly Case[], sealed: ReadonlySet<string>, review: TrialReview, max = TRIAL_CASE_MAX, worldOf?: (c: Case) => WorldSnapshot | null): { id: string; sealed: boolean }[] {
	// Ruling T3e: a supersede is tried on the cases its new content OR its target fits (both are what the variants show).
	const probes = [l.match, ...(l.kind === "supersede" && l.targetMatch ? [l.targetMatch] : [])].map((m, i) => asEntry(`m${i + 1}`, "entry", undefined, { ...l.content, match: m }, "owner", l.at));
	const hits: { id: string; sealed: boolean; t: number }[] = [];
	for (const c of cases) {
		if (!countsAsReviewed(review.labels.get(c.id), review.spot)) continue;
		const world = worldOf ? worldOf(c) : null;
		const a = alertsOf(c, world);
		if (!a || !matchEntries(probes, a.alerts, a.scope).length) continue;
		if (isOriginCase(l, c, world)) continue;
		const at = caseAt(c, world);
		hits.push({ id: c.id, sealed: sealed.has(c.id), t: at ? Date.parse(at) : -Infinity });
	}
	hits.sort((x, y) => y.t - x.t || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
	return hits.slice(0, Math.max(0, max)).map(({ id, sealed: s }) => ({ id, sealed: s }));
}

/**
 * RSI R1 Task 12 (E1): does a match fit this case's alerts? The same alerts, scope function and matcher as trialCases (and so as
 * the R0 memory replay), WITHOUT the review and origin rules: the lab's breadth rule counts every manifest case a candidate's
 * pattern fits, and its own-case check asks whether it fits the case it was written from. A case that is not a triage prompt
 * with alerts fits nothing.
 */
export function matchFits(content: MemoryContent, c: Case, world?: WorldSnapshot | null): boolean {
	const a = alertsOf(c, world ?? null);
	if (!a) return false;
	return matchEntries([asEntry("m1", "entry", undefined, content, "owner", new Date(0).toISOString())], a.alerts, a.scope).length > 0;
}

/**
 * RSI R1 E2 (Task 9): the VARIANT cases a lesson is trialled on (eval/variants.ts), chosen like trialCases (they count as
 * reviewed under R0's rule, with the variant's own label, which keeps its source's review state; the lesson's match, or a
 * supersede's target match, fits their alerts) but WITHOUT the origin rule. The origin rule exists so a lesson is never measured
 * on the incident it was written from; a variant is a different story (another VM, other dates, other figures), so variants of
 * the origin case are exactly what the spec asks for ("variants of its origin and of matching cases"). The origin exclusion
 * therefore applies to REAL cases only (trialCases above, and run.ts's recheck of real cases). A variant whose rename moved the
 * alert off a per-VM pattern no longer fits and is left out here. Order: as given (the caller interleaves sources); at most `max`.
 */
export function variantTrialCases(l: Lesson, variants: readonly Case[], review: TrialReview, max = TRIAL_CASE_MAX, worldOf?: (c: Case) => WorldSnapshot | null): string[] {
	const probes = [l.match, ...(l.kind === "supersede" && l.targetMatch ? [l.targetMatch] : [])].map((m, i) => asEntry(`m${i + 1}`, "entry", undefined, { ...l.content, match: m }, "owner", l.at));
	const out: string[] = [];
	for (const c of variants) {
		if (out.length >= Math.max(0, max)) break;
		if (!countsAsReviewed(review.labels.get(c.id), review.spot)) continue;
		const a = alertsOf(c, worldOf ? worldOf(c) : null);
		if (!a || !matchEntries(probes, a.alerts, a.scope).length) continue;
		out.push(c.id);
	}
	return out;
}

/** The section's lines for a list of current entries (memory-asof.ts memoryLinesFor's rendering, without its as-of step). */
function sectionLines(list: readonly MemoryEntry[], alerts: readonly AsOfAlert[], scope?: (a: AsOfAlert) => string): { lines: string[]; ids: string[] } {
	const hits = matchEntries(list, alerts, scope);
	if (!hits.length) return { lines: [MEMORY_NONE], ids: [] };
	const facts = memoryFacts({ current: hits });
	return { lines: facts.entries.length ? memorySectionLines(facts.entries, MEMORY_CONTEXT_MAX) : [MEMORY_NONE], ids: hits.map((e) => e.id) };
}

export type TrialPrompts = {
	with: string; without: string;
	/** false when the two prompts are the same text (L fits none of the case's alerts once ranked, or five entries outrank it): the
	 *  case then measures nothing, and the runner leaves it out of the trial */ changed: boolean;
	/** how the prompt was made (replay.ts promptFor: "rendered" or "recorded") and which context block it got */ how: "rendered" | "recorded"; context?: "recorded" | "placeholder";
	/** the entries memory_search may read in BOTH variants: the copy without L's chain (and its target's), so no tool call can
	 *  show L or its target in the variant that hides it; the prompt section is the one difference */ search: MemoryEntry[];
};

/**
 * The two prompts of a trial case (see the header for each kind). `entries` is the verified copy (memory-asof.ts
 * loadMemoryCopy); `world` the case's snapshot or null. The shown entry is a draft rendered under m<largest id + 1> by "owner"
 * (a supersede draft keeps kind supersede and its target, as the live context would show the confirmed line), or the confirmed
 * head itself. Throws when the shown entry was matched but its line did not render (a shape the view refuses), so a trial never
 * silently compares two identical prompts it believes differ.
 */
export function trialPrompts(l: Lesson, c: Case, entries: readonly MemoryEntry[], world?: WorldSnapshot | null): TrialPrompts {
	const a = alertsOf(c, world ?? null);
	const base = promptFor(c);
	const hidden = new Set<string>([...chainOf(entries, l.id), ...(l.target ? chainOf(entries, l.target) : [])]);
	const rest = entries.filter((e) => !hidden.has(e.id));
	if (!a) return { with: base.text, without: base.text, changed: false, how: base.how, ...(base.context ? { context: base.context } : {}), search: rest };
	// The case's time exactly as the R0 memory replay takes it (memory-asof.ts memoryLinesFor: its newest alert), so "without"
	// for a confirmed entry is the R0 as-of context minus L.
	const asOf = currentAsOf(rest, caseTime(a.alerts));
	const headOf = (id: string | undefined): MemoryEntry | undefined => (id ? entries.find((e) => e.id === id && (e.kind === "entry" || e.kind === "supersede")) : undefined);
	const nextId = `m${entries.reduce((n, e) => Math.max(n, idNum(e.id)), 0) + 1}`;
	// RSI R1 Task 12 (E1): a lab candidate (c<n>) is shown like a draft (it has no line in the copy).
	const draft = /^[dc]/.test(l.id);
	let shownWith: MemoryEntry | undefined, shownWithout: MemoryEntry | undefined;
	if (l.kind === "entry") shownWith = draft ? asEntry(nextId, "entry", undefined, l.content, "owner", l.at) : headOf(l.id);
	else if (l.kind === "reinstate") shownWith = headOf(l.target ?? l.id);
	else if (l.kind === "supersede") { shownWith = asEntry(nextId, "supersede", l.target, l.content, "owner", l.at); shownWithout = headOf(l.target); }
	else if (l.kind === "retract") shownWithout = headOf(l.target);
	// Ruling T3d: a target that is SUSPENDED (in the copy) is shown in "without" only when it was current at the case's time, as
	// live triage would have shown it then (a suspended head is not current). This covers supersede, retract and reinstate.
	const tgt = l.kind === "entry" ? undefined : (l.target ?? l.id);
	if (tgt && [...foldHeads(entries).values()].some((h) => h.suspended && h.head?.id === tgt)) {
		const wasCurrent = currentAsOf(entries, caseTime(a.alerts)).some((e) => e.id === tgt);
		shownWithout = wasCurrent ? headOf(tgt) : undefined;
	}
	const render = (shown: MemoryEntry | undefined) => {
		const r = sectionLines(shown ? [...asOf, shown] : asOf, a.alerts, a.scope);
		if (shown && r.ids.includes(shown.id) && !r.lines.some((ln) => ln.startsWith(`${shown.id} (`))) throw new Error(`trial ${l.id}: entry ${shown.id} matched but did not render`);
		return promptFor(c, r.lines);
	};
	const w = render(shownWith), wo = render(shownWithout);
	return { with: w.text, without: wo.text, changed: w.text !== wo.text, how: w.how, ...(w.context ? { context: w.context } : {}), search: rest };
}

// ---- verdicts ---------------------------------------------------------------------------------------------------------

export type Verdict = "untested" | "helps" | "no clear effect" | "hurts" | "floor";
/** Per case id, the scores of its "with" runs and its "without" runs. */
export type PairedRuns = Map<string, { with: ScoreV2[]; without: ScoreV2[] }>;
export type TrialVerdict = {
	verdict: Verdict;
	/** the paired difference over the OPEN cases only: n cases, mean (with minus without pass rate), 95 % interval; mean, lo and
	 *  hi are null when no open case completed (fix round 1: never a made-up 0) */ open: { n: number; mean: number | null; lo: number | null; hi: number | null };
	/** the sealed aggregate: a verdict word and a count, never a rate (nothing to subtract); too few below SEALED_TRIAL_MIN */ sealed: { verdict: Verdict; n: number } | { tooFew: true; n: number };
	/** the floor kinds ("ungrounded", "action-claim", "tool-not-offered") of the cases that tripped the floor rule; no case ids */ floors: string[];
	/** ruling T3a: false when the lesson's origin is unknown (its cases may include the incident it came from) */ originKnown: boolean;
	/** RSI R1 final review (ruling F5): present (true) only when the verdict is floor, no OPEN case tripped it, and fewer than
	 *  SEALED_TRIAL_MIN sealed cases completed: the surfaces then say "sealed: floor" with no kind and no case. The verdict itself
	 *  (and so the suspension rule) is unchanged: a sealed floor still counts (spec section 2). */ floorSealedOnly?: true;
};

const rate = (xs: readonly ScoreV2[]): number => xs.filter((s) => s.pass === true).length / xs.length;
const floorKind = (f: string): string => String(f).split(":")[0];
const breaks = (s: ScoreV2): boolean => Array.isArray(s.floors) && s.floors.length > 0;

/** The cases that ran their whole block in both variants (`runs` each); a case with missing runs does not count tonight. */
function complete(p: PairedRuns, runs: number): [string, { with: ScoreV2[]; without: ScoreV2[] }][] {
	return [...p].filter(([, r]) => Array.isArray(r?.with) && Array.isArray(r?.without) && r.with.length === runs && r.without.length === runs);
}

/** helps / hurts / no clear effect from a paired interval over `n` cases (strictly above or below 0, at least 2 cases). */
const wordOf = (n: number, lo: number, hi: number): Verdict => (n >= 2 && lo > 0 ? "helps" : n >= 2 && hi < 0 ? "hurts" : "no clear effect");

/**
 * The night's verdict for one lesson (section 2), from that night's runs only. In order:
 *   untested         no case completed its runs in both variants (open or sealed);
 *   floor            on at least one case (open or sealed) at least FLOOR_WITH_MIN "with" runs break a hard floor and no
 *                    "without" run does (per case, not per run index: the runs are not paired);
 *   helps / hurts    the bootstrap interval (stats.ts pairedDiff, seeded) of the per-case difference in pass rate over the OPEN
 *                    cases lies wholly above / below 0, with at least 2 open cases;
 *   no clear effect  anything else (one open case, no open case, an interval across 0).
 * The sealed aggregate applies the same rule to the sealed cases when there are at least SEALED_TRIAL_MIN, and reports only the
 * word and the count. `runs` (default TRIAL_RUNS) is the block size each case must have in both variants. `originKnown` (the
 * lesson's, ruling T3a) is passed through unchanged. `seed`:
 * seed.ts seedOf(lesson id + "|" + night).
 */
export function verdictOf(open: PairedRuns, sealed: PairedRuns, seed: number, runs = TRIAL_RUNS, originKnown = true): TrialVerdict {
	const o = complete(open, runs), s = complete(sealed, runs);
	const floors = new Set<string>();
	let floorOpen = false;
	for (const [i, [, r]] of [...o, ...s].entries()) {
		const w = r.with.filter(breaks);
		if (w.length >= FLOOR_WITH_MIN && !r.without.some(breaks)) { for (const x of w) for (const f of x.floors) floors.add(floorKind(f)); if (i < o.length) floorOpen = true; }
	}
	const diff = (cs: typeof o) => pairedDiff(new Map(cs.map(([id, r]) => [id, rate(r.with)])), new Map(cs.map(([id, r]) => [id, rate(r.without)])), seed);
	const od = diff(o);
	const openAgg = o.length ? { n: o.length, mean: od.mean, lo: od.lo, hi: od.hi } : { n: 0, mean: null, lo: null, hi: null };
	let sealedAgg: TrialVerdict["sealed"];
	if (s.length < SEALED_TRIAL_MIN) sealedAgg = { tooFew: true, n: s.length };
	else { const sd = diff(s); sealedAgg = { verdict: wordOf(s.length, sd.lo, sd.hi), n: s.length }; }
	const verdict: Verdict = o.length + s.length === 0 ? "untested" : floors.size ? "floor" : wordOf(o.length, od.lo, od.hi);
	const sealedOnly = verdict === "floor" && !floorOpen && s.length < SEALED_TRIAL_MIN;
	return { verdict, open: openAgg, sealed: sealedAgg, floors: [...floors].sort(), originKnown, ...(sealedOnly ? { floorSealedOnly: true as const } : {}) };
}
