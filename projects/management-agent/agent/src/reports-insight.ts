// reports-insight.ts: the incident reports' "ambitions" (roadmap 2.3, Task 3; spec
// docs/superpowers/specs/2026-12-12-incident-reports-design.md, section "Ambitions"):
//   1. episode memory   episodeMemory(): has this episode been seen before, how did it end, is it a KNOWN PATTERN?
//   2. cause fact-check checkCause(): the model's (at most three) "probably" cause lines, checked in code against the
//                       report's facts; a line naming a VM, plan id, duty or time that the report cannot vouch for is dropped
//   3. next step        nextStep(): when an owner-approved plan verb fits, how it fared on the same fingerprints before
//   4. spoken line      spokenLine(): one short sentence for the digest and the MCP session start
//   (roadmap 3.3)       memoryCitationInsight(): the triage answer's memory citations checked in code (memory-insight.ts)
// (The timeline figure, ambition 3 of the spec, is the console's: Task 6.)
//
// Pure functions: no clock, no I/O, no model; none changes its inputs. Facts come from code (Task 2's buildFacts); this
// module never adds a fact and never repeats guest text, item text or a cause line in anything it composes.
//
// Facts: Task 2 (reports-facts.ts) is built in parallel, so this module does not import its `Facts` type (controller
// ruling J). It declares FactsLike, the structural subset it reads, copied from the plan's Task 2 interface; the wiring
// passes the real Facts, which is assignable to it. Past reports carry their facts as `unknown` (Report.facts), so every
// read of a PAST report's facts goes through factsOf(), which accepts only the expected shape (anything else = unknown).
//
// Known limit of the cause fact-check (accepted by the controller): it recognises a VM only by the names in `vms` (the
// site's VM list). A VM name the model invents, one that is in no list, cannot be told from an ordinary word and passes.
import type { Report } from "./reports.ts";
// Roadmap 3.3 (incident memory, Task 5): the citation check (memoryCitationInsight, at the end of this file).
import { citationsOf, type Citation, type MemoryEntryView } from "./memory-view.ts";
import { checkCitationList, contextIdsFor, reportAlerts } from "./memory-insight.ts";

/** The parts of Task 2's Facts this module reads (same field names and types; the real Facts is assignable to it). */
export type FactsLike = {
	span: { from: string; to: string };
	complete: boolean;
	missing?: string[];
	plans: { id: string; verb: string; status: string; at: string; vm?: string }[];
	actions: { at: string; source: "autopilot" | "guard" | "hardware"; text: string }[];
	guestsDown: { vm: string; minutes: number }[];
};

export type Memory = { seen: number; last?: { id: string; at: string; minutes: number; cause?: string; resolvedBy: "plan" | "autopilot" | "itself" | "unknown" }; knownPattern: boolean };
export type TrackRecord = { verb: string; ok: number; of: number };

const MIN = 60_000, DAY_MIN = 1440;
/** Fingerprint-set match: Jaccard index at least this, and at least one fingerprint shared. */
export const MATCH_JACCARD = 0.5;
/** A known pattern needs at least this many past matches (all closed by themselves, no guest down, none serious). */
export const KNOWN_PATTERN_MIN = 3;
/** checkCause: kept lines, characters per line, the margin around the span for a named time, lines examined at most. */
export const CAUSE_LINES_MAX = 3, CAUSE_LINE_MAX = 200, CAUSE_TIME_MARGIN_MS = 5 * MIN, CAUSE_EXAMINE_MAX = 19;

/**
 * The plan verbs the next step may name: owner-approved verbs of broker/plans.ts (each a `case` of its resolve(); the
 * test checks that against the file's text) that act on one VM or on the host's guests and need nothing but a target.
 * Left out on purpose: destroying or deleting verbs, builds (vm_build, vm_build_iso, sandbox_create), free-form commands
 * (vm_exec, vm_setup, sandbox_exec, vm_delegate), sandbox and containment verbs (vm_contain, vm_release: a security
 * decision), snapshots, firmware, host_maintenance and host_bios (a whole-host cycle is never a "next step" suggestion), and the
 * autopilot's internal rb_* verbs (resolve() refuses them from any caller, so the agent could never propose one).
 * The track record counts only plans of exactly the same verb: an autopilot rb_reboot is not counted for vm_clean_reboot.
 */
// host_guests_up is accepted by the controller but needs the host cycle's plan id as its argument, and FactsLike carries
// none: it is left out until the wiring supplies a cycle id (controller ruling on Task 3's concerns).
export const NEXT_STEP_VERBS: readonly string[] = Object.freeze(["vm_start", "vm_clean_reboot", "patch_vm"]);
/** How the next-step line names each verb (fixed words). */
const VERB_WORDS: Record<string, string> = { vm_start: "starting the VM", vm_clean_reboot: "a clean reboot", patch_vm: "patching the VM", host_guests_up: "starting the guests" };
/** The autopilot's internal verbs (broker/plans.ts INTERNAL_VERB_RE): a run of one means the autopilot acted. */
const INTERNAL_VERB_RE = /^rb_[a-z_]+$/;
/** Plan statuses that mean the plan ran (or was running); "done" alone means it worked. */
const RAN = new Set(["done", "failed", "executing", "resuming", "interrupted"]);
/** Plan statuses that mean the plan is still to come or still running: the next step does not offer the same verb again. */
const UNDER_WAY = new Set(["pending", "approved", "executing", "resuming"]);

// ------------------------------------------------------------------------------------------------ reading past facts

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === "string";
const ms = (s: unknown): number => (str(s) ? Date.parse(s) : NaN);

/**
 * A past report's facts in the expected shape, or null when they are absent or unreadable (span without two parseable
 * times, or no plans list). Malformed entries of a list are left out; the lists are never trusted beyond their shape.
 */
function factsOf(x: unknown): FactsLike | null {
	if (!isObj(x) || !isObj(x.span) || !Number.isFinite(ms(x.span.from)) || !Number.isFinite(ms(x.span.to)) || !Array.isArray(x.plans)) return null;
	const plans = x.plans.filter((p): p is FactsLike["plans"][number] => isObj(p) && str(p.id) && str(p.verb) && str(p.status) && str(p.at));
	const actions = Array.isArray(x.actions) ? x.actions.filter((a): a is FactsLike["actions"][number] => isObj(a) && str(a.at) && str(a.source)) : [];
	const guestsDown = Array.isArray(x.guestsDown) ? x.guestsDown.filter((g): g is FactsLike["guestsDown"][number] => isObj(g) && str(g.vm) && typeof g.minutes === "number") : [];
	const missing = Array.isArray(x.missing) ? x.missing.filter(str) : [];
	return { span: { from: x.span.from as string, to: x.span.to as string }, complete: x.complete === true, missing, plans, actions, guestsDown };
}
/** Whether an ISO time falls inside a facts span (both ends included). */
const inSpan = (f: FactsLike, at: string) => { const t = ms(at); return Number.isFinite(t) && t >= ms(f.span.from) && t <= ms(f.span.to); };

// ------------------------------------------------------------------------------------------------ episode memory

/** The report's fingerprint set (the ledger fingerprints its items carry). */
function fpSet(r: Report): Set<string> {
	const s = new Set<string>();
	for (const i of Array.isArray(r.items) ? r.items : []) if (i && str(i.fp) && i.fp) s.add(i.fp);
	return s;
}
/** Jaccard match of two fingerprint sets: at least one shared and |A∩B| / |A∪B| >= MATCH_JACCARD. */
function fpMatch(a: Set<string>, b: Set<string>): boolean {
	if (!a.size || !b.size) return false;
	let shared = 0;
	for (const x of a) if (b.has(x)) shared++;
	return shared > 0 && shared / (a.size + b.size - shared) >= MATCH_JACCARD;
}
/** The closed past reports (other than `report` itself) whose fingerprint set matches, newest opening first. */
function matches(report: Report, past: readonly Report[]): Report[] {
	const mine = fpSet(report);
	return past.filter((p) => p && p.id !== report.id && p.status === "closed" && typeof p.closed === "number" && fpMatch(mine, fpSet(p)))
		.sort((x, y) => y.opened - x.opened);
}
/** How a closed past report ended, from its facts. Anything the facts cannot show (no facts, incomplete facts, a guard or
 *  hardware action, a plan that ran but did not finish well) is "unknown": unknown is never read as "by itself". Exported for
 *  the digest's "handled without you" count (digest-extra.ts), so the rule lives in one place. */
export function resolvedBy(r: Report): "plan" | "autopilot" | "itself" | "unknown" {
	if (r.status !== "closed") return "unknown";
	const f = factsOf(r.facts);
	if (!f || !f.complete) return "unknown";
	const ran = f.plans.filter((p) => RAN.has(p.status) && inSpan(f, p.at));
	if (ran.some((p) => !INTERNAL_VERB_RE.test(p.verb) && p.status === "done")) return "plan";
	if (ran.some((p) => INTERNAL_VERB_RE.test(p.verb)) || f.actions.some((a) => a.source === "autopilot")) return "autopilot";
	if (ran.length || f.actions.length) return "unknown";
	return "itself";
}
/** Whether a report is serious: its kind, a serious event on it, or a link to a serious report among `past`. */
function seriousOf(r: Report, past: readonly Report[]): boolean {
	if (r.kind === "serious" || r.serious || (Array.isArray(r.seriousAll) && r.seriousAll.length)) return true;
	const links = new Set(Array.isArray(r.links) ? r.links : []);
	return past.some((p) => p && links.has(p.id) && (p.kind === "serious" || !!p.serious));
}
/** Whether any guest was down during a past report (facts missing: treated as "may have been", i.e. true). */
function guestsWereDown(r: Report): boolean {
	const f = factsOf(r.facts);
	return !f || !f.complete || f.guestsDown.some((g) => g.minutes > 0);
}

/**
 * Episode memory (ambition 1): how often this episode's fingerprint set was seen before, the newest such episode, and
 * whether it is a KNOWN PATTERN. The wiring suppresses the open push of a known pattern, so the rule is strict: only a
 * standard report, and at least KNOWN_PATTERN_MIN past matches that all closed by themselves (complete facts, no plan, no
 * autopilot or other action), with no guest down and none of them serious (or linked to a serious report).
 */
export function episodeMemory(report: Report, past: readonly Report[]): Memory {
	const m = matches(report, Array.isArray(past) ? past : []);
	if (!m.length) return { seen: 0, knownPattern: false };
	const n = m[0];
	// The stored cause comes from loosely typed state: kept printable and cut, like a dropped line.
	const cause = Array.isArray(n.cause) && str(n.cause[0]) && n.cause[0].trim() ? printable(n.cause[0]) : undefined;
	const last: NonNullable<Memory["last"]> = { id: n.id, at: new Date(n.opened).toISOString(), minutes: Math.max(0, Math.round(((n.closed as number) - n.opened) / MIN)),
		...(cause !== undefined ? { cause } : {}), resolvedBy: resolvedBy(n) };
	const knownPattern = report.kind === "standard" && !report.serious && m.length >= KNOWN_PATTERN_MIN
		&& m.every((p) => resolvedBy(p) === "itself" && !guestsWereDown(p) && !seriousOf(p, past));
	return { seen: m.length, last, knownPattern };
}

// ------------------------------------------------------------------------------------------------ next step

/**
 * The next step with a track record (ambition 4): among NEXT_STEP_VERBS, the verb that did best on past episodes with a
 * matching fingerprint set. A past episode counts for a verb ("of") when a plan of that verb ran inside its facts span; it
 * counts as "ok" when such a plan finished `done` no later than the episode closed (and the episode then closed). Verbs
 * that never worked are not offered, nor a verb already pending or running in this report. Past episodes whose plans
 * could not be read are left out. The line is fixed words, the verb and two numbers: never a VM name or item text.
 */
export function nextStep(report: Report, past: readonly Report[], facts: FactsLike): { line: string; verb?: string; record?: TrackRecord } | null {
	const m = matches(report, Array.isArray(past) ? past : []);
	if (!m.length) return null;
	// Without a readable plans list for THIS report, a verb already pending or running cannot be ruled out: no suggestion.
	if (!Array.isArray(facts?.plans) || (facts.complete !== true && (!Array.isArray(facts.missing) || facts.missing.includes("plans")))) return null;
	const busy = new Set((Array.isArray(facts?.plans) ? facts.plans : []).filter((p) => p && UNDER_WAY.has(p.status)).map((p) => p.verb));
	const records: TrackRecord[] = [];
	for (const verb of NEXT_STEP_VERBS) {
		if (busy.has(verb)) continue;
		let ok = 0, of = 0;
		for (const p of m) {
			const f = factsOf(p.facts);
			if (!f || f.missing?.includes("plans")) continue;
			const runs = f.plans.filter((x) => x.verb === verb && RAN.has(x.status) && inSpan(f, x.at));
			if (!runs.length) continue;
			of++;
			if (runs.some((x) => x.status === "done" && ms(x.at) <= (p.closed as number))) ok++;
		}
		if (ok > 0) records.push({ verb, ok, of });
	}
	if (!records.length) return null;
	records.sort((a, b) => b.ok / b.of - a.ok / a.of || b.ok - a.ok || NEXT_STEP_VERBS.indexOf(a.verb) - NEXT_STEP_VERBS.indexOf(b.verb));
	const r = records[0];
	return { line: `Next step: ${VERB_WORDS[r.verb]} (${r.verb}) worked ${r.ok} of ${r.of} times on this pattern before.`, verb: r.verb, record: r };
}

// ------------------------------------------------------------------------------------------------ cause fact-check

/** Duty names (duties.ts DUTIES) that are rarely ordinary words: naming one anywhere in a line counts as naming the duty. */
export const DUTIES_DISTINCT = ["backups", "patching", "sandboxes", "guard", "autopilot", "hardware", "firmware", "inventory"];
/** Duty names that are also ordinary words: only "<name> duty" or "duty <name>" counts ("the storage array" does not). */
// "restores" (roadmap 2.7) is an ordinary verb too ("the autopilot restores ..."), so only "restores duty" names the duty.
export const DUTIES_ORDINARY = ["health", "storage", "logs", "self", "restores"];
/** The action sources of Facts.actions (each also a duty name). */
const ACTION_SOURCES: ReadonlySet<string> = new Set(["autopilot", "guard", "hardware"]);
export const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A whole-token match: the name not preceded or followed by a letter, digit, underscore or hyphen. */
export const token = (name: string) => new RegExp(`(?<![\\p{L}\\p{N}_-])${esc(name)}(?![\\p{L}\\p{N}_-])`, "iu");
const PLAN_ID_RE = /(?<![\p{L}\p{N}_-])p-[a-z0-9]{4,}(?![\p{L}\p{N}_-])/giu;
const TIME_RE = /(?<![\d:])(\d{1,2}):(\d{2})(?::\d{2})?(?!\d)/g;
/** A dropped line as kept in state: printable, at most CAUSE_LINE_MAX characters. */
const printable = (s: string) => s.slice(0, CAUSE_LINE_MAX * 2).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, CAUSE_LINE_MAX);

/**
 * The text checks every model-written line must pass, shared by checkCause and the digest's checkSummary: a fixed reason
 * (never the line's own text) or null. `max` is the longest accepted line.
 */
export function basicLineProblem(l: unknown, max: number): string | null {
	if (!str(l)) return "not text";
	if (!l.trim()) return "empty";
	if (l.length > max) return `too long (over ${max} characters)`;
	if (UNSHOWABLE.test(l)) return "holds a control or format character";
	if (!/\p{L}/u.test(l)) return "has no letters";
	return null;
}
/**
 * Matchers for the duties a line must NOT name: every duty not in `present` (lower-case duty names the facts vouch for).
 * Rarely-ordinary names match anywhere as a whole token; ordinary-word names (health, storage, logs, self) only as
 * "<name> duty" or "duty <name>". A line naming any of them (some matcher tests true) names a duty the facts lack.
 */
export function dutyMatchers(present: ReadonlySet<string>): RegExp[] {
	const distinct = DUTIES_DISTINCT.filter((d) => !present.has(d)).map(token);
	const ordinary = [...DUTIES_DISTINCT, ...DUTIES_ORDINARY].filter((d) => !present.has(d))
		.map((d) => new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${d}\\s+duty|duty[\\s:=]+${d})(?![\\p{L}\\p{N}_-])`, "iu"));
	return [...distinct, ...ordinary];
}

/**
 * Whether every HH:MM time a line names falls in the facts span widened by CAUSE_TIME_MARGIN_MS on both sides. Times are
 * UTC (the triage prompt shows the model "YYYY-MM-DD HH:MMZ"), with or without the Z; a span of a day or more admits
 * any time; a span that wraps over midnight is handled by minute of day. Returns a reason, or null when every time fits.
 */
function timeProblem(line: string, span: unknown): string | null {
	const found = [...line.matchAll(TIME_RE)];
	if (!found.length) return null;
	const from = ms(isObj(span) ? span.from : undefined), to = ms(isObj(span) ? span.to : undefined);
	for (const t of found) if (Number(t[1]) > 23 || Number(t[2]) > 59) return "named an impossible time";
	if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return "named a time with no span to check it against";
	const lo = Math.floor((from - CAUSE_TIME_MARGIN_MS) / MIN), hi = Math.floor((to + CAUSE_TIME_MARGIN_MS) / MIN);
	if (hi - lo >= DAY_MIN) return null;
	const dayStart = lo - (((lo % DAY_MIN) + DAY_MIN) % DAY_MIN);
	for (const t of found) {
		const c = dayStart + Number(t[1]) * 60 + Number(t[2]);
		if (!((c >= lo && c <= hi) || (c + DAY_MIN >= lo && c + DAY_MIN <= hi))) return "named a time outside this incident's span";
	}
	return null;
}

/**
 * Fact-check of the model's cause lines (ambition 2). Keeps at most CAUSE_LINES_MAX lines; drops, with a fixed reason
 * from code (never the line's own text), any line that is not text, is empty, longer than CAUSE_LINE_MAX, holds a control
 * or format character, has no letter, names a VM (from `vms`) outside the report's scope (a host report's scope is every
 * VM), a plan id (`p-…`) not in `facts.plans`, a duty with no item in the report, or an HH:MM time outside the span ±5 min.
 * Bounded: at most CAUSE_EXAMINE_MAX lines are examined (the rest counted in one entry), and each dropped line is stored
 * printable and cut. The wiring must never put a dropped line's text into a push or LOG line.
 * Limit: a VM name that is NOT in `vms` (an invented one) cannot be recognised as a VM and passes this check.
 */
export function checkCause(lines: readonly string[], report: Report, facts: FactsLike, vms: readonly string[]): { kept: string[]; dropped: { line: string; why: string }[] } {
	const kept: string[] = [], dropped: { line: string; why: string }[] = [];
	if (!Array.isArray(lines)) return { kept, dropped: [{ line: "", why: "the cause was not a list of lines" }] };
	const items = Array.isArray(report?.items) ? report.items : [];
	const inScope = new Set<string>();
	if (Array.isArray(report?.scope)) for (const s of report.scope) if (str(s)) inScope.add(s.toLowerCase());
	if (Array.isArray(report?.scope)) for (const i of items) if (i && str(i.scope)) inScope.add(i.scope.toLowerCase());
	const outside = (Array.isArray(vms) ? vms : []).filter((v) => str(v) && v.length > 0 && v.length <= 100 && (report?.scope === "host" ? false : !inScope.has(v.toLowerCase())))
		.slice(0, 1000).map(token);
	const planIds = new Set((Array.isArray(facts?.plans) ? facts.plans : []).filter((p) => p && str(p.id)).map((p) => p.id.toLowerCase()));
	const dutiesHere = new Set(items.filter((i) => i && str(i.duty)).map((i) => i.duty.toLowerCase()));
	// Ruling K: an action in the facts (source autopilot, guard or hardware) inside the span vouches for a line naming
	// that source, as an item of that duty does. Actions outside the span, or with another source, vouch for nothing.
	const sf = ms(facts?.span?.from), st = ms(facts?.span?.to);
	for (const a of Array.isArray(facts?.actions) ? facts.actions : []) {
		const t = ms(a?.at);
		if (a && ACTION_SOURCES.has(a.source) && Number.isFinite(t) && t >= sf && t <= st) dutiesHere.add(a.source);
	}
	const dutyRes = dutyMatchers(dutiesHere);

	const why = (l: unknown): string | null => {
		const basic = basicLineProblem(l, CAUSE_LINE_MAX);
		if (basic) return basic;
		if (!str(l)) return "not text"; // (narrowing only: basicLineProblem has refused non-text)
		if (outside.some((re) => re.test(l))) return "named a VM outside this incident";
		for (const p of l.matchAll(PLAN_ID_RE)) if (!planIds.has(p[0].toLowerCase())) return "named a plan id not among this incident's plans";
		if (dutyRes.some((re) => re.test(l))) return "named a duty with no alert in this incident";
		const t = timeProblem(l, facts?.span);
		if (t) return t;
		if (kept.length >= CAUSE_LINES_MAX) return `more than ${CAUSE_LINES_MAX} cause lines`;
		return null;
	};
	const n = Math.min(lines.length, CAUSE_EXAMINE_MAX);
	for (let k = 0; k < n; k++) {
		const l = lines[k] as unknown, w = why(l);
		if (w === null) kept.push(l as string);
		else dropped.push({ line: str(l) ? printable(l) : "", why: w });
	}
	if (lines.length > n) dropped.push({ line: "", why: `${lines.length - n} more lines not examined` });
	return { kept, dropped };
}

// ------------------------------------------------------------------------------------------------ spoken line

/** How the spoken line names each duty (fixed vocabulary; a duty not listed here is counted, never spoken). */
export const DUTY_WORDS: Record<string, string> = { health: "health", backups: "backups", storage: "storage", patching: "patching", sandboxes: "sandboxes",
	guard: "guard", autopilot: "autopilot", logs: "log sweep", hardware: "hardware", firmware: "firmware", inventory: "inventory", self: "self-check",
	restores: "restore proofs" };
const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** A small count in words ("no", "one" ... "ten"), else digits; exported for the digest's spoken line (same vocabulary). */
export const num = (n: number) => (n >= 0 && n < NUMBER_WORDS.length ? NUMBER_WORDS[n] : String(n));
/** The spoken line's word limit: fewer than this many words. */
export const SPOKEN_WORDS_MAX = 25;

/**
 * The spoken summary (ambition 5): one sentence of fewer than SPOKEN_WORDS_MAX words, built only from fixed words, duty
 * names, counts and the memory flags: never a VM name, item text, cause line or guest text. E.g. "Host incident closed
 * after 22 minutes: hardware, two guests down, seen before."
 */
export function spokenLine(report: Report, facts: FactsLike, memory: Memory): string {
	const kind = report?.kind === "serious" ? "Serious " : report?.kind === "maintenance" ? "Maintenance " : "";
	const where = report?.scope === "host" ? "host" : "VM";
	const head = `${kind}${where} incident`;
	const state = report?.status === "closed" && typeof report.closed === "number"
		? (() => { const n = Math.max(0, Math.round((report.closed - report.opened) / MIN)); return `closed after ${n} minute${n === 1 ? "" : "s"}`; })()
		: report?.status === "needs-you" ? "still open, needs you" : "still open";
	const seen: string[] = [];
	for (const i of Array.isArray(report?.items) ? report.items : []) if (i && str(i.duty) && !seen.includes(i.duty)) seen.push(i.duty);
	const named = seen.filter((d) => DUTY_WORDS[d]).map((d) => DUTY_WORDS[d]);
	const rest = seen.length - Math.min(named.length, 2);
	const duties = !seen.length ? "no alerts" : !named.length ? `${num(seen.length)} checks`
		: rest > 0 ? `${named.slice(0, 2).join(", ")} and ${num(rest)} more check${rest === 1 ? "" : "s"}` : named.join(" and ");
	// Guests down is said only when the facts are complete: incomplete facts (a source failed, Review Focus 3) never
	// become "no guests down".
	const known = facts?.complete === true && Array.isArray(facts.guestsDown);
	const gd = known ? facts.guestsDown.filter((g) => g && typeof g.minutes === "number" && g.minutes > 0).length : 0;
	const guests = !known ? "guest state unknown" : gd === 1 ? "one guest down" : `${num(gd)} guests down`;
	const mem = memory?.knownPattern ? "known pattern" : (memory?.seen ?? 0) === 1 ? "seen before" : (memory?.seen ?? 0) > 1 ? `seen ${num(memory.seen)} times before` : "";
	const parts = [duties, guests, ...(mem ? [mem] : [])];
	let line = `${head} ${state}: ${parts.join(", ")}.`;
	// Structurally under the limit (at most 21 words); the guard keeps it so if the vocabulary ever grows.
	if (line.split(/\s+/).length >= SPOKEN_WORDS_MAX) line = `${head} ${state}: ${guests}.`;
	return line.charAt(0).toUpperCase() + line.slice(1);
}

// ------------------------------------------------------------------------------------------------ memory citations (roadmap 3.3)

/** What a report keeps of its triage answer's memory citations after the code check (roadmap 3.3, Task 5, ambition 2): the
 *  citations that passed (ids and the two fixed words), and the check's counts: removed (with fixed reasons, never the
 *  answer's text), the ids the context gave but the answer did not cite, and whether the memory could be read at all. */
export type MemoryCitationInsight = {
	memoryCited: { id: string; how: "matches" | "contradicts" }[];
	memoryCheck: { removed: number; reasons: string[]; uncited: string[]; checked: boolean };
	/** the passed contradictions with triage's reason (for the contradiction drafts only; never stored on the report) */
	contradictions: { entry: MemoryEntryView; reason: string }[];
};

/**
 * Roadmap 3.3, ambition 2: check a report's triage citations (memory-view.ts citations over the cleaned answer) against the
 * current memory (null = it could not be read: every citation removed as unverifiable) and the report's own alerts
 * (memory-insight.ts checkCitationList). Pure; reports-wire.ts reads the memory and stores the result on the report.
 */
export function memoryCitationInsight(cited: readonly Citation[], report: Report, current: readonly MemoryEntryView[] | null): MemoryCitationInsight {
	const alerts = reportAlerts(report);
	const chk = checkCitationList(cited, current ? contextIdsFor(current, alerts) : [], current, alerts);
	return {
		memoryCited: citationsOf(chk.keptCitations),
		memoryCheck: { removed: chk.removed.length, reasons: [...new Set(chk.removed.map((x) => x.why))].slice(0, 5), uncited: chk.uncited, checked: current !== null },
		contradictions: chk.keptCitations.filter((c) => c.how === "contradicts").flatMap((c) => {
			const entry = current?.find((e) => e.id === c.id);
			return entry ? [{ entry, reason: c.reason ?? "" }] : [];
		}),
	};
}
