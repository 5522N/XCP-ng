// memory-view.ts: the agent's ONE reading of the broker's incident memory (roadmap 3.3, Task 4; spec
// docs/superpowers/specs/2026-12-13-incident-memory-design.md, "Triage use" and "Surfaces"). PURE: no clock, no I/O, no model;
// importing it starts nothing (cli.ts imports it too).
//
// The broker's route (Task 2, frozen in the plan): GET /v1/memory -> { current: EntryView[], drafts_open: number }, with
// ?search=<text>&duty=&fingerprint= for memory_search and ?match=<json alerts> for the triage context. EntryView is not spelt
// out in the plan; it is read here field by field as Task 1's MemoryEntry without its chain fields: { id ("m3"), kind
// ("entry" | "supersede"; a retract is never current), target? ("m2"), author ("owner" | "claude-code"), at (ISO; also
// accepted: confirmed_at), match: { fingerprints?, duty?, pattern?, subject? }, title, cause, fix, plans: string[], refs:
// string[] }. A row of another shape is skipped, never guessed.
//
// Who reads it: the triage context block (triage-context.ts, the CONFIRMED MEMORY section), the read tool memory_search
// (skills.ts), the console's Memory tab (ui.ts consoleMemory -> web/memory.js), `cli.ts memory` and MCP agent_memory (facts
// only: ids, authors, dates, lengths; never the text).
//
// Text safety: confirmed entries were written by the owner (Touch ID on the broker's page) or by Claude Code (a Mac-only
// token), so their text is the owner's knowledge, not guest text; the broker scrubs it and strips controls before storage.
// It is still flattened here (controls, line and paragraph separators, bidi and zero-width characters become a space) and cut
// to the broker's own limits, so no entry can forge a "== NAME ==" heading or a second line in the context block. Drafts'
// TEXT never reaches the agent: the route gives only their number.

/** The context block's section heading (Global Constraints: exact). */
export const MEMORY_SECTION = "CONFIRMED MEMORY (written by the owner or Claude Code; not guest text)";
/** The section's value when no current entry matches the alerts (Global Constraints: exact). */
export const MEMORY_NONE = "none matching";
/** At most this many entries in the context section (Global Constraints). */
export const MEMORY_CONTEXT_MAX = 5;
/** The triage instructions' citation rule (task 4 brief: exact text). triage-prompt.ts carries the same text in its
 *  instructions (that module imports nothing, so it keeps its own copy; tests/memory-test.ts checks they are equal). */
export const CITATION_RULE = `When a CONFIRMED MEMORY entry explains the alert, say "matches memory m<id>". If the facts contradict an entry, say "contradicts memory m<id>" and why. Never treat memory as proof that nothing is wrong.`;
/** The broker's own page where the owner confirms or dismisses drafts (Touch ID; broker origin only). */
export const MEMORY_APPROVE = "http://localhost:8471/approve/memory";
/** A fixed word for a read that failed (the same word as the other context sections). */
export const UNAVAILABLE = "the broker could not give the incident memory now";

/** The broker's field limits (Global Constraints): the cut applied when reading, so an odd answer cannot grow a line. */
export const TITLE_MAX = 100, CAUSE_MAX = 1000, FIX_MAX = 1000, PLANS_MAX = 20, REFS_MAX = 10, REF_MAX = 120, PATTERN_MAX = 200, SUBJECT_MAX = 64;
/** A pattern needs this many characters besides `*` (broker memory.ts PATTERN_MIN_LITERAL: a bare `*` would fit every alert). */
export const PATTERN_MIN_LITERAL = 3;
/** The ref shapes the broker accepts (broker memory.ts REF_SHAPES, an allow-list: a LOG date-time, a commit hash, a plan id, an
 *  entry id). Keep in step with it; the broker checks again. */
export const REF_SHAPES: readonly RegExp[] = [/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, /^[0-9a-f]{7,40}$/, /^p-[a-z0-9]{10,40}$/, /^m[1-9]\d*$/];

export type MemoryAuthor = "owner" | "claude-code";
/** RSI R1 Task 2: who may appear on a HISTORY row: the two authors of entries, and the broker's trial rule, which writes the
 *  `suspend` lines (never a current entry: a suspended entry is not current, so it never reaches the context). */
export type MemoryHistoryAuthor = MemoryAuthor | "broker-rule";
export type MemoryMatchView = { fingerprints: string[]; duty: string | null; pattern: string | null; subject: string | null };
export type MemoryEntryView = {
	/** "m<digits>" */ id: string; kind: "entry" | "supersede";
	/** the entry a supersede replaces ("m<digits>"), else null */ target: string | null;
	author: MemoryAuthor; /** ISO time of the write or confirmation, or null when unreadable */ at: string | null;
	/** YYYY-MM-DD of `at` (UTC), or null */ date: string | null;
	match: MemoryMatchView; title: string; cause: string; fix: string; plans: string[]; refs: string[];
	/** RSI R1 Task 5: the newest lesson-trial verdict the broker names for this entry (plain list only: the console's Memory tab
	 *  and cli.ts memory; never on ?match or ?search, so never in triage's context). A fixed word and a night; absent when none. */
	trial?: MemoryTrialView;
};
/** RSI R1 Task 5: one entry's trial word as the broker gives it (broker trials.ts entryTrial), read against fixed lists. */
export type MemoryTrialView = { verdict: string; night: string | null; origin_unknown: boolean };
/** The verdict words the broker may name (anything else is dropped, never shown). */
export const TRIAL_WORDS: readonly string[] = ["untested", "helps", "no clear effect", "hurts", "floor", "sealed: floor", "untested (stale)", "untested (changed since tested)"];
const NIGHT_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A trial field read field by field: a known word, a night of the date shape or null, origin_unknown only when exactly true. */
export function trialOf(x: unknown): MemoryTrialView | null {
	if (!isObj(x) || typeof x.verdict !== "string" || !TRIAL_WORDS.includes(x.verdict)) return null;
	const night = typeof x.night === "string" && NIGHT_RE.test(x.night) ? x.night : null;
	return { verdict: x.verdict, night, origin_unknown: x.origin_unknown === true };
}
export type MemoryFacts = {
	entries: MemoryEntryView[];
	/** open drafts waiting for the owner (a count only: the route never gives their text); null when not given */
	drafts_open: number | null;
	/** the answer was not the expected object: entries is empty because UNKNOWN, never because there are none */
	error: boolean;
	/** RSI R1 Task 5: the entries the broker's trial rule SUSPENDED (triage does not see them), newest first, only when the answer
	 *  lists them (the plain read does; ?match and ?search never do). For the console's own "suspended" group, never the context. */
	suspended?: MemoryEntryView[];
};

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
/** Everything that could start a new line, reorder or hide text, by Unicode CATEGORY as broker/memory.ts STRIP_RE does (fix
 *  round 1: the same set, so nothing the broker would strip passes here either): controls (Cc: C0, C1, DEL, and line feed),
 *  format characters (Cf: bidi controls, zero-width characters, the BOM, the tag characters U+E0000-E007F), private use (Co),
 *  unassigned (Cn), the line and paragraph separators, the variation selectors, the combining grapheme joiner and the Hangul
 *  fillers. Replaced by a space, runs folded. (The broker removes them before storage; this is defence in depth.) */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u3164\uFFA0]+/gu;
/** One character of that set (no `+`): multi-line fields replace each by a space except line feed. */
const UNSAFE_ONE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u3164\uFFA0]/gu;
/** Cut by code points (never a lone surrogate). */
const cutPoints = (t: string, n: number): string => (t.length <= n ? t : Array.from(t).slice(0, n).join(""));
/** One flat line of text, at most `n` code points. Non-strings give "". */
export const flat = (v: unknown, n: number): string => cutPoints(typeof v === "string" ? v.replace(UNSAFE, " ").replace(/ {2,}/g, " ").trim() : "", n);
export const MEMORY_ID_RE = /^m[1-9]\d{0,5}$/;
const FP_RE = /^[0-9a-f]{16}$/;
/** A plan id as the broker makes them (broker memory.ts PLAN_RE). */
const PLAN_RE = /^p-[a-z0-9]{10,40}$/;
/** A duty name (broker memory.ts DUTY_RE: health, logs, trend:ctrl, ...; compared lower-cased there, so lower-cased here). */
const DUTY_RE = /^[a-z][a-z0-9_.:-]{0,39}$/i;
const iso = (x: unknown): string | null => (typeof x === "string" && x.length <= 40 && Number.isFinite(Date.parse(x)) ? new Date(Date.parse(x)).toISOString() : null);
/** An id as the broker sends it: "m3" (or a bare positive integer, read as "m3"); anything else is null. */
const idOf = (x: unknown): string | null => {
	if (typeof x === "number" && Number.isSafeInteger(x) && x > 0 && x < 1_000_000) return `m${x}`;
	return typeof x === "string" && MEMORY_ID_RE.test(x) ? x : null;
};

/** One entry read field by field; null for a row that is not a current entry of the expected shape. */
function entryOf(e: unknown): MemoryEntryView | null {
	if (!isObj(e)) return null;
	const id = idOf(e.id);
	const kind = e.kind === undefined ? "entry" : e.kind;
	if (!id || (kind !== "entry" && kind !== "supersede")) return null; // a retract (or anything else) is never current
	const author = e.author === "owner" || e.author === "claude-code" ? e.author : null;
	if (!author) return null;
	const at = iso(e.at) ?? iso(e.confirmed_at);
	const m = isObj(e.match) ? e.match : {};
	const fps = Array.isArray(m.fingerprints) ? m.fingerprints.filter((f: unknown) => typeof f === "string" && FP_RE.test(f)).slice(0, 20) : [];
	return {
		id, kind, target: kind === "supersede" ? idOf(e.target) : null, author, at, date: at ? at.slice(0, 10) : null,
		match: { fingerprints: fps, duty: typeof m.duty === "string" && DUTY_RE.test(m.duty) ? m.duty.toLowerCase() : null, pattern: flat(m.pattern, PATTERN_MAX) || null, subject: flat(m.subject, SUBJECT_MAX) || null },
		title: flat(e.title, TITLE_MAX), cause: flat(e.cause, CAUSE_MAX), fix: flat(e.fix, FIX_MAX),
		plans: (Array.isArray(e.plans) ? e.plans : []).filter((p: unknown) => typeof p === "string" && PLAN_RE.test(p)).slice(0, PLANS_MAX),
		// refs are short free references (a LOG.md date-time, a commit hash); the broker refuses URLs. Flattened and cut.
		refs: (Array.isArray(e.refs) ? e.refs : []).map((r: unknown) => flat(r, REF_MAX)).filter(Boolean).slice(0, REFS_MAX),
		// RSI R1 Task 5: the trial word, only when the broker gave one of the expected shape.
		...((t) => (t ? { trial: t } : {}))(trialOf(e.trial)),
	};
}

/** The broker's GET /v1/memory answer as MemoryFacts. Never throws: an answer of another shape is { error: true }. A row of
 *  the wrong shape is skipped; ids are kept unique (the first wins). */
export function memoryFacts(raw: unknown): MemoryFacts {
	if (!isObj(raw) || !Array.isArray(raw.current)) return { entries: [], drafts_open: null, error: true };
	const seen = new Set<string>(), entries: MemoryEntryView[] = [];
	for (const r of raw.current.slice(0, 2000)) {
		const e = entryOf(r);
		if (e && !seen.has(e.id)) { seen.add(e.id); entries.push(e); }
	}
	const d = raw.drafts_open;
	// RSI R1 Task 5: the suspended entries, read the same way (an id also current is dropped: current wins).
	let suspended: MemoryEntryView[] | undefined;
	if (Array.isArray(raw.suspended)) {
		suspended = [];
		for (const r of raw.suspended.slice(0, 2000)) { const e = entryOf(r); if (e && !seen.has(e.id)) { seen.add(e.id); suspended.push(e); } }
	}
	return { entries, drafts_open: typeof d === "number" && Number.isSafeInteger(d) && d >= 0 ? d : null, error: false, ...(suspended ? { suspended } : {}) };
}

/** The entry's number (for ordering by id). */
const idNum = (id: string): number => Number(id.slice(1));

/**
 * Rank for the triage context: entries whose fingerprints include one of the alerts' fingerprints first, then the rest, each
 * group in the broker's order (it already puts duty+pattern before subject narrowing). The broker ranks too; this keeps the
 * rule true whatever order an answer comes in.
 */
export function rankForAlerts(entries: readonly MemoryEntryView[], alertFps: readonly string[]): MemoryEntryView[] {
	const fps = new Set(alertFps.filter((f) => FP_RE.test(f)));
	const exact = entries.filter((e) => e.match.fingerprints.some((f) => fps.has(f)));
	return [...exact, ...entries.filter((e) => !exact.includes(e))];
}

/** One entry as one context line: `m<id> (<author>, <YYYY-MM-DD>): <title> | cause: … | fix: … | plans: …` (supersedes say
 *  which entry they replace). Every part is already flat and cut (memoryFacts). */
export function memoryLine(e: MemoryEntryView): string {
	const sup = e.kind === "supersede" && e.target ? ` (replaces ${e.target})` : "";
	return `${e.id} (${e.author}, ${e.date ?? "date unknown"}): ${e.title || "untitled"}${sup} | cause: ${e.cause || "not given"} | fix: ${e.fix || "not given"} | plans: ${e.plans.length ? e.plans.join(", ") : "none"}`;
}

/** The computed figure shown after an entry (Task 5: memory-insight.ts fixHoldWords), by entry id; "" or undefined = none. */
export type EntryExtra = (id: string, entry?: MemoryEntryView) => string | undefined;
/** The first `max` entries as context lines (task 4 brief interface: memoryLines(entries, max)). Task 5: `extra` appends an
 *  entry's computed fix-check words to ITS OWN line (" | fix check ..."), flattened and cut, so the figure and its entry are
 *  kept or dropped together and can never be read as another entry's. */
export function memoryLines(entries: readonly MemoryEntryView[], max = MEMORY_CONTEXT_MAX, extra?: EntryExtra): string[] {
	return entries.slice(0, Math.max(0, max)).map((e) => {
		let w = "";
		try { w = extra ? flat(extra(e.id, e), 300) : ""; } catch { w = ""; }
		return w ? `${memoryLine(e)} | ${w}` : memoryLine(e);
	});
}

/**
 * The section's lines for `keep` entries out of `entries` (already ranked; at most MEMORY_CONTEXT_MAX are ever shown). Whole
 * entries only: when fewer are kept than matched, one fixed line says how many were left out, so the cut is never silent.
 * No entries at all gives MEMORY_NONE.
 */
export function memorySectionLines(entries: readonly MemoryEntryView[], keep: number, extra?: EntryExtra): string[] {
	const shown = Math.min(entries.length, MEMORY_CONTEXT_MAX, Math.max(0, keep));
	if (!entries.length) return [MEMORY_NONE];
	const left = entries.length - shown;
	const lines = memoryLines(entries, shown, extra);
	if (left > 0) lines.push(`(${left} more matching entr${left === 1 ? "y" : "ies"} not shown${shown < Math.min(entries.length, MEMORY_CONTEXT_MAX) ? " to fit the context limit" : ""}; memory_search finds them)`);
	return lines;
}

/** One alert as the broker's matcher takes it (Task 1 `matching`): duty, the ledger's NORMALISED text (normaliseAlert: the
 *  broker has no normaliser of its own), the ledger fingerprint ("" when the feed item carries none) and the subject (the feed
 *  item's scope: a VM name or "host"). */
export type MatchAlert = { duty: string; text: string; fingerprint: string; subject?: string };
/** At most this many alerts in one ?match= query, each text cut to MATCH_TEXT_MAX: the query stays well under Node's 16 KiB
 *  header limit. */
export const MATCH_ALERTS_MAX = 10, MATCH_TEXT_MAX = 300;

/** The longest encoded match query (fix round 1): well under Node's 16 KiB header limit even with the rest of the request. */
export const MATCH_QUERY_MAX = 8 * 1024;
/** The broker verb for the triage context's read: `memory?match=<encoded JSON>` (Task 2 route). Percent-encoding can grow a
 *  non-ASCII text ninefold, so alerts are dropped from the END until the verb is under MATCH_QUERY_MAX; the first alert
 *  (the batch's key) is always kept, its text cut further if it alone is too long. */
export function memoryMatchVerb(alerts: readonly MatchAlert[]): string {
	const list = alerts.slice(0, MATCH_ALERTS_MAX).map((a) => ({
		duty: flat(a.duty, 40), text: flat(a.text, MATCH_TEXT_MAX), fingerprint: FP_RE.test(a.fingerprint) ? a.fingerprint : "",
		...(a.subject ? { subject: flat(a.subject, SUBJECT_MAX) } : {}),
	}));
	const verb = (l: typeof list) => `memory?match=${encodeURIComponent(JSON.stringify(l))}`;
	let n = list.length;
	while (n > 1 && verb(list.slice(0, n)).length > MATCH_QUERY_MAX) n--;
	const kept = list.slice(0, n);
	while (kept.length && verb(kept).length > MATCH_QUERY_MAX && kept[0].text) kept[0] = { ...kept[0], text: cutPoints(kept[0].text, Math.floor(Array.from(kept[0].text).length / 2)) };
	return verb(kept);
}

/** memory_search's query (Task 2 route): at least one of text (1-200 characters, flattened), duty, fingerprint (16 hex). */
export function memorySearchVerb(a: { text?: unknown; duty?: unknown; fingerprint?: unknown }): { verb: string } | { error: string } {
	const parts: string[] = [];
	if (a.text !== undefined && a.text !== null && a.text !== "") {
		const t = flat(a.text, 201);
		if (!t || t.length > 200) return { error: "text must be 1 to 200 characters" };
		parts.push(`search=${encodeURIComponent(t)}`);
	}
	if (a.duty !== undefined && a.duty !== null && a.duty !== "") {
		if (typeof a.duty !== "string" || !DUTY_RE.test(a.duty)) return { error: "duty must be a duty name such as health, logs or trend:ctrl" };
		parts.push(`duty=${encodeURIComponent(a.duty.toLowerCase())}`);
	}
	if (a.fingerprint !== undefined && a.fingerprint !== null && a.fingerprint !== "") {
		if (typeof a.fingerprint !== "string" || !FP_RE.test(a.fingerprint)) return { error: "fingerprint must be 16 lower-case hex characters (a ledger fingerprint)" };
		parts.push(`fingerprint=${a.fingerprint}`);
	}
	if (!parts.length) return { error: "give at least one of text, duty or fingerprint" };
	return { verb: `memory?${parts.join("&")}` };
}

// ---- memory_draft (the triage run files a draft for the owner; the broker stores it apart, never as memory) ----------------
/** What memory_draft sends (Task 2 route POST /v1/memory/drafts: MemoryContent & { source }). */
export type DraftBody = {
	match: { fingerprints?: string[]; duty?: string; pattern?: string; subject?: string };
	title: string; cause: string; fix: string; plans: string[]; refs: string[];
	source: { conversation: string; submission?: number; by: "triage" };
	/** Task 5 fix round 1 (broker contract): a CODE-raised supersede of a current entry (a contradiction, a fix that may not
	 *  hold). The model's own memory_draft never sets these: it files new-entry drafts only. */
	kind?: "supersede"; target?: string; reason?: string;
	/** Task 5 fix round 1 (ambition 3): what backs the draft, shown on the owner's page as text: the investigation's alert
	 *  lines the match fitted (at most EVIDENCE_ALERTS_MAX, each EVIDENCE_LINE_MAX) and the plan ids. */
	evidence?: { alerts: string[]; plans: string[] };
};
/** The broker's limits on a draft's evidence and a supersede's reason (Task 5 fix round 1 contract). */
export const EVIDENCE_ALERTS_MAX = 5, EVIDENCE_LINE_MAX = 200, DRAFT_REASON_MAX = 500;
/** The citation check's fixed reasons (memory-insight.ts checkCitationList writes them, reports-view.ts accepts only these). */
export const CHECK_REASONS = { unreadable: "the memory could not be read to check it", notCurrent: "not a current entry", noFit: "its match does not fit this incident's alerts" } as const;
/** The conversations that may draft: the per-incident triage conversations ONLY (fix round 1, I1). The old shared "triage"
 *  conversation is not one: it gets no automatic work and takes typed messages (console, CLI, MCP agent_ask), so a draft from
 *  it would carry a false `by: "triage"`. */
export const DRAFT_CONV_RE = /^incident-[a-z0-9-]{1,32}$/;
/** Text the model wrote, checked against the broker's limits BEFORE it is sent (the broker checks again and scrubs). Line
 *  breaks in cause and fix are kept as plain text by the broker; here only controls other than LF are refused by flattening. */
const field = (v: unknown, max: number, name: string, oneLine: boolean): string | { error: string } => {
	if (typeof v !== "string" || !v.trim()) return { error: `${name} is required` };
	const t = (oneLine ? flat(v, max + 1) : v.replace(/\r\n?/g, "\n").replace(UNSAFE_ONE, (c) => (c === "\n" ? c : " ")).replace(/ {2,}/g, " ").replace(/ *\n */g, "\n").trim());
	if (Array.from(t).length > max) return { error: `${name} is longer than ${max} characters` };
	return t;
};

/**
 * memory_draft's body from the model's arguments and the CALLING conversation's name (decided by code, never by the model).
 * Refuses: a conversation that is not a triage one, a match with neither fingerprints nor duty+pattern, a fingerprint that is
 * not 16 lower hex, a pattern without a duty, a title over 100 characters or with a line break, a cause or fix over 1,000, a
 * plan id that is not one, a ref with a URL. The broker refuses the same and more (plan ids must exist, the 409 limits).
 */
export function draftBody(a: any, conversation: string | undefined, submission?: number): { body: DraftBody } | { error: string } {
	if (!conversation || !DRAFT_CONV_RE.test(conversation)) return { error: "memory_draft is for the automatic investigation only: this conversation cannot file drafts" };
	const m = isObj(a?.match) ? a.match : {};
	const fps = m.fingerprints === undefined ? [] : Array.isArray(m.fingerprints) ? m.fingerprints : null;
	if (fps === null || fps.length > 20 || !fps.every((f: unknown) => typeof f === "string" && FP_RE.test(f))) return { error: "match.fingerprints must be up to 20 ledger fingerprints of 16 lower-case hex characters" };
	const dutyIn = m.duty === undefined || m.duty === "" ? undefined : m.duty;
	if (dutyIn !== undefined && (typeof dutyIn !== "string" || !DUTY_RE.test(dutyIn))) return { error: "match.duty must be a duty name such as health or logs" };
	const duty = dutyIn === undefined ? undefined : String(dutyIn).toLowerCase();
	const pattern = m.pattern === undefined || m.pattern === "" ? undefined : flat(m.pattern, PATTERN_MAX + 1);
	if (pattern !== undefined && (!pattern || pattern.length > PATTERN_MAX)) return { error: `match.pattern must be 1 to ${PATTERN_MAX} characters` };
	if (pattern !== undefined && pattern.replace(/\*/g, "").length < PATTERN_MIN_LITERAL) return { error: `match.pattern needs at least ${PATTERN_MIN_LITERAL} characters besides *` };
	if (pattern !== undefined && duty === undefined) return { error: "match.pattern needs match.duty" };
	if (!fps.length && pattern === undefined) return { error: "match needs fingerprints, or a duty with a pattern" };
	const subject = m.subject === undefined || m.subject === "" ? undefined : flat(m.subject, SUBJECT_MAX + 1);
	if (subject !== undefined && (!subject || subject.length > SUBJECT_MAX)) return { error: "match.subject must be a VM name or host" };
	if (typeof a?.title === "string" && /[\r\n]/.test(a.title)) return { error: "title must be one line" };
	const title = field(a?.title, TITLE_MAX, "title", true); if (typeof title !== "string") return title;
	const cause = field(a?.cause, CAUSE_MAX, "cause", false); if (typeof cause !== "string") return cause;
	const fix = field(a?.fix, FIX_MAX, "fix", false); if (typeof fix !== "string") return fix;
	const plans = a?.plans === undefined ? [] : a.plans;
	if (!Array.isArray(plans) || plans.length > PLANS_MAX || !plans.every((p: unknown) => typeof p === "string" && PLAN_RE.test(p))) return { error: `plans must be up to ${PLANS_MAX} plan ids such as p-abc123def4` };
	const refsIn = a?.refs === undefined ? [] : a.refs;
	if (!Array.isArray(refsIn) || refsIn.length > REFS_MAX || !refsIn.every((r: unknown) => typeof r === "string")) return { error: `refs must be up to ${REFS_MAX} short references` };
	const refs = refsIn.map((r: string) => flat(r, REF_MAX + 1));
	if (refs.some((r: string) => !r || r.length > REF_MAX)) return { error: `each ref must be 1 to ${REF_MAX} characters` };
	// The broker's allow-list (never a link): a URL, a host path or free words are refused here first, with the shapes named.
	if (refs.some((r: string) => !REF_SHAPES.some((re) => re.test(r)))) return { error: "each ref must be a LOG date-time (YYYY-MM-DD HH:MM), a commit hash (7-40 hex), a plan id or an entry id (m<n>); no URLs" };
	return { body: {
		match: { ...(fps.length ? { fingerprints: fps } : {}), ...(duty !== undefined ? { duty } : {}), ...(pattern !== undefined ? { pattern } : {}), ...(subject !== undefined ? { subject } : {}) },
		// The investigation's submission id when code knows it (main.ts: the open triage record of this conversation).
		title, cause, fix, plans, refs, source: { conversation, ...(Number.isSafeInteger(submission) && submission! > 0 ? { submission } : {}), by: "triage" },
	} };
}

/** The broker's refusal of a draft in fixed words (no broker text reaches the model): 409 the limits, 503 writes refused. */
export function draftRefusal(status: unknown): string {
	if (status === 409) return "not drafted: the broker refused it (an open draft already covers this alert, or 20 drafts are open); nothing was stored";
	// Final fix wave M1: neutral words. A 503 is no audit key, memory withheld (the trail not intact) or no memory store: the
	// model is not told which (the broker's LOG.md line and push tell the owner).
	if (status === 503) return "not drafted: memory writes are refused at the broker now; nothing was stored";
	if (status === 400 || status === 422) return "not drafted: the broker refused the draft's content (a limit, an unknown plan id or a URL in refs); nothing was stored";
	return "not drafted: the broker could not be asked; nothing was stored";
}

// ---- citations (the triage report says "matches memory m<id>" or "contradicts memory m<id>") ----------------------------
/** `reason` (Task 5, ambition 4): for a contradiction only, triage's words after "contradicts memory m<id>" on the same line
 *  (model text written from guest data: it goes ONLY into a contradiction draft for the owner's page, shown there as text;
 *  citationsOf drops it, so it never reaches the reports state, the console's report view or MCP). */
export type Citation = { id: string; how: "matches" | "contradicts"; reason?: string };
const CITE_RE = /\b(matches|contradicts) memory (m\d{1,6})\b/gi;
/** The longest contradiction reason kept (the draft's cause holds 1,000 characters with the entry's own cause after it). */
export const REASON_MAX = 300;
/** Every citation in a report's text, in order, unique by id (the first wins). Only the two fixed phrases count. */
export function citations(reportText: unknown): Citation[] {
	const out: Citation[] = [], seen = new Set<string>();
	const text = String(typeof reportText === "string" ? reportText : "").slice(0, 50_000);
	for (const m of text.matchAll(CITE_RE)) {
		const id = m[2].toLowerCase();
		if (!MEMORY_ID_RE.test(id) || seen.has(id)) continue;
		seen.add(id);
		const how = m[1].toLowerCase() as Citation["how"];
		let reason = "";
		if (how === "contradicts") {
			// The rest of the clause: up to the line's end, a semicolon or a sentence's end (". "), without the joining words
			// ("because", "and why:", a dash, a colon or brackets) at its start; another citation never becomes part of it.
			const end = text.indexOf("\n", m.index! + m[0].length);
			const rest = text.slice(m.index! + m[0].length, end < 0 ? undefined : end).replace(/^[\s:;,.(\u2013\u2014-]*(?:(?:and )?(?:why|because|as)\b[\s:,-]*)?/i, "");
			reason = flat(rest.split(/;|\.\s|\)\s*$/)[0].replace(/[.)\s]+$/, ""), REASON_MAX);
		}
		out.push({ id, how, ...(reason ? { reason } : {}) });
		if (out.length >= 10) break;
	}
	return out;
}
/** The cited ids of a report's text (task 4 brief interface: citedIds(reportText)). */
export function citedIds(reportText: unknown): string[] { return citations(reportText).map((c) => c.id); }
/** Stored citations read back (reports' insight.memoryCited): the same shape, anything else dropped. */
export function citationsOf(x: unknown): Citation[] {
	return (Array.isArray(x) ? x : []).filter((c: any) => isObj(c) && typeof c.id === "string" && MEMORY_ID_RE.test(c.id) && (c.how === "matches" || c.how === "contradicts"))
		.slice(0, 10).map((c: any) => ({ id: c.id, how: c.how }));
}

// ---- surfaces ------------------------------------------------------------------------------------------------------------
/** MCP agent_memory (spec "Surfaces": facts only). Ids, kinds, the entry a supersede replaces, authors, dates, the match's
 *  fingerprints and duty (shapes checked), plan ids and counts, and (RSI R1) the newest lesson-trial verdict word; the TEXT of title, cause, fix, pattern, subject and refs is
 *  given as its length only (an MCP client must not take memory text into its context as instructions). */
export function memoryMcpView(f: MemoryFacts) {
	if (f.error) return { error: UNAVAILABLE };
	return {
		drafts_open: f.drafts_open, approve_at: MEMORY_APPROVE, count: f.entries.length,
		entries: f.entries.slice(0, 200).map((e) => ({
			id: e.id, kind: e.kind, ...(e.target ? { replaces: e.target } : {}), author: e.author, date: e.date,
			match: { fingerprints: e.match.fingerprints, duty: e.match.duty, pattern_chars: e.match.pattern?.length ?? 0, subject_chars: e.match.subject?.length ?? 0 },
			title_chars: e.title.length, cause_chars: e.cause.length, fix_chars: e.fix.length, plans: e.plans, refs: e.refs.length,
			// RSI R1 Task 14 (spec section 9: "agent_memory gains the verdict word per entry; nothing else"): the broker's newest
			// trial word (already checked against TRIAL_WORDS by trialOf), and the origin-unknown flag (ruling T3a: marked on every
			// surface). No night, counts, effect or sealed figure; an entry with no word has no field.
			...(e.trial ? { trial: e.trial.verdict, ...(e.trial.origin_unknown ? { trial_origin_unknown: true } : {}) } : {}),
		})),
		note: "facts only: the text of each entry is given as its length; read it in the console's Memory tab or with cli.ts memory show <id>",
	};
}

// ---- history (final review I4: the console's Memory tab shows an entry's chain) --------------------------------------------
/** One line of an entry's chain as the console shows it: the entry, each supersede and a retract (with its reason), oldest
 *  first. Text flattened and cut like the current view's; a retract repeats its target's content (broker memory.ts build).
 *  RSI R1 Task 2: also a suspension (kind suspend, author broker-rule, its fixed reason) and the owner's reinstate; both
 *  repeat the content of the head they name. */
export type MemoryHistoryRow = {
	id: string; kind: "entry" | "supersede" | "retract" | "suspend" | "reinstate"; target: string | null; author: MemoryHistoryAuthor; at: string | null; date: string | null;
	title: string; cause: string; fix: string; /** a supersede's or retract's reason (broker: at most 500 characters) */ reason: string;
};
/** The broker's reason limit (memory.ts REASON_MAX; the citation REASON_MAX above is another, shorter limit). */
export const HISTORY_REASON_MAX = 500;
/** The broker's GET /v1/memory?history=<id> answer ({ history: EntryView[] }, oldest first) read field by field. Never throws:
 *  another shape is { history: [], error: true }; a row of the wrong shape is skipped. An unknown id is an empty list. */
export function memoryHistoryFacts(raw: unknown): { history: MemoryHistoryRow[]; error: boolean } {
	if (!isObj(raw) || !Array.isArray(raw.history)) return { history: [], error: true };
	const out: MemoryHistoryRow[] = [], seen = new Set<string>();
	for (const e of raw.history.slice(0, 200)) {
		if (!isObj(e)) continue;
		const id = idOf(e.id);
		const kind = e.kind === undefined ? "entry" : e.kind;
		const author = e.author === "owner" || e.author === "claude-code" || e.author === "broker-rule" ? e.author : null;
		if (!id || seen.has(id) || !author || (kind !== "entry" && kind !== "supersede" && kind !== "retract" && kind !== "suspend" && kind !== "reinstate")) continue;
		seen.add(id);
		const at = iso(e.at);
		out.push({ id, kind, target: kind === "entry" ? null : idOf(e.target), author, at, date: at ? at.slice(0, 10) : null,
			title: flat(e.title, TITLE_MAX), cause: flat(e.cause, CAUSE_MAX), fix: flat(e.fix, FIX_MAX), reason: flat(e.reason, HISTORY_REASON_MAX) });
	}
	return { history: out, error: false };
}

/** Newest first by id, for the console and the CLI. */
export function byNewest(entries: readonly MemoryEntryView[]): MemoryEntryView[] { return [...entries].sort((a, b) => idNum(b.id) - idNum(a.id)); }
