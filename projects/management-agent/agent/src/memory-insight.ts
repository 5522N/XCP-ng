// memory-insight.ts: the incident memory's computed figures (roadmap 3.3, Task 5: ambitions 1-5 and 8 of the spec
// docs/superpowers/specs/2026-12-13-incident-memory-design.md, "Ambitions" and "Where the computed figures live").
//
// The broker never sees alert text: the alert ledger and the incident reports live in this container. So the figures below are
// computed HERE, from the ledger, the reports and the broker's plan records, and every surface labels them as computed counts.
// They inform only: nothing in this module (or in its wiring) quiets a push, closes or acknowledges an alert, changes the
// ledger, proposes or approves a plan or changes a threshold. The only thing the wiring may do with a result is FILE A DRAFT
// for the owner's Touch ID (a fix that may not hold, a contradicted entry), which is not memory until the owner confirms it.
//
//   matching     entryFits(): the broker's match rule (broker/memory.ts matching + globMatch) repeated agent-side, because
//                `src/` must never import `broker/`; keep the two in step (fingerprint exact; else duty + a case-insensitive,
//                unanchored, `*`-only glob over the ledger's normalised text, found with indexOf; subject narrows pattern
//                matches only). No regular expression is ever built from stored text.
//   ambition 1   fixHold(): how often an entry's match fired in the 14 days before its last fix plan finished, and since.
//   ambition 2   checkCitations(): the triage answer's "matches/contradicts memory m<id>" checked in code (current entry,
//                match fits the incident's alerts); `uncited` = entries the context gave but the answer did not cite.
//   ambition 3   groundDraft(): a model draft is accepted only when every plan id exists and is final and its match fits at
//                least one alert of the investigation it came from.
//   ambition 4   contradictionDraft(): a supersede draft prefilled with triage's reason (the agent's draft route files new-
//                entry drafts only, so the target id rides in refs and the title; `source.kind`/`source.target` say what it is
//                for, though the broker's route keeps only conversation, submission and by).
//   ambition 5   memoryDigestFacts(): the digest's Memory section facts (ids and counts only, never cause or fix text).
//   ambition 8   obsolete(): entries with no match in the kept history for 90 days and every plan older (never retracted).
//
// Retention (read this before trusting a figure): the ledger keeps hourly buckets for 7 days and drops entries 30 days after
// they were last seen; the incident reports keep 90 days (at most 500 reports of 200 items). So the sightings come from the
// reports' alert items (repeats included), and the ledger only adds a "seen since" lower bound. A window the stores do not
// cover, or a plan whose record cannot be read, gives "unknown", never 0 or "holding". "Possibly obsolete" can only mean "no
// match in the KEPT history": 90 days is as long as the reports are kept, so the rule also needs the entry itself (and its plans) to
// be older than 90 days (RSI R1 Task 6 lowered it from 180: the owner's lab changes monthly; the historian proposes these).
//
// Pure apart from readPlanFacts (an injected getter) and the draft-key file (draftKeysAt, a path the wiring gives): no clock
// (callers pass `now`), no model, nothing started on import (the tests and the digest import it).
//
// Fix round 1 (task-5-review.md): code-raised drafts are SUPERSEDE drafts of their entry (top-level kind, target, reason;
// the broker keeps one open supersede draft per target), every draft carries its evidence (the alert lines the match fitted,
// the plan ids), the fix check counts only sightings after the later of the fix and the entry's own writing, the batch being
// triaged is counted on top of the snapshot, and the filing loop lives here (fileSuggestions) with its refusal rules.
import { citations, flat, CAUSE_MAX, CHECK_REASONS, DRAFT_REASON_MAX, EVIDENCE_ALERTS_MAX, EVIDENCE_LINE_MAX, FIX_MAX, MATCH_TEXT_MAX, MEMORY_CONTEXT_MAX, MEMORY_ID_RE, REF_SHAPES, REFS_MAX, SUBJECT_MAX, TITLE_MAX, citationsOf,
	type Citation, type DraftBody, type MemoryEntryView, type MemoryMatchView } from "./memory-view.ts";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { normaliseAlert, type LedgerDoc } from "./ledger.ts";
import type { Report } from "./reports.ts";

const DAY = 24 * 3600_000;
/** Ambition 1: the window before the last fix plan finished. */
export const FIX_BEFORE_MS = 14 * DAY;
/** Ambition 8: an entry with no match (and every plan finished) this long ago is "possibly obsolete". */
export const OBSOLETE_MS = 90 * DAY;
/** The reports' retention (reports.ts KEEP_REPORTS_MS, repeated: reports.ts imports nothing heavy, but this keeps the rule
 *  readable here). A window reaching further back than this is not covered by the kept reports. */
export const REPORTS_KEPT_MS = 90 * DAY;
/** At most this many plan records are read for one draft (an entry holds at most 20 plan ids). */
export const PLAN_READS_MAX = 40;
/** At most this many for a computation over every entry (the insight tick, the digest); ids past it read "could not be read". */
export const PLAN_READS_ALL_MAX = 400;
/** Plan statuses that are final (broker/plans.ts PlanStatus). */
export const FINAL_STATUSES: ReadonlySet<string> = new Set(["done", "failed", "denied", "expired", "interrupted"]);
/** A grounded draft may name only plans that RAN to an end (fix round 1, minor 8): a denied or expired plan fixed nothing. */
export const GROUNDING_STATUSES: ReadonlySet<string> = new Set(["done", "failed"]);
/** Concurrent plan reads at most (fix round 1, minor 5). */
export const PLAN_READS_PARALLEL = 8;
/** The conversation named as the source of a code-raised "fix may not hold" draft (no investigation wrote it; the broker
 *  accepts any short text there, and its route forces `by: "triage"`). */
export const FIX_CHECK_SOURCE = "memory-check";

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === "string";
const FP_RE = /^[0-9a-f]{16}$/;
/** Cut by code points (never a lone surrogate). */
const cut = (t: string, n: number): string => (t.length <= n ? t : Array.from(t).slice(0, n).join(""));
const idNum = (id: string) => Number(id.slice(1));

// ------------------------------------------------------------------------------------------------ matching

/** One alert as the matcher reads it: duty lower-cased, the ledger's NORMALISED text (normaliseAlert, flattened, cut as the
 *  broker cuts it), the ledger fingerprint ("" when none) and the subject (the feed item's scope, "host" when absent). */
export type InsightAlert = { duty: string; text: string; fingerprint: string; subject: string;
	/** the alert's own line (flattened, EVIDENCE_LINE_MAX), for a draft's evidence; the text above is the folded form */ line?: string };

/** An alert from a feed item, a report item or the triage batch ({ duty, text, fp?, scope? }) as the matcher reads it. The
 *  same shape triage-context.ts sends the broker's ?match=, so the agent's fit test and the broker's agree. */
export function alertOf(a: { duty?: unknown; text?: unknown; fp?: unknown; scope?: unknown } | null | undefined): InsightAlert {
	return {
		duty: str(a?.duty) ? a.duty.toLowerCase() : "",
		text: flat(normaliseAlert(str(a?.text) ? a.text : ""), MATCH_TEXT_MAX),
		fingerprint: str(a?.fp) && FP_RE.test(a.fp) ? a.fp : "",
		subject: (str(a?.scope) && a.scope ? flat(a.scope, SUBJECT_MAX) : "host").toLowerCase(),
		line: flat(str(a?.text) ? a.text : "", EVIDENCE_LINE_MAX),
	};
}

/** broker/memory.ts globMatch, repeated: case-insensitive, unanchored, `*` the only wildcard, each piece found with indexOf
 *  after the previous one (linear; greedy leftmost is correct for `*`-only patterns). An empty pattern matches nothing here
 *  (the broker refuses such patterns at storage; refusing here too keeps a malformed answer from fitting everything). */
export function globFits(pattern: string, text: string): boolean {
	const pieces = String(pattern).toLowerCase().split("*").filter(Boolean);
	if (!pieces.length) return false;
	const t = String(text).toLowerCase();
	let pos = 0;
	for (const piece of pieces) {
		const at = t.indexOf(piece, pos);
		if (at < 0) return false;
		pos = at + piece.length;
	}
	return true;
}

/** Whether one entry's match fits one alert (the broker's rule): a fingerprint of the entry equal to the alert's; else the
 *  same duty, the entry's subject (when it has one) equal to the alert's, and the pattern found in the normalised text. */
export function entryFits(m: MemoryMatchView, a: InsightAlert): boolean {
	if (a.fingerprint && m.fingerprints.includes(a.fingerprint)) return true;
	if (!m.duty || !m.pattern) return false;
	return m.duty === a.duty && (!m.subject || m.subject.toLowerCase() === a.subject) && globFits(m.pattern, a.text);
}
/** Whether an entry fits at least one of the alerts. */
export const fitsAny = (m: MemoryMatchView, alerts: readonly InsightAlert[]): boolean => alerts.some((a) => entryFits(m, a));

/**
 * The entries the triage context would have listed for these alerts: the fitting ones, ranked as the broker ranks them
 * (fingerprint-exact first, then subject-specific pattern matches, then general ones; newest first inside each rank), at
 * most MEMORY_CONTEXT_MAX. Used to count "in context, not cited" without threading the context's ids through the wiring.
 */
export function contextIdsFor(current: readonly MemoryEntryView[], alerts: readonly InsightAlert[]): string[] {
	const fps = new Set(alerts.map((a) => a.fingerprint).filter(Boolean));
	const ranked: { id: string; rank: number }[] = [];
	for (const e of current) {
		if (e.match.fingerprints.some((f) => fps.has(f))) ranked.push({ id: e.id, rank: 0 });
		else if (fitsAny({ ...e.match, fingerprints: [] }, alerts)) ranked.push({ id: e.id, rank: e.match.subject ? 1 : 2 });
	}
	ranked.sort((a, b) => a.rank - b.rank || idNum(b.id) - idNum(a.id));
	return ranked.slice(0, MEMORY_CONTEXT_MAX).map((r) => r.id);
}

// ------------------------------------------------------------------------------------------------ sightings

/** ledger.ts ledgerFeedItems' extra item after a doubled rate: "recurring alert <fp>: rate doubled to ...". */
const RATE_DOUBLED_RE = /^recurring alert [0-9a-f]{16}: rate doubled to /;
/** When the kept reports start: the oldest report's opening (epoch ms), or null with no report at all. A store that holds
 *  nothing before a time cannot show that nothing fired before it (reports were switched on 2026-12-12). */
export function reportsFloor(reports: unknown): number | null {
	let lo = Infinity;
	for (const r of Array.isArray(reports) ? reports as Report[] : []) if (r && typeof r.opened === "number" && Number.isFinite(r.opened)) lo = Math.min(lo, r.opened);
	return Number.isFinite(lo) ? lo : null;
}

/** One alert sighting from the kept history, with its time. */
export type Sighting = InsightAlert & { at: number };

/**
 * Every ALERT item of the kept incident reports as a sighting (repeats included: a repeat is still the alert firing), once
 * each (the same item can sit in two reports when a report was split or linked). Items without a readable time are skipped.
 * Not an array: null (the reports could not be read; every figure built on them is then "unknown").
 */
export function sightingsOf(reports: unknown): Sighting[] | null {
	if (!Array.isArray(reports)) return null;
	const seen = new Set<string>(), out: Sighting[] = [];
	for (const r of reports as Report[]) {
		for (const i of Array.isArray(r?.items) ? r.items : []) {
			if (!isObj(i) || i.level !== "alert") continue;
			// The ledger's extra "rate doubled" item (ledger.ts ledgerFeedItems) repeats an alert that is already an item of its
			// own (same time, same fingerprint, the original text after the prefix): counting it would count one sighting twice.
			if (str(i.text) && RATE_DOUBLED_RE.test(i.text)) continue;
			const at = str(i.at) ? Date.parse(i.at) : NaN;
			if (!Number.isFinite(at)) continue;
			const a = alertOf(i);
			const key = `${at}|${a.duty}|${a.fingerprint}|${a.subject}|${a.text}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ ...a, at });
		}
	}
	return out;
}

/** The ledger entries an entry's match fits (each read as an alert: its duty, its stored normalised pattern, its id as the
 *  fingerprint and its scope as the subject). Malformed entries are skipped. */
function ledgerFits(m: MemoryMatchView, ledger: unknown): { last_seen: number }[] {
	const byId = isObj(ledger) && isObj(ledger.byId) ? ledger.byId : {};
	const out: { last_seen: number }[] = [];
	for (const k of Object.keys(byId)) {
		const e = byId[k];
		if (!isObj(e) || !str(e.id) || !str(e.duty) || !str(e.pattern)) continue;
		const t = str(e.last_seen) ? Date.parse(e.last_seen) : NaN;
		if (!Number.isFinite(t)) continue;
		const a: InsightAlert = { duty: e.duty.toLowerCase(), text: flat(e.pattern, MATCH_TEXT_MAX), fingerprint: FP_RE.test(e.id) ? e.id : "", subject: (str(e.scope) && e.scope ? e.scope : "host").toLowerCase() };
		if (entryFits(m, a)) out.push({ last_seen: t });
	}
	return out;
}

// ------------------------------------------------------------------------------------------------ plans

/** A plan as these checks need it: its status and when its job finished (epoch ms, or null). */
export type PlanFact = { status: string; finished: number | null };
/** Plan id -> its fact; null = the broker has no such plan (404); an id that is ABSENT from the map could not be read. */
export type PlanFacts = ReadonlyMap<string, PlanFact | null>;

/** A plan record (GET /v1/plans/<id>) read field by field: status and job.finished; anything else of another shape is null. */
export function planFactOf(raw: unknown): PlanFact | null {
	if (!isObj(raw) || !str(raw.status)) return null;
	const f = isObj(raw.job) && str(raw.job.finished) ? Date.parse(raw.job.finished) : NaN;
	return { status: raw.status, finished: Number.isFinite(f) ? f : null };
}

/**
 * Read the plan records behind a set of plan ids (at most PLAN_READS_MAX, one GET /v1/plans/<id> each) through an injected
 * getter (a broker GET by verb). A 404 records null (no such plan); any other failure leaves the id out (unreadable).
 */
export async function readPlanFacts(ids: Iterable<string>, get: (verb: string) => Promise<unknown>, max = PLAN_READS_MAX, cache?: Map<string, PlanFact>): Promise<Map<string, PlanFact | null>> {
	const want = [...new Set([...ids].filter((p) => /^p-[a-z0-9]{10,40}$/.test(p)))].slice(0, max);
	const out = new Map<string, PlanFact | null>();
	// A FINAL plan never changes: kept in `cache` (the caller's, across ticks) and not read again. Others are read at most
	// PLAN_READS_PARALLEL at a time, so a tick over many entries never fires hundreds of requests at once.
	const todo: string[] = [];
	for (const id of want) { const c = cache?.get(id); if (c) out.set(id, c); else todo.push(id); }
	let next = 0;
	const worker = async () => {
		for (let k = next++; k < todo.length; k = next++) {
			const id = todo[k];
			try {
				const f = planFactOf(await get(`plans/${id}`));
				if (f) { out.set(id, f); if (cache && FINAL_STATUSES.has(f.status) && cache.size < 5000) cache.set(id, f); }
			} catch (e: any) { if (e?.status === 404) out.set(id, null); }
		}
	};
	await Promise.all(Array.from({ length: Math.min(PLAN_READS_PARALLEL, todo.length) }, worker));
	return out;
}

// ------------------------------------------------------------------------------------------------ ambition 1: does the fix hold?

export type FixVerdict = "holding" | "may-not-hold" | "no-fix-plans" | "unknown";
export type FixHold = {
	/** sightings in the 14 days before the last fix plan finished (from the kept reports) */ before14d: number;
	/** sightings after it finished (reports; at least 1 when the ledger saw the match since) */ since: number;
	verdict: FixVerdict;
	/** when the last fix plan finished (ISO), or null */ fixed_at: string | null;
	/** why the verdict is unknown (fixed words), when it is */ why?: string;
	/** the 14 days before the fix reach past the kept reports: before14d is a floor */ before_partial?: true;
	/** of `since`, how many are alerts of the incident being triaged now (fixHoldWithBatch) */ in_batch?: number;
	/** when `since` starts: the later of the fix and the entry's own writing (ISO) */ since_from?: string;
};

/**
 * Ambition 1, "does the fix hold?" for one entry. The fix time is the latest finish of the entry's plans that ended `done`.
 * - no plan ids: "no-fix-plans";
 * - the reports unreadable, a plan unreadable or unknown to the broker, no plan finished `done`, or a fix time in the
 *   future: "unknown" (with why);
 * - otherwise `since` >= 1: "may-not-hold"; 0: "holding", unless the fix is older than the kept reports (then "unknown":
 *   a quiet stretch the reports no longer cover proves nothing).
 * The ledger adds a lower bound: a matching ledger entry last seen after the fix makes `since` at least 1.
 * `plans`: the entry's plan records (readPlanFacts); absent = unreadable.
 */
export function fixHold(entry: MemoryEntryView, ledger: LedgerDoc | unknown, reports: unknown, now: number, plans?: PlanFacts, coveredFrom?: number | null): FixHold {
	const unknown = (why: string): FixHold => ({ before14d: 0, since: 0, verdict: "unknown", fixed_at: null, why });
	if (!entry.plans.length) return { before14d: 0, since: 0, verdict: "no-fix-plans", fixed_at: null };
	if (!plans) return unknown("the plan records could not be read");
	let fixAt = -Infinity;
	for (const p of entry.plans) {
		if (!plans.has(p)) return unknown(`plan ${p} could not be read`);
		const f = plans.get(p);
		if (f === null || f === undefined) return unknown(`plan ${p} is not known to the broker`);
		if (f.status === "done" && f.finished !== null) fixAt = Math.max(fixAt, f.finished);
	}
	if (!Number.isFinite(fixAt)) return unknown("no fix plan finished done");
	if (fixAt > now) return unknown("the fix finished after now");
	const s = sightingsOf(reports);
	if (!s) return unknown("the incident reports could not be read");
	const m = entry.match;
	// Fix round 1 (I3): "since" starts at the later of the fix and the entry's own writing. A recurrence already known when the
	// entry was written (a confirmed "fix may not hold" draft becomes a new entry with the same match and plans) is not news,
	// so the new entry starts from zero instead of raising the same suggestion again.
	const entryAt = entry.at ? Date.parse(entry.at) : NaN;
	const sinceFrom = Math.max(fixAt, Number.isFinite(entryAt) ? entryAt : -Infinity);
	let before14d = 0, since = 0;
	for (const x of s) {
		if (!entryFits(m, x)) continue;
		if (x.at > sinceFrom && x.at <= now) since++;
		else if (x.at <= fixAt && x.at > fixAt - FIX_BEFORE_MS) before14d++;
	}
	if (since === 0 && ledgerFits(m, ledger).some((l) => l.last_seen > sinceFrom && l.last_seen <= now)) since = 1;
	const fixed_at = new Date(fixAt).toISOString();
	const since_from = sinceFrom > fixAt ? { since_from: new Date(sinceFrom).toISOString() } : {};
	// Coverage: the kept reports reach back to the later of their retention limit and their real start (the caller's
	// `coveredFrom`, else the oldest report kept; no report at all = nothing covered). A before-window reaching past it is a
	// floor; a fix before it, with nothing seen since, proves nothing ("unknown", never "holding").
	const start = coveredFrom === undefined ? reportsFloor(reports) : coveredFrom;
	const floor = Math.max(now - REPORTS_KEPT_MS, start ?? now);
	const partial = fixAt - FIX_BEFORE_MS < floor ? { before_partial: true as const } : {};
	if (since >= 1) return { before14d, since, verdict: "may-not-hold", fixed_at, ...partial, ...since_from };
	if (sinceFrom < floor) return { before14d, since, verdict: "unknown", fixed_at, why: "the kept incident reports do not reach back to the fix", ...partial, ...since_from };
	return { before14d, since, verdict: "holding", fixed_at, ...partial, ...since_from };
}

const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;

/**
 * Fix round 1 (I4): the snapshot's fix check (up to MEMORY_INSIGHT_MS old, computed from reports that do not hold the batch
 * being triaged yet) plus the batch's own alerts that fit the entry and came after the later of the fix, the entry's writing
 * and the snapshot itself (so nothing is counted twice). An entry is in the context BECAUSE an alert fits it: if that alert is
 * the recurrence, triage must not read "0 since". A holding (or unknown-but-fixed) verdict becomes may-not-hold.
 */
export function fixHoldWithBatch(h: FixHold, entry: MemoryEntryView, batch: readonly Sighting[], snapshotAt: number): FixHold {
	if (!h.fixed_at || h.verdict === "no-fix-plans") return h;
	const from = Math.max(Date.parse(h.fixed_at), h.since_from ? Date.parse(h.since_from) : -Infinity, snapshotAt);
	const extra = batch.filter((x) => Number.isFinite(x.at) && x.at > from && entryFits(entry.match, x)).length;
	if (!extra) return h;
	const { why: _w, ...rest } = h;
	return { ...rest, since: h.since + extra, verdict: "may-not-hold", in_batch: extra };
}
/** The fix-hold figure in fixed words for the context line, the console and the CLI ("" for no-fix-plans). Labelled computed. */
export function fixHoldWords(h: FixHold): string {
	const day = h.fixed_at ? h.fixed_at.slice(0, 10) : "";
	const before = `${h.before_partial ? "at least " : ""}${h.before14d} in the 14 days before the fix (${day})`;
	if (h.verdict === "holding") return `fix check (computed from the kept reports): ${before}, 0 since`;
	if (h.verdict === "may-not-hold") return `fix check (computed from the kept reports): fired ${times(h.since)} since the fix (${day})${h.in_batch ? `, ${h.in_batch} of them among the alerts below` : ""}, ${before}: the fix may not hold`;
	if (h.verdict === "unknown") return `fix check unknown (${h.why ?? "not computed"})`;
	return "";
}

// ------------------------------------------------------------------------------------------------ ambition 8: possibly obsolete

/**
 * Ambition 8: the ids of current entries that look obsolete IN THE KEPT HISTORY: the entry itself was written more than 90
 * days before `now`; no kept report item and no ledger entry matched it in the last 90 days; and every plan it names
 * finished (or, unknown to the broker any more, cannot show recent use) more than 90 days ago. An entry with plans whose
 * records could not be read (or with plans and no `plans` given) is never listed. Listed for the owner only; never retracted.
 * `extra.reports` absent: the reports could not be read, so nothing is listed (absence of sightings proves nothing).
 */
export function obsolete(current: readonly MemoryEntryView[], ledger: LedgerDoc | unknown, now: number, extra: { reports?: unknown; plans?: PlanFacts } = {}): string[] {
	const s = sightingsOf(extra.reports);
	if (!s) return [];
	const since = now - OBSOLETE_MS;
	const out: string[] = [];
	for (const e of current) {
		const at = e.at ? Date.parse(e.at) : NaN;
		if (!Number.isFinite(at) || at > since) continue;
		if (s.some((x) => x.at > since && entryFits(e.match, x))) continue;
		if (ledgerFits(e.match, ledger).some((l) => l.last_seen > since)) continue;
		if (e.plans.length) {
			if (!extra.plans) continue;
			const recent = e.plans.some((p) => {
				if (!extra.plans!.has(p)) return true; // unreadable: cannot show it is old
				const f = extra.plans!.get(p);
				return !!f && (f.finished === null ? !FINAL_STATUSES.has(f.status) : f.finished > since);
			});
			if (recent) continue;
		}
		out.push(e.id);
	}
	return out;
}

// ------------------------------------------------------------------------------------------------ ambition 2: citations

export type CitationCheck = {
	/** the cited ids that passed (in the answer's order) */ kept: string[];
	/** the passed citations with how they were cited (and triage's reason for a contradiction) */ keptCitations: Citation[];
	/** cited ids removed, each with a fixed reason (never the answer's text) */ removed: { id: string; why: string }[];
	/** ids the context gave this investigation that the answer did not cite (a measure of use) */ uncited: string[];
};

/**
 * Ambition 2 on a list of citations (memory-view.ts citations). A citation passes when its entry is CURRENT and its match
 * fits at least one of the incident's alerts; otherwise it is removed with a fixed reason. `current` null = the memory could
 * not be read: every citation is removed as unverifiable (fail closed, as checkCause without a VM list).
 */
export function checkCitationList(cited: readonly Citation[], contextIds: readonly string[], current: readonly MemoryEntryView[] | null, alerts: readonly InsightAlert[]): CitationCheck {
	const kept: string[] = [], keptCitations: Citation[] = [], removed: { id: string; why: string }[] = [];
	const ids = new Set<string>();
	for (const c of Array.isArray(cited) ? cited : []) {
		if (!c || !str(c.id) || !MEMORY_ID_RE.test(c.id) || ids.has(c.id)) continue;
		ids.add(c.id);
		if (!current) { removed.push({ id: c.id, why: CHECK_REASONS.unreadable }); continue; }
		const e = current.find((x) => x.id === c.id);
		if (!e) { removed.push({ id: c.id, why: CHECK_REASONS.notCurrent }); continue; }
		if (!fitsAny(e.match, alerts)) { removed.push({ id: c.id, why: CHECK_REASONS.noFit }); continue; }
		kept.push(c.id);
		keptCitations.push({ id: c.id, how: c.how, ...(c.how === "contradicts" && str(c.reason) && c.reason ? { reason: c.reason } : {}) });
	}
	const uncited = current ? contextIds.filter((id) => !ids.has(id)) : [];
	return { kept, keptCitations, removed, uncited };
}

/** Ambition 2 over a triage answer's text (task 5 brief interface). */
export function checkCitations(reportText: unknown, contextIds: readonly string[], current: readonly MemoryEntryView[] | null, alerts: readonly InsightAlert[]): CitationCheck {
	return checkCitationList(citations(reportText), contextIds, current, alerts);
}

/** The incident's alerts as the matcher reads them: the report's ALERT items. */
export function reportAlerts(r: Report | null | undefined): InsightAlert[] {
	return (Array.isArray(r?.items) ? r!.items : []).filter((i) => isObj(i) && i.level === "alert").map(alertOf);
}

// ------------------------------------------------------------------------------------------------ ambition 3: grounded drafts

/** What a draft is checked against: the alerts of the investigation it came from and its plan records. */
export type Investigation = { alerts: readonly InsightAlert[]; plans?: PlanFacts };

/**
 * Ambition 3: whether a model draft is grounded. Refused (with a fixed reason naming the plan id where one is at fault):
 * no investigation known (the agent restarted since it began, or it is not an automatic investigation), a plan id the
 * broker cannot show, does not know, or that is not final, or a match that fits none of the investigation's alerts.
 */
export function groundDraft(draft: Pick<DraftBody, "match" | "plans"> | null | undefined, investigation: Investigation | null | undefined): { ok: boolean; why?: string } {
	if (!investigation || !Array.isArray(investigation.alerts)) return { ok: false, why: "this investigation's alerts are not known (the agent may have restarted since it began), so the draft cannot be checked" };
	for (const p of Array.isArray(draft?.plans) ? draft!.plans : []) {
		if (!investigation.plans || !investigation.plans.has(p)) return { ok: false, why: `plan ${p} could not be read from the broker` };
		const f = investigation.plans.get(p);
		if (!f) return { ok: false, why: `plan ${p} does not exist` };
		if (!GROUNDING_STATUSES.has(f.status)) return { ok: false, why: FINAL_STATUSES.has(f.status) ? `plan ${p} never ran (it is ${flat(f.status, 20)}), so it fixed nothing` : `plan ${p} has not finished (it is ${flat(f.status, 20) || "of unknown status"})` };
	}
	const view = matchViewOf(draft?.match);
	if (!fitsAny(view, investigation.alerts)) return { ok: false, why: "its match fits none of this investigation's alerts (patterns are matched against the alert text with numbers, times and addresses folded: write * for them, or give the alert's fingerprint)" };
	return { ok: true };
}

// ------------------------------------------------------------------------------------------------ ambition 4: contradiction drafts

/** A draft raised by code: the route's body with the supersede fields set (Task 5 fix round 1: the broker's agent route takes
 *  top-level kind "supersede", target and reason, and keeps one open supersede draft per target). */
export type SuggestedDraft = DraftBody & { kind: "supersede"; target: string; reason: string; evidence: { alerts: string[]; plans: string[] } };

/** The entry's match as a draft's match (only the parts it has). */
const matchOfEntry = (m: MemoryMatchView): DraftBody["match"] => ({
	...(m.fingerprints.length ? { fingerprints: [...m.fingerprints] } : {}), ...(m.duty ? { duty: m.duty } : {}), ...(m.pattern ? { pattern: m.pattern } : {}), ...(m.subject ? { subject: m.subject } : {}),
});
/** The target id first, then the entry's own refs that the broker accepts (its allow-list), at most REFS_MAX. */
const refsWith = (target: string, refs: readonly string[]): string[] => [target, ...refs.filter((r) => r !== target && REF_SHAPES.some((re) => re.test(r)))].slice(0, REFS_MAX);
/** A cause or fix as the broker accepts it: one block of text at most `n` characters ("not given" when empty). */
const textField = (t: string, n: number) => cut(t.trim() || "not given", n);

/**
 * A draft's evidence (fix round 1, ambition 3: "the page shows which alert lines and plan ids back it"): the lines of the
 * given alerts that the match fits (the alerts' own lines, already scrubbed by the feed; flattened and cut again), at most
 * EVIDENCE_ALERTS_MAX of EVIDENCE_LINE_MAX characters each, unique, and the plan ids. Never more.
 */
export function evidenceFor(match: MemoryMatchView, alerts: readonly InsightAlert[], plans: readonly string[]): { alerts: string[]; plans: string[] } {
	const lines: string[] = [];
	for (const a of alerts) {
		if (lines.length >= EVIDENCE_ALERTS_MAX) break;
		const l = flat(a.line || a.text, EVIDENCE_LINE_MAX);
		if (l && entryFits(match, a) && !lines.includes(l)) lines.push(l);
	}
	return { alerts: lines, plans: [...plans] };
}
/** A draft's match as the matcher reads it. */
export function matchViewOf(m: DraftBody["match"] | null | undefined): MemoryMatchView {
	return {
		fingerprints: Array.isArray(m?.fingerprints) ? m!.fingerprints.filter((f) => str(f) && FP_RE.test(f)) : [],
		duty: str(m?.duty) ? m!.duty.toLowerCase() : null, pattern: str(m?.pattern) && m!.pattern ? m!.pattern : null, subject: str(m?.subject) && m!.subject ? m!.subject : null,
	};
}

/**
 * Ambition 4: a SUPERSEDE draft of an entry triage said the facts contradict: kind "supersede", target, and triage's reason
 * in `reason` (model text from an investigation: the owner reads it on the broker's page as text and edits or dismisses the
 * draft; DRAFT_REASON_MAX). The content starts as the entry's own (match, title, cause, fix, plans; refs start with the
 * target), for the owner to correct. Evidence: the incident's alert lines that the entry's match fits.
 */
export function contradictionDraft(entry: MemoryEntryView, reason: string, source: { conversation: string; submission?: number }, alerts: readonly InsightAlert[] = []): SuggestedDraft {
	return {
		match: matchOfEntry(entry.match), title: textField(entry.title, TITLE_MAX),
		cause: textField(entry.cause, CAUSE_MAX), fix: textField(entry.fix, FIX_MAX), plans: [...entry.plans], refs: refsWith(entry.id, entry.refs),
		source: { conversation: source.conversation, ...(Number.isSafeInteger(source.submission) && source.submission! > 0 ? { submission: source.submission } : {}), by: "triage" },
		kind: "supersede", target: entry.id, reason: cut(`Triage said the facts contradict ${entry.id}: ${flat(reason, DRAFT_REASON_MAX) || "no reason given"}`, DRAFT_REASON_MAX),
		evidence: evidenceFor(entry.match, alerts, []),
	};
}

/**
 * Ambition 1's suggestion: a SUPERSEDE draft of the entry whose fix may not hold, the computed figures as its reason, the
 * content the entry's own (for the owner to correct), the sightings since the fix as evidence. Raised by code, never an
 * alert; confirming it replaces the entry, whose successor's fix check starts from zero (fixHold counts from its writing).
 */
export function fixHoldDraft(entry: MemoryEntryView, hold: FixHold, since: readonly InsightAlert[] = []): SuggestedDraft {
	return {
		match: matchOfEntry(entry.match), title: textField(entry.title, TITLE_MAX),
		cause: textField(entry.cause, CAUSE_MAX), fix: textField(entry.fix, FIX_MAX), plans: [...entry.plans], refs: refsWith(entry.id, entry.refs),
		source: { conversation: FIX_CHECK_SOURCE, by: "triage" },
		kind: "supersede", target: entry.id,
		reason: cut(`Fix may not hold (computed by the agent from the kept incident reports): ${entry.id}'s match fired ${times(hold.since)} since its last fix plan finished (${hold.fixed_at?.slice(0, 10) ?? "unknown"}), ${hold.before_partial ? "at least " : ""}${hold.before14d} in the 14 days before.`, DRAFT_REASON_MAX),
		evidence: evidenceFor(entry.match, since, entry.plans),
	};
}
/** The once-only key of a fix-hold suggestion: one per entry and fix time (a later fix plan gives a new key). */
export const fixHoldKey = (entry: MemoryEntryView, hold: FixHold) => `hold:${entry.id}:${hold.fixed_at ?? "unknown"}`;
/** The once-only key of a contradiction draft: one per ENTRY while a draft may be open (fix round 1, I2). */
export const contradictionKey = (entryId: string) => `contra:${entryId}`;
/** Drafts expire after 14 days at the broker; a contradiction key lasts as long, so a later contradiction drafts again. */
export const CONTRA_KEY_MS = 14 * DAY;

// ------------------------------------------------------------------------------------------------ filing (fix round 1, minor 2)

/** The draft keys already filed (key -> expiry epoch ms, 0 = never), kept in a small JSON file by the wiring. */
export type DraftKeys = { has(key: string, now: number): boolean; add(key: string, now: number, ttlMs?: number): void };
/** At most this many keys are kept (the oldest go first). */
export const DRAFT_KEYS_MAX = 500;
/**
 * Draft keys in a JSON file (mode 600, written whole through a temporary file and a rename). An unreadable file starts empty
 * (at worst one suggestion is filed again: the broker's one-open-per-target rule then answers 409 "already open"). Expired
 * keys are dropped when the file is written.
 */
export function draftKeysAt(file: string): DraftKeys {
	let keys: Record<string, number> = {};
	try {
		const j = JSON.parse(readFileSync(file, "utf8"));
		if (isObj(j?.keys)) for (const [k, v] of Object.entries(j.keys)) if (typeof v === "number" && Number.isFinite(v)) keys[k] = v;
	} catch { keys = {}; }
	const live = (k: string, now: number) => Object.hasOwn(keys, k) && (keys[k] === 0 || keys[k] > now);
	return {
		has: live,
		add(key, now, ttlMs) {
			keys[key] = ttlMs ? now + ttlMs : 0;
			const kept = Object.entries(keys).filter(([k]) => live(k, now)).slice(-DRAFT_KEYS_MAX);
			keys = Object.fromEntries(kept);
			const tmp = `${file}.tmp-${process.pid}`;
			writeFileSync(tmp, JSON.stringify({ keys }), { mode: 0o600 });
			renameSync(tmp, file);
		},
	};
}

/** Draft keys in memory only (tests, and the reports tick when no file is wired). */
export function memoryDraftKeys(): DraftKeys {
	const keys = new Map<string, number>();
	return { has: (k, now) => keys.has(k) && (keys.get(k) === 0 || keys.get(k)! > now), add: (k, now, ttl) => { keys.set(k, ttl ? now + ttl : 0); } };
}

/** At most this many drafts may be open at the broker (its DRAFTS_OPEN_MAX). */
export const DRAFTS_OPEN_MAX = 20;
export type FileOutcome = "skipped" | "full" | "filed" | "covered" | "clash" | "refused" | "failed";
export type FileCtx = { keys: DraftKeys; post: (body: DraftBody) => Promise<unknown>; log: (m: string) => void; now: number;
	/** the open drafts now (from GET /v1/memory), counted up after each filed draft (minor 3); null = unknown */ open: { count: number | null } };

/**
 * File one code-raised draft once (fix round 1, I2 and minors 2-3). Outcomes:
 *   skipped   its key is already filed (and not expired): nothing sent
 *   full      20 drafts are open (counted locally, or the broker's 409 reason open_limit): NOT marked, tried later
 *   filed     the broker accepted it: key marked, the open count goes up
 *   covered   409 reason target_open (a supersede draft for this same target already waits for the owner): key marked
 *   clash     409 reason fingerprint_open (an UNRELATED open draft shares a fingerprint): NOT marked and NOT "a supersede draft
 *             waits" (final fix wave M5: the old text match counted it as covered and spent the fix-hold key); tried later,
 *             once that draft is confirmed, dismissed or expired
 *   refused   400/404/422 (its content or target is refused; it would be every time): key marked, one log line
 *   failed    anything else (503 writes off, unreachable): NOT marked, tried later
 * Final fix wave M5: the 409s are told apart by the broker's machine `reason` (brokerPost puts it on the error), never by its
 * words; a 409 without a known reason (an older broker) counts as "no room now" (full), never as filed or covered.
 */
export async function fileDraft(body: DraftBody, key: string, ctx: FileCtx, ttlMs?: number): Promise<FileOutcome> {
	if (ctx.keys.has(key, ctx.now)) return "skipped";
	if (ctx.open.count !== null && ctx.open.count >= DRAFTS_OPEN_MAX) return "full";
	try {
		await ctx.post(body);
		ctx.keys.add(key, ctx.now, ttlMs);
		if (ctx.open.count !== null) ctx.open.count++;
		return "filed";
	} catch (e: any) {
		const st = Number(e?.status), reason = typeof e?.reason === "string" ? e.reason : "";
		if (st === 409 && reason === "open_limit") { ctx.open.count = DRAFTS_OPEN_MAX; return "full"; }
		if (st === 409 && reason === "target_open") { ctx.keys.add(key, ctx.now, ttlMs); return "covered"; }
		if (st === 409 && reason === "fingerprint_open") return "clash";
		if (st === 400 || st === 404 || st === 422) { ctx.keys.add(key, ctx.now, ttlMs); ctx.log(`memory: a draft (${key}) was refused by the broker (HTTP ${st}); not tried again`); return "refused"; }
		if (st === 409) return "full"; // another 409: counted as "no room now", never as filed
		return "failed";
	}
}

/**
 * The insight tick's suggestions (ambition 1): for every entry whose fix may not hold, one supersede draft per entry and fix
 * time (fileDraft rules). Stops at the first "full". Returns the outcomes by entry id, for the log.
 */
export async function fileFixHoldSuggestions(current: readonly MemoryEntryView[], byId: Record<string, EntryInsight>, reports: unknown, ctx: FileCtx): Promise<Record<string, FileOutcome>> {
	const out: Record<string, FileOutcome> = {};
	const s = sightingsOf(reports) ?? [];
	for (const e of current) {
		const h = byId[e.id]?.hold;
		if (!h || h.verdict !== "may-not-hold" || !h.fixed_at) continue;
		const from = Math.max(Date.parse(h.fixed_at), h.since_from ? Date.parse(h.since_from) : -Infinity);
		const since = s.filter((x) => x.at > from && x.at <= ctx.now).sort((a, b) => b.at - a.at);
		const r = await fileDraft(fixHoldDraft(e, h, since), fixHoldKey(e, h), ctx);
		out[e.id] = r;
		if (r === "filed") ctx.log(`memory: ${e.id}'s fix may not hold (computed: ${h.since} since the fix); a supersede draft waits for the owner`);
		if (r === "full") break;
	}
	return out;
}

// ------------------------------------------------------------------------------------------------ per-entry view (console, context)

/** What the console and the context show beside an entry. */
export type EntryInsight = { hold: FixHold; obsolete: boolean; contradicted_in: string[]; cited_in: number;
	/** a report recorded that the broker ACCEPTED a supersede draft for this entry (or already held one): reports' insight.memoryDrafted */
	supersede_filed: boolean };
/** Report id shape (reports.ts ids) for the contradicted-in list. */
const REPORT_ID_RE = /^[a-z0-9][a-z0-9-]{0,60}$/i;

/**
 * Every current entry's computed figures at once: the fix check, whether it is possibly obsolete, the reports whose triage
 * answer CONTRADICTED it (checked citations only: insight.memoryCited stores only those that passed) and how many cited it.
 */
export function entryInsights(current: readonly MemoryEntryView[], src: { ledger: unknown; reports: unknown; plans?: PlanFacts; now: number; coveredFrom?: number | null }): Record<string, EntryInsight> {
	const obs = new Set(obsolete(current, src.ledger, src.now, { reports: src.reports, plans: src.plans }));
	const out: Record<string, EntryInsight> = {};
	for (const e of current) out[e.id] = { hold: fixHold(e, src.ledger, src.reports, src.now, src.plans, src.coveredFrom), obsolete: obs.has(e.id), contradicted_in: [], cited_in: 0, supersede_filed: false };
	for (const r of Array.isArray(src.reports) ? src.reports as Report[] : []) {
		for (const c of citationsOf(isObj(r?.insight) ? (r.insight as any).memoryCited : undefined)) {
			const x = out[c.id];
			if (!x) continue;
			x.cited_in++;
			if (c.how === "contradicts" && str(r.id) && REPORT_ID_RE.test(r.id) && !x.contradicted_in.includes(r.id) && x.contradicted_in.length < 10) x.contradicted_in.push(r.id);
		}
		const drafted = isObj(r?.insight) && Array.isArray((r.insight as any).memoryDrafted) ? (r.insight as any).memoryDrafted : [];
		for (const id of drafted) if (str(id) && out[id]) out[id].supersede_filed = true;
	}
	return out;
}

// ------------------------------------------------------------------------------------------------ ambition 5: the digest's facts

/** The digest's Memory facts: ids and counts only (never title, cause, fix or reason text). Null = could not be counted. */
export type MemoryDigest = {
	added: string[]; retracted: string[] | null; cited: string[]; contradicted: string[];
	/** entries the context gave an investigation that its answer did not cite (summed over the period's reports) */ uncited: number;
	/** citations the code check removed in the period */ removed: number;
	drafts_open: number | null; may_not_hold: string[]; obsolete: string[];
	/** RSI R1 Task 14: the "Lesson trials" rows' facts (digest-wire.ts lessonTrialsFacts), absent when the broker named no trial. */
	trials?: LessonTrialsDigest;
};
/**
 * RSI R1 Task 14 (spec section 9, ruling T14a): the weekly digest's "Lesson trials" facts, built ONLY from what GET /v1/memory
 * already serves the agent (each current entry's newest trial word, broker trials.ts entryTrial, and the suspended list); the
 * container never reads the Mac's eval folder. Entry ids per verdict bucket, never text; sealed results never reach the route.
 * `unclear` = "no clear effect"; `stale` / `changed` = "untested (stale)" / "untested (changed since tested)"; `none` = a current
 * entry with no trial word; `suspended` = the entries the trial rule holds suspended NOW, or null when the route did not list them.
 */
export type LessonTrialsDigest = { current: number; helps: string[]; hurts: string[]; floor: string[]; unclear: string[]; untested: string[]; stale: string[]; changed: string[];
	none: string[]; origin_unknown: string[]; suspended: string[] | null;
	/** RSI R1 final review (ruling F5): the word "sealed: floor" (a floor seen only on too few sealed cases); absent in digests stored before it */
	sealed_floor?: string[] };
const ids = (xs: Iterable<string>) => [...new Set([...xs].filter((x) => MEMORY_ID_RE.test(x)))].sort((a, b) => idNum(a) - idNum(b));

/**
 * The digest's Memory facts for the window [from, to): entries added (current entries and supersedes written in it),
 * retracted (retract records in it, from the chains the wiring read; null when they could not all be read), cited and
 * contradicted (checked citations of reports touching the window), the uncited and removed counts, the drafts waiting now,
 * and the fixes that may not hold and the possibly obsolete entries now.
 */
export function memoryDigestFacts(src: { current: readonly MemoryEntryView[]; drafts_open: number | null; retracts: { id: string; at: string | null }[] | null; reports: unknown; insights: Record<string, EntryInsight> }, from: number, to: number): MemoryDigest {
	const inWin = (iso: string | null) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) && t >= from && t < to; };
	const cited: string[] = [], contradicted: string[] = [];
	let uncited = 0, removed = 0;
	for (const r of Array.isArray(src.reports) ? src.reports as Report[] : []) {
		if (!r || typeof r.opened !== "number" || r.opened >= to || (typeof r.closed === "number" && r.closed < from)) continue;
		const ins = isObj(r.insight) ? r.insight as any : {};
		for (const c of citationsOf(ins.memoryCited)) (c.how === "contradicts" ? contradicted : cited).push(c.id);
		const mc = isObj(ins.memoryCheck) ? ins.memoryCheck : {};
		if (Number.isSafeInteger(mc.removed) && mc.removed > 0) removed += mc.removed;
		if (Array.isArray(mc.uncited)) uncited += mc.uncited.filter((x: unknown) => str(x) && MEMORY_ID_RE.test(x)).length;
	}
	const ins = Object.entries(src.insights ?? {});
	return {
		added: ids(src.current.filter((e) => inWin(e.at)).map((e) => e.id)),
		retracted: src.retracts ? ids(src.retracts.filter((x) => inWin(x.at)).map((x) => x.id)) : null,
		cited: ids(cited), contradicted: ids(contradicted), uncited, removed,
		drafts_open: src.drafts_open,
		may_not_hold: ids(ins.filter(([, v]) => v.hold.verdict === "may-not-hold").map(([k]) => k)),
		obsolete: ids(ins.filter(([, v]) => v.obsolete).map(([k]) => k)),
	};
}

/** The retract records among history answers (GET /v1/memory?history=<id>: { history: [...] }), id and time only. */
export function retractsOf(histories: readonly unknown[]): { id: string; at: string | null }[] {
	const out = new Map<string, string | null>();
	for (const h of histories) for (const e of isObj(h) && Array.isArray(h.history) ? h.history : []) {
		if (isObj(e) && e.kind === "retract" && str(e.id) && MEMORY_ID_RE.test(e.id)) out.set(e.id, str(e.at) && Number.isFinite(Date.parse(e.at)) ? new Date(Date.parse(e.at)).toISOString() : null);
	}
	return [...out].map(([id, at]) => ({ id, at }));
}
/** The entry ids whose chains must be read to find retracts: every id from m1 to a few past the highest known one that is not
 *  current (a superseded or retracted entry, or a retract record), at most `max`. Over the cap: null (count unknown). */
export function idsToProbe(current: readonly MemoryEntryView[], extra = 3, max = 30): string[] | null {
	const known = new Set(current.map((e) => e.id));
	let hi = 0;
	for (const e of current) { hi = Math.max(hi, idNum(e.id)); if (e.target) hi = Math.max(hi, idNum(e.target)); }
	const out: string[] = [];
	for (let k = 1; k <= hi + extra; k++) if (!known.has(`m${k}`)) out.push(`m${k}`);
	return out.length > max ? null : out;
}
