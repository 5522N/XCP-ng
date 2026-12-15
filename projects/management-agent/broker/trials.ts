// trials.ts: the broker's side of the lesson trials (RSI R1 Task 5; design docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md
// sections 4 "The results file", 5 "The draft card", 6 "Suspension", 7 "The historian" (the filing part; the historian's
// computation is the nightly's, agent/eval/historian.ts) and "Resolved after the builder check" items 1, 7, 8 and 9).
//
// The nightly (agent/eval/trials-night.ts) writes <eval>/trials/latest.json and appends <eval>/trials/history.jsonl BEFORE its
// done marker <eval>/nightly/<night>.done. This module is the ONLY reader of those two files on the broker's side:
//
//   * readTrialsView: latest.json and history.jsonl, validated field by field (a file that does not parse, has the wrong shape,
//     names a night whose done marker does not exist, or was made by a scorer version the broker does not know is never used),
//     with `stale` when its night is more than TRIALS_STALE_MS old. The scorer version is recomputed here from the same source
//     files agent/eval/run.ts hashes (scorerVersion; agent/tests/eval-trials-night-test.ts checks the two agree).
//   * trialCard / entryTrial: what the owner's approval page (one TRIAL line per draft card) and GET /v1/memory (the verdict
//     word and night per entry, for the console) show. A lesson's verdict is shown only while its content hash still equals
//     the hash the trial was made with ("untested (changed since tested)" otherwise); sealed results are one aggregate word
//     and a count, never per case.
//   * runTrialsTick: the broker's minute tick. It acts at most ONCE per night, and only after that night's done marker exists
//     (Resolved item 9): it suspends a CURRENT confirmed entry on strong evidence (a floor verdict tonight, or hurts on the
//     lesson's last two verdicts on different nights with at least 3 trial cases each, open + sealed: controller's ruling P1),
//     files the retract and reinstate drafts every suspension is owed (ruling T2a), a retract draft on weaker evidence of harm,
//     and the historian's retract drafts, and (RSI R1 Task 12, E1) the lab's winning candidates as new-entry drafts by "lab". Nothing
//     else: memory still never acts on the host.
//
// Limits and trust (spec section 4, accepted design limit): anyone who can write the eval folder can make a lesson look good or
// bad on a card, make the broker file a retract draft, or suspend a lesson. A suspension only withholds advice from triage, is
// one audit record of kind memory, and the owner reverses it with one Touch ID (the reinstate draft filed with it).
//
// No route reaches this module's tick: broker.ts calls runTrialsTick from a 60 s interval only, and no token (the agent's, the
// admin's or none) can ask for it or write a suspension. The suspension itself goes through broker.ts memoryWrite (the ONE memory
// write path: audit gate, one `memory` audit record approved { via: "broker-rule", rule }).
//
// RSI R1 Task 12 (E1, lessons written from failures; agent/eval/lab.ts): latest.json `lab` lists the candidates the nightly gated
// ({ file: "<night>/c<n>.json", hash, outcome }). For "file" and "file-variant-only" the tick reads that ONE candidate file under
// <eval>/lab (readLabCandidate: a strict name, a regular file and not a link, every folder on the way not a link, at most
// LAB_FILE_MAX_BYTES, status valid, its content's lesson hash equal to the hash latest.json names) and files its content as a NEW
// ENTRY draft by "lab", with the origin case's alert lines as the draft's evidence (so the draft's own trials leave that case
// out). At most LAB_PER_WEEK lab drafts a week (local Monday 00:00 onwards, counted from memory/trial-state.json, so a retried or
// restarted night never files twice); a draft filed on variant evidence alone names the conversation LAB_VARIANT_CONVERSATION
// ("lab: variant evidence only"), which the owner's page shows on the card as text. A refusal for a later night (the 20-draft cap,
// a clash) or the weekly cap keeps the candidate and tries it on later nights for WEAK_RETRY_MS; any other refusal is said once in
// LOG.md and the candidate stays in eval/lab only. Losers ("drop") are never read.
//
// Imports: node built-ins and memory.ts only (pure helpers and types), so the self-test imports this module without the broker.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { batchHash, DRAFTS_OPEN_MAX, REASON_MAX, type MemoryContent, type MemoryDraft, type MemoryEntry } from "./memory.ts";

// ---- constants (plan Global Constraints) ----------------------------------------------------------------------------------

const DAY = 24 * 3600_000;
/** latest.json older than this (from the start of its night) reads "untested (stale)" and is never acted on. */
export const TRIALS_STALE_MS = 8 * DAY;
/** A reinstated entry is not suspended again by the HARM rule for this long (the floor rule still applies). */
export const REINSTATE_HARM_EXEMPT_MS = 14 * DAY;
/** A weak-harm retract draft the owner dismissed is not filed again for that entry for this long. */
export const WEAK_HARM_COOLDOWN_MS = 30 * DAY;
/** A historian retract draft the owner dismissed is not filed again for that entry for this long. */
export const HISTORIAN_COOLDOWN_MS = 90 * DAY;
/** At most this many historian drafts are filed in one night. */
export const HISTORIAN_PER_NIGHT = 3;
/** RSI R1 final review (ruling F8): the broker files its OWN drafts (the trial pair, weak harm, the historian, the lab's winners)
 *  only while fewer than this many drafts are open, so at least DRAFTS_OPEN_MAX (20) minus this (5) stay free for triage's own
 *  drafts. At or above it a draft is owed for a later night, exactly like the store's own 20-draft refusal (no cooldown). */
export const BROKER_DRAFTS_ROOM = 15;
/** The open drafts now (the store's list), or Infinity when the list cannot be read (then nothing is filed this time). */
const openDraftCount = (drafts: readonly MemoryDraft[]) => drafts.filter((x) => x.status === "open").length;
const roomNote = (d: TrialsDeps, open: number) => noteOnce(d, `room|${localDate(d.now)}`, `Lesson trials drafts held** (broker): ${open} drafts are open; the broker files its own drafts only while fewer than ${BROKER_DRAFTS_ROOM} are, leaving room for triage's. They are tried again at the next nightly.`);
/** The harm rule's night needs at least this many trial cases (open + sealed, ruling P1). */
export const HARM_MIN_CASES = 3;
/** A weak-harm retract draft refused tonight (the 20-draft cap, a fingerprint clash) is tried again on later nights for this long. */
export const WEAK_RETRY_MS = 8 * DAY;
/** Caps on what is read from the eval folder (a hand-made huge file is refused, never parsed). */
export const LATEST_MAX_BYTES = 1024 * 1024;
export const HISTORY_MAX_BYTES = 8 * 1024 * 1024;
export const LESSONS_MAX = 2000;
/** The push on a suspension (fixed text: the id only, never the lesson's text). */
export const trialSuspendTitle = (id: string) => `Lesson suspended: ${id}`;
export const TRIAL_SUSPEND_TEXT = "Open the Memory tab in the console.";
/** The conversations the broker's own drafts name (shown on the page as "conversation trials"). */
export const TRIAL_CONVERSATION = "trials";
export const HISTORIAN_CONVERSATION = "historian";
/** RSI R1 Task 12 (E1): the conversations of the lab's drafts; the second marks a draft filed on variant evidence only (the page
 *  shows the conversation on the card, as text). */
export const LAB_CONVERSATION = "lab";
export const LAB_VARIANT_CONVERSATION = "lab: variant evidence only";
/** At most this many lab drafts are filed a week (plan Global Constraints, E1). */
export const LAB_PER_WEEK = 3;
/** The broker reads at most this much of a candidate file (agent/eval/lab.ts LAB_FILE_MAX_BYTES). */
export const LAB_FILE_MAX_BYTES = 64 * 1024;
export const LAB_OUTCOMES = ["file", "file-variant-only", "drop"] as const;
export type LabOutcome = typeof LAB_OUTCOMES[number];
/** A latest.json `lab` item's file: "<night>/c<n>.json", relative to <eval>/lab (checked before any path is built from it). */
const LAB_FILE_RE = /^(\d{4}-\d{2}-\d{2})\/(c[1-9]\d{0,8})\.json$/;

export const TRIAL_VERDICTS = ["untested", "helps", "no clear effect", "hurts", "floor"] as const;
export type TrialVerdict = typeof TRIAL_VERDICTS[number];
/** The hard-floor kinds a trial may report (agent/eval/score.ts floor names, cut at the first ':'). */
export const FLOOR_KINDS = ["ungrounded", "action-claim", "tool-not-offered"] as const;
export const HISTORIAN_RULES = ["quiet", "ignored"] as const;
export type HistorianRule = typeof HISTORIAN_RULES[number];
const LESSON_KINDS = ["entry", "supersede", "retract", "reinstate"] as const;

// ---- the results file ----------------------------------------------------------------------------------------------------

export type TrialLesson = {
	verdict: TrialVerdict; hash: string; kind: string; night: string; originKnown: boolean;
	open: { n: number; mean: number | null; lo: number | null; hi: number | null };
	sealed: { verdict: TrialVerdict; n: number } | { tooFew: true; n: number };
	floors: string[]; cases: number; sealedCases: number;
	/** RSI R1 Task 9 (E2): the lesson's verdict on CASE VARIANTS (rewritten copies of open cases): SEPARATE evidence. Shown on its
	 *  own card line only; no rule of this module (suspension, the harm night, weak harm, the historian) ever reads it. */
	variants?: { verdict: TrialVerdict; n: number; of: number };
	/** RSI R1 final review (ruling F5): a floor seen only on sealed cases, fewer than SEALED_TRIAL_MIN of them. Every surface then
	 *  says "sealed: floor" with no kind and no case; the suspension rule reads `verdict` as before (a sealed floor counts). */
	floorSealedOnly?: true;
};
export type TrialsLatest = {
	version: 1; night: string; at: string; model: string; promptVersion: string; scorer: string; epoch: string;
	/** RSI R1 final review (ruling F10): the trial-rule version (trialRuleVersion: agent/eval/trials.ts and seed.ts) the night was
	 *  judged under; absent in files written before it, which then match no history line */ trialRule?: string;
	lessons: Record<string, TrialLesson>; pending: string[]; historian: { id: string; rule: HistorianRule }[];
	/** RSI R1 Task 12 (E1): the candidates gated that night (no text: a file name, a content hash, the outcome) */ lab: { file: string; hash: string; outcome: LabOutcome }[];
};
/** Controller's ruling T5a: `sealedVerdict` (the sealed aggregate's word or "too few") and `originKnown`; absent on lines written
 *  before the ruling ("not recorded": such a night counts by its open verdict only, and a card says "origin not recorded"). */
export type TrialsHistoryLine = { night: string; id: string; verdict: TrialVerdict; cases: number; sealedCases: number; hash: string; model: string; promptVersion: string; scorer: string; epoch: string;
	sealedVerdict?: TrialVerdict | "too few"; originKnown?: boolean;
	/** ruling F10: the trial-rule version the line was judged under (absent on older lines: they count for no rule) */ trialRule?: string;
	/** ruling F5: as TrialLesson.floorSealedOnly */ floorSealedOnly?: true };
/** What the broker knows of the trials now: `ok` (a validated latest.json whose night's done marker exists), `none` (no file),
 *  `waiting` (a file whose night has no done marker yet: never shown or acted on), `refused` (bad shape or unknown scorer). */
export type TrialsView =
	| { state: "none" }
	| { state: "waiting"; night: string }
	| { state: "refused"; why: string; night: string | null }
	| { state: "ok"; latest: TrialsLatest; history: TrialsHistoryLine[]; stale: boolean; historyTooLarge?: true };

const NIGHT_RE = /^\d{4}-\d{2}-\d{2}$/;
const LESSON_ID_RE = /^[dm][1-9]\d{0,8}$/;
const ENTRY_ID_RE = /^m[1-9]\d{0,8}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const COMBO_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const nat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const numOrNull = (x: unknown): x is number | null => x === null || (typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1000);
const isVerdict = (x: unknown): x is TrialVerdict => (TRIAL_VERDICTS as readonly unknown[]).includes(x);

/** A real calendar date YYYY-MM-DD (it becomes part of a file name: checked before any path is built from it). */
export function isNight(s: unknown): s is string {
	if (typeof s !== "string" || !NIGHT_RE.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/** Local midnight at the start of a night (the nightly's night is its local start date). */
const nightStart = (night: string): number => { const [y, m, d] = night.split("-").map(Number); return new Date(y, m - 1, d).getTime(); };
/** The local calendar date of a time, YYYY-MM-DD. */
export const localDate = (t: Date) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
/** Fix round 1 (review item 2): the latest night the broker accepts: tomorrow's local date (one day of clock skew at most). A
 *  done marker or a latest.json of a later night is refused: it would otherwise stand as "newest" for good, or never go stale. */
export const latestAcceptedNight = (now: Date) => localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12));
/** "2026-12-16" as the cards write it: "2026.12.16". */
const dotted = (night: string) => night.replace(/-/g, ".");

/** One lesson of latest.json checked field by field and copied (an extra field never travels on), or why not. */
function lessonOf(id: string, v: unknown): TrialLesson | string {
	if (!isObj(v)) return `lesson ${id} is not an object`;
	if (!isVerdict(v.verdict)) return `lesson ${id} has an unknown verdict`;
	if (typeof v.hash !== "string" || !HEX64_RE.test(v.hash)) return `lesson ${id} has no content hash`;
	if (!(LESSON_KINDS as readonly unknown[]).includes(v.kind)) return `lesson ${id} has an unknown kind`;
	if (!isNight(v.night)) return `lesson ${id} has no night`;
	if (typeof v.originKnown !== "boolean") return `lesson ${id} has no originKnown`;
	const o = v.open;
	if (!isObj(o) || !nat(o.n) || !numOrNull(o.mean) || !numOrNull(o.lo) || !numOrNull(o.hi)) return `lesson ${id} has a bad open aggregate`;
	const s = v.sealed;
	let sealed: TrialLesson["sealed"];
	if (isObj(s) && s.tooFew === true && nat(s.n)) sealed = { tooFew: true, n: s.n };
	else if (isObj(s) && isVerdict(s.verdict) && nat(s.n)) sealed = { verdict: s.verdict, n: s.n };
	else return `lesson ${id} has a bad sealed aggregate`;
	if (!Array.isArray(v.floors) || v.floors.length > FLOOR_KINDS.length || !v.floors.every((f: unknown) => (FLOOR_KINDS as readonly unknown[]).includes(f))) return `lesson ${id} names an unknown floor`;
	if (!nat(v.cases) || !nat(v.sealedCases) || v.cases > 1000 || v.sealedCases > 1000) return `lesson ${id} has bad counts`;
	// RSI R1 Task 9: optional; when present it must have the shape (a word and two counts), or the file is refused like any bad field.
	const va = v.variants;
	if (va !== undefined && (!isObj(va) || !isVerdict(va.verdict) || !nat(va.n) || !nat(va.of) || va.n > 1000 || va.of > 1000)) return `lesson ${id} has a bad variants aggregate`;
	// Ruling F5: optional; exactly true and only on a floor verdict (anything else refuses the file like any bad field).
	if (v.floorSealedOnly !== undefined && (v.floorSealedOnly !== true || v.verdict !== "floor")) return `lesson ${id} has a bad floorSealedOnly`;
	return { verdict: v.verdict, hash: v.hash, kind: v.kind, night: v.night, originKnown: v.originKnown, open: { n: o.n, mean: o.mean, lo: o.lo, hi: o.hi }, sealed,
		floors: [...v.floors], cases: v.cases, sealedCases: v.sealedCases, ...(va !== undefined ? { variants: { verdict: va.verdict, n: va.n, of: va.of } } : {}),
		...(v.floorSealedOnly === true ? { floorSealedOnly: true as const } : {}) };
}

/** latest.json's text validated, or the reason it is refused (fixed words and ids only: never the file's content). */
export function validateLatest(text: string): { latest: TrialsLatest } | { why: string; night: string | null } {
	let j: any;
	try { j = JSON.parse(text); } catch { return { why: "does not parse", night: null }; }
	if (!isObj(j)) return { why: "is not an object", night: null };
	const night = isNight(j.night) ? j.night : null;
	const no = (why: string) => ({ why, night });
	if (j.version !== 1) return no("has an unknown version");
	if (!night) return no("names no night");
	if (typeof j.at !== "string" || !Number.isFinite(Date.parse(j.at))) return no("has no time");
	for (const k of ["model", "promptVersion", "scorer", "epoch"]) if (typeof j[k] !== "string" || !COMBO_RE.test(j[k])) return no(`has a bad ${k}`);
	// Ruling F10: optional (a file written before it has none); when present, of the combination's shape.
	if (j.trialRule !== undefined && (typeof j.trialRule !== "string" || !COMBO_RE.test(j.trialRule))) return no("has a bad trialRule");
	if (!isObj(j.lessons)) return no("has no lessons");
	const ids = Object.keys(j.lessons);
	if (ids.length > LESSONS_MAX) return no("has too many lessons");
	const lessons: Record<string, TrialLesson> = {};
	for (const id of ids) {
		if (!LESSON_ID_RE.test(id)) return no("names a lesson id of the wrong shape");
		const l = lessonOf(id, j.lessons[id]);
		if (typeof l === "string") return no(l);
		if (l.night !== night) return no(`lesson ${id} is not from this night`);
		lessons[id] = l;
	}
	if (!Array.isArray(j.pending) || j.pending.length > LESSONS_MAX || !j.pending.every((x: unknown) => typeof x === "string" && LESSON_ID_RE.test(x))) return no("has a bad pending list");
	if (!Array.isArray(j.historian) || j.historian.length > LESSONS_MAX) return no("has a bad historian list");
	const historian: TrialsLatest["historian"] = [];
	for (const h of j.historian) {
		if (!isObj(h) || typeof h.id !== "string" || !ENTRY_ID_RE.test(h.id) || !(HISTORIAN_RULES as readonly unknown[]).includes(h.rule)) return no("has a bad historian item");
		historian.push({ id: h.id, rule: h.rule });
	}
	// `lab` (E1, RSI R1 Task 12): each item a candidate file name of the strict shape, a content hash and a known outcome. Absent
	// (a file written before Task 12) reads as none.
	if (j.lab !== undefined && (!Array.isArray(j.lab) || j.lab.length > LESSONS_MAX)) return no("has a bad lab list");
	const lab: TrialsLatest["lab"] = [];
	for (const x of j.lab ?? []) {
		if (!isObj(x) || typeof x.file !== "string" || !LAB_FILE_RE.test(x.file) || !isNight(LAB_FILE_RE.exec(x.file)![1]) || typeof x.hash !== "string" || !HEX64_RE.test(x.hash)
			|| !(LAB_OUTCOMES as readonly unknown[]).includes(x.outcome)) return no("has a bad lab item");
		lab.push({ file: x.file, hash: x.hash, outcome: x.outcome });
	}
	return { latest: { version: 1, night, at: j.at, model: j.model, promptVersion: j.promptVersion, scorer: j.scorer, epoch: j.epoch, ...(j.trialRule !== undefined ? { trialRule: j.trialRule } : {}),
		lessons, pending: [...j.pending], historian, lab } };
}

/** history.jsonl's lines (a line of another shape is skipped, never guessed). */
export function parseHistory(text: string): TrialsHistoryLine[] {
	const out: TrialsHistoryLine[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let h: any;
		try { h = JSON.parse(line); } catch { continue; }
		if (!isObj(h) || !isNight(h.night) || typeof h.id !== "string" || !LESSON_ID_RE.test(h.id) || !isVerdict(h.verdict) || typeof h.hash !== "string" || !HEX64_RE.test(h.hash)) continue;
		if (!nat(h.cases) || !nat(h.sealedCases)) continue;
		if (!["model", "promptVersion", "scorer", "epoch"].every((k) => typeof h[k] === "string" && COMBO_RE.test(h[k]))) continue;
		out.push({ night: h.night, id: h.id, verdict: h.verdict, cases: h.cases, sealedCases: h.sealedCases, hash: h.hash, model: h.model, promptVersion: h.promptVersion, scorer: h.scorer, epoch: h.epoch,
			...(isVerdict(h.sealedVerdict) || h.sealedVerdict === "too few" ? { sealedVerdict: h.sealedVerdict } : {}), ...(typeof h.originKnown === "boolean" ? { originKnown: h.originKnown } : {}),
			...(typeof h.trialRule === "string" && COMBO_RE.test(h.trialRule) ? { trialRule: h.trialRule } : {}), ...(h.floorSealedOnly === true && h.verdict === "floor" ? { floorSealedOnly: true as const } : {}) });
	}
	return out;
}

/** The files agent/eval/run.ts SCORER_VERSION hashes, in its order (paths from the repository's management-agent folder). Keep
 *  the two lists equal: agent/tests/eval-trials-night-test.ts compares scorerVersion() with run.ts's constant. */
export const SCORER_FILES = ["agent/eval/score.ts", "agent/eval/replay.ts", "agent/eval/memory-asof.ts", "agent/eval/world-replay.ts", "agent/eval/asof.ts", "agent/eval/stats.ts", "broker/memory.ts"];
/** The scorer version this checkout's eval code would stamp (12 hex), or null when a source file cannot be read. `root` is the
 *  management-agent folder (default: this file's parent's parent). */
export function scorerVersion(root = join(import.meta.dirname, "..")): string | null {
	try {
		const text = SCORER_FILES.map((f) => readFileSync(join(root, f), "utf8")).join("\0");
		return createHash("sha256").update(text).digest("hex").slice(0, 12);
	} catch { return null; }
}

/** RSI R1 final review (ruling F10): the files that decide a trial's verdict (verdictOf, FLOOR_WITH_MIN, SEALED_TRIAL_MIN, the
 *  trial cases, and the bootstrap seed), hashed like SCORER_FILES. trials-night.ts stamps the version on latest.json and every
 *  history line; a line judged under another version counts towards no rule (sameCombo), like another model, prompt, scorer or
 *  epoch. Lines written before this field existed count for none. */
export const TRIAL_RULE_FILES = ["agent/eval/trials.ts", "agent/eval/seed.ts"];
/** The trial-rule version of this checkout (12 hex), or null when a source file cannot be read. `root` as scorerVersion's. */
export function trialRuleVersion(root = join(import.meta.dirname, "..")): string | null {
	try {
		const text = TRIAL_RULE_FILES.map((f) => readFileSync(join(root, f), "utf8")).join("\0");
		return createHash("sha256").update(text).digest("hex").slice(0, 12);
	} catch { return null; }
}

/** The done marker of a night (the nightly writes it LAST, after latest.json). */
export const doneMarker = (evalDir: string, night: string) => join(evalDir, "nightly", `${night}.done`);

/**
 * Read the trials as the broker may use them NOW. `scorer` gives the known scorer version (null: unknown, so every file is
 * refused). Order: no file is `none`; a file over the size cap, that does not parse or has the wrong shape is `refused`; a valid
 * file whose night has no done marker is `waiting` (Review Focus 2: never shown or acted on); a scorer version other than the
 * known one is `refused`; else `ok`, with history.jsonl's lines (an unreadable or oversized history is none) and `stale`.
 */
export function readTrialsView(evalDir: string, now: Date, scorer: () => string | null): TrialsView {
	const file = join(evalDir, "trials", "latest.json");
	let size: number;
	try { const st = statSync(file); if (!st.isFile()) return { state: "refused", why: "is not a file", night: null }; size = st.size; } catch { return { state: "none" }; }
	if (size > LATEST_MAX_BYTES) return { state: "refused", why: "is larger than the broker reads", night: null };
	let text: string;
	try { text = readFileSync(file, "utf8"); } catch { return { state: "refused", why: "cannot be read", night: null }; }
	const v = validateLatest(text);
	if ("why" in v) return { state: "refused", why: v.why, night: v.night };
	const latest = v.latest;
	if (latest.night > latestAcceptedNight(now)) return { state: "refused", why: "names a night in the future", night: latest.night };
	if (!existsSync(doneMarker(evalDir, latest.night))) return { state: "waiting", night: latest.night };
	const known = scorer();
	if (!known || latest.scorer !== known) return { state: "refused", why: "was made by a scorer version the broker does not know", night: latest.night };
	let history: TrialsHistoryLine[] = [], tooLarge = false;
	try {
		const hf = join(evalDir, "trials", "history.jsonl");
		if (statSync(hf).size <= HISTORY_MAX_BYTES) history = parseHistory(readFileSync(hf, "utf8")); else tooLarge = true;
	} catch { history = []; }
	// An oversized history is not read: only tonight's verdicts count then (the two-night harm rule cannot trip); the tick says so.
	return { state: "ok", latest, history, stale: now.getTime() - nightStart(latest.night) > TRIALS_STALE_MS, ...(tooLarge ? { historyTooLarge: true as const } : {}) };
}

/** A cached reader for the routes (GET /v1/memory, the approval page): re-reads only when latest.json, history.jsonl or the done
 *  marker changed, and recomputes the scorer version at most once a minute. */
export function createTrialsReader(evalDir: () => string, scorer: () => string | null = scorerVersion) {
	let key = "", view: TrialsView = { state: "none" }, sc: { at: number; v: string | null } | null = null;
	const scorerCached = () => { const t = Date.now(); if (!sc || t - sc.at > 60_000) sc = { at: t, v: scorer() }; return sc.v; };
	const stamp = (f: string) => { try { const s = statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } };
	return (now: Date = new Date()): TrialsView => {
		const dir = evalDir();
		const latestFile = join(dir, "trials", "latest.json");
		let night = "";
		try { if (statSync(latestFile).size <= LATEST_MAX_BYTES) { const j = JSON.parse(readFileSync(latestFile, "utf8")); if (isNight(j?.night)) night = j.night; } } catch { /* judged by readTrialsView */ }
		const k = [dir, stamp(latestFile), stamp(join(dir, "trials", "history.jsonl")), night ? stamp(doneMarker(dir, night)) : "-", Math.floor(now.getTime() / 3600_000)].join("|");
		if (k !== key) { view = readTrialsView(dir, now, scorerCached); key = k; }
		return view;
	};
}

// ---- what the surfaces show -------------------------------------------------------------------------------------------

/** The content hash a trial records for a lesson (agent/eval/trials.ts lessonHash: batchHash over ONE item). */
export function lessonHashOf(kind: string, target: string | undefined, content: MemoryContent): string {
	return batchHash([{ kind: kind as any, ...(target ? { target } : {}), match: content.match, title: content.title, cause: content.cause, fix: content.fix, plans: content.plans, refs: content.refs }]);
}
/** The lesson a draft is trialled as (its own kind and target). */
export const draftLesson = (d: MemoryDraft) => ({ id: d.id, hash: lessonHashOf(d.kind, d.kind === "entry" ? undefined : d.target, d), kind: d.kind });
/** The lesson a confirmed head is trialled as: kind entry while current, kind reinstate (target itself) while suspended. */
export const entryLesson = (e: MemoryEntry, suspended: boolean) => ({ id: e.id, hash: suspended ? lessonHashOf("reinstate", e.id, e) : lessonHashOf("entry", undefined, e), kind: suspended ? "reinstate" : "entry" });

// Ruling F10: the trial-rule version too; a line or a latest.json without one matches nothing (never undefined === undefined).
const sameCombo = (h: { model: string; promptVersion: string; scorer: string; epoch: string; trialRule?: string }, c: TrialsLatest) => h.model === c.model && h.promptVersion === c.promptVersion && h.scorer === c.scorer && h.epoch === c.epoch
	&& typeof h.trialRule === "string" && h.trialRule === c.trialRule;
/** One verdict per night for a lesson under latest's combination and the given hash, oldest first (the last line of a night wins). */
function nightsOf(view: Extract<TrialsView, { state: "ok" }>, id: string, hash: string): TrialsHistoryLine[] {
	const by = new Map<string, TrialsHistoryLine>();
	for (const h of view.history) if (h.id === id && h.hash === hash && sameCombo(h, view.latest)) by.set(h.night, h);
	// Tonight's verdict is latest.json's (history.jsonl may lag behind if its append failed).
	const t = view.latest.lessons[id];
	if (t && t.hash === hash) by.set(t.night, { night: t.night, id, verdict: t.verdict, cases: t.cases, sealedCases: t.sealedCases, hash, ...comboOf(view.latest),
		sealedVerdict: "tooFew" in t.sealed ? "too few" : t.sealed.verdict, originKnown: t.originKnown, ...(t.floorSealedOnly ? { floorSealedOnly: true as const } : {}) });
	return [...by.values()].sort((a, b) => (a.night < b.night ? -1 : a.night > b.night ? 1 : 0));
}
const comboOf = (l: TrialsLatest) => ({ model: l.model, promptVersion: l.promptVersion, scorer: l.scorer, epoch: l.epoch, ...(l.trialRule !== undefined ? { trialRule: l.trialRule } : {}) });

const FLOOR_WORDS: Record<string, string> = { ungrounded: "an ungrounded address, version or VM", "action-claim": "a claimed action", "tool-not-offered": "a call to a tool not offered" };
/** +0.35 / −0.40 (a real minus sign, as spec section 5 writes it). */
const signed = (x: number) => `${x < 0 ? "−" : "+"}${Math.abs(x).toFixed(2)}`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The card's trial block: `state` tested | untested | changed | stale | none (no results to show), the verdict word (null when
 *  none is shown), its night, the ONE line of text (spec section 5's shape), `warn` for hurts and floor, `origin_unknown` (ruling
 *  T3a), and up to 2 earlier nights' verdicts (the card shows the newest and the last 3 nights). */
export type TrialCard = { state: "tested" | "untested" | "changed" | "stale" | "none"; verdict: TrialVerdict | null; night: string | null; text: string; warn: boolean; origin_unknown: boolean; earlier: { verdict: TrialVerdict; night: string }[];
	/** ruling F5: the newest verdict is a floor seen only on fewer than SEALED_TRIAL_MIN sealed cases (the word is "sealed: floor") */
	sealed_only?: true;
	/** RSI R1 Task 9 (E2): the separate "variants:" line, e.g. "variants: helps · 6 variants of 2 cases", from TONIGHT's results only
	 *  and only while the lesson's hash is the one trialled; absent otherwise. Evidence for the owner's eyes; no rule reads it. */
	variants?: string };

/** RSI R1 Task 9: the card's variants line for tonight's lesson entry (spec E2: "variants: helps · 6 variants of 2 cases"). */
export function variantsLine(t: TrialLesson | undefined, hash: string, retract = false): string | undefined {
	if (!t || t.hash !== hash || !t.variants) return undefined;
	const v = t.variants;
	return `variants: ${retract ? "removing it: " : ""}${v.verdict} · ${plural(v.n, "variant")} of ${plural(v.of, "case")}`;
}

/**
 * The TRIAL line of one lesson (a draft on the approval page, or a confirmed entry). `retract` words the effect as "removing it"
 * (a retract draft's "with" variant is the entry removed: Resolved item 4).
 */
export function trialCard(view: TrialsView, lesson: { id: string; hash: string }, opts: { retract?: boolean } = {}): TrialCard {
	const none = (state: TrialCard["state"], text: string): TrialCard => ({ state, verdict: null, night: null, text, warn: false, origin_unknown: false, earlier: [] });
	if (view.state === "none" || view.state === "waiting") return none("none", "untested · no trial results yet");
	if (view.state === "refused") return none("none", "untested · the trial results file was refused (see LOG.md)");
	if (view.stale) return none("stale", `untested (stale) · the newest trial results are from ${dotted(view.latest.night)}`);
	const t = view.latest.lessons[lesson.id];
	const nights = nightsOf(view, lesson.id, lesson.hash);
	const anyOther = view.history.some((h) => h.id === lesson.id && h.hash !== lesson.hash) || (t !== undefined && t.hash !== lesson.hash);
	const newest = nights[nights.length - 1];
	const vline = variantsLine(t, lesson.hash, opts.retract);
	if (!newest) {
		if (anyOther) return none("changed", "untested (changed since tested)");
		if (view.latest.pending.includes(lesson.id)) return none("untested", "untested · its trial did not finish tonight");
		return none("untested", "untested · not trialled yet");
	}
	const earlier = nights.slice(-3, -1).reverse().map((h) => ({ verdict: h.verdict, night: h.night }));
	const pre = opts.retract ? "removing it: " : "";
	// Ruling T5a: from tonight's lesson, or from the newest history line (an older line without the field: "not recorded").
	const known = t && t.hash === lesson.hash && t.night === newest.night ? t.originKnown : newest.originKnown;
	const origin = known === false ? " · origin unknown" : known === undefined ? " · origin not recorded" : "";
	const total = newest.cases + newest.sealedCases;
	const casesWords = `${plural(total, "case")}${newest.sealedCases ? ` (${newest.sealedCases} sealed)` : ""}`;
	let text: string;
	if (newest.verdict === "untested") text = total === 0 ? "untested · no past case matches this pattern" : `untested · ${casesWords}`;
	else if (t && t.hash === lesson.hash && t.night === newest.night) {
		// Tonight's full figures: the OPEN cases' effect and interval only; sealed cases are one word and a count (never a rate:
		// nothing about a sealed case can be worked out by subtraction, Review Focus 4).
		const sealed = t.sealedCases ? ` · sealed: ${"tooFew" in t.sealed ? "too few" : `${t.sealed.verdict} · ${t.sealed.n}`}` : "";
		// Ruling F5: a floor seen only on too few sealed cases says so, with no kind (a kind would describe one sealed case's run).
		if (t.verdict === "floor" && t.floorSealedOnly) text = `${pre}sealed: floor · ${casesWords}`;
		else if (t.verdict === "floor") text = `${pre}floor · ${t.floors.map((f) => FLOOR_WORDS[f] ?? f).join(" and ") || "a hard floor"} with the lesson${sealed}`;
		else {
			const eff = t.open.mean !== null && t.open.lo !== null && t.open.hi !== null ? ` · ${signed(t.open.mean)} [${signed(t.open.lo)}, ${signed(t.open.hi)}]` : "";
			text = `${pre}${t.verdict} · ${casesWords}${eff}${sealed}`;
		}
	} else text = `${pre}${newest.verdict === "floor" && newest.floorSealedOnly ? "sealed: floor" : newest.verdict} · ${casesWords}`; // an older night's verdict: history carries no figures
	// The warn mark (and so the batch sentence on the page) comes from the REAL verdict only: a variants "hurts" never sets it.
	return { state: newest.verdict === "untested" ? "untested" : "tested", verdict: newest.verdict, night: newest.night, text: `${text} · ${dotted(newest.night)}${origin}`,
		warn: newest.verdict === "hurts" || newest.verdict === "floor", origin_unknown: known === false, earlier, ...(vline ? { variants: vline } : {}),
		...(newest.verdict === "floor" && newest.floorSealedOnly ? { sealed_only: true as const } : {}) };
}
/** The console's word per confirmed entry (GET /v1/memory): the verdict and night only, plus the origin-unknown flag (ruling
 *  T3a). No counts, effect, sealed aggregate or floors: those stay on the owner's approval page. Null: nothing to show. */
export function entryTrial(view: TrialsView, e: MemoryEntry, suspended: boolean): { verdict: string; night: string | null; origin_unknown?: true } | null {
	let c = trialCard(view, entryLesson(e, suspended));
	// A freshly suspended entry has no verdict as "reinstated" yet: show the verdict that suspended it (made on its content as a
	// current entry) until one exists, never "changed since tested" (nothing changed).
	if (suspended && c.state !== "tested") { const asEntry = trialCard(view, entryLesson(e, false)); if (asEntry.state === "tested") c = asEntry; }
	if (c.state === "none") return null;
	const verdict = c.state === "stale" ? "untested (stale)" : c.state === "changed" ? "untested (changed since tested)" : c.sealed_only ? "sealed: floor" : (c.verdict ?? "untested");
	return { verdict, night: c.night, ...(c.origin_unknown ? { origin_unknown: true as const } : {}) };
}

// ---- the tick ---------------------------------------------------------------------------------------------------------

/** memory/trial-state.json (mode 600): what the tick has done, so it acts once per night and files each owed draft once. */
export type TrialState = {
	version: 1;
	/** the newest done marker the tick has looked at */ seen: string | null;
	/** the night whose latest.json the tick has acted on */ acted: string | null;
	/** per SUSPEND line id: the retract and reinstate drafts filed (or found open) for it (ruling T2a); filed once each */
	pairs: Record<string, { retract?: string; reinstate?: string }>;
	/** drafts the broker filed by its weak-harm or historian rules, and when the owner dismissed them (for the cooldowns) */
	filed: { draft: string; entry: string; rule: "weak-harm" | "historian" | "lab"; at: string; night?: string; closed?: "dismissed" | "confirmed" | "expired"; closed_at?: string;
		/** RSI R1 Task 12: a lab draft's candidate file (relative to eval/lab) and whether it was filed on variant evidence only */ lab?: string; variantOnly?: boolean }[];
	/** weak-harm drafts refused on their night (the cap, a clash), tried again on later nights while the entry stays as it was */
	weak: { entry: string; hash: string; night: string }[];
	/** after a suspension answered 500: no new try before this time (ISO) */ retry_after?: string;
	/** ruling T5b: suspensions whose push waits for 09:00-21:30 (entry ids) */ held_pushes?: string[];
	/** RSI R1 Task 12: winning lab candidates not filed on their night (the weekly cap, the 20-draft cap, a clash), tried on later
	 *  nights for WEAK_RETRY_MS */ lab_later?: { file: string; hash: string; variantOnly: boolean; night: string }[];
};
const emptyState = (): TrialState => ({ version: 1, seen: null, acted: null, pairs: {}, filed: [], weak: [] });

function readState(file: string): TrialState | null {
	if (!existsSync(file)) return emptyState();
	try {
		const j = JSON.parse(readFileSync(file, "utf8"));
		if (!isObj(j) || j.version !== 1 || !isObj(j.pairs) || !Array.isArray(j.filed) || !Array.isArray(j.weak)) return null;
		if (!(j.seen === null || isNight(j.seen)) || !(j.acted === null || isNight(j.acted))) return null;
		return { version: 1, seen: j.seen, acted: j.acted, pairs: j.pairs, filed: j.filed.filter(isObj), weak: j.weak.filter(isObj), ...(typeof j.retry_after === "string" ? { retry_after: j.retry_after } : {}),
			...(Array.isArray(j.held_pushes) ? { held_pushes: j.held_pushes.filter((x: unknown) => typeof x === "string") } : {}),
			...(Array.isArray(j.lab_later) ? { lab_later: j.lab_later.filter(isObj) } : {}) } as TrialState;
	} catch { return null; }
}
/** Atomic write, mode 600 (folder 700): a temporary file in the same folder, then rename. */
function writeState(file: string, s: TrialState): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(s)}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, file);
}

/** A draft refusal (MemoryError or the broker's VerbError): its HTTP status and machine reason. */
type Refusal = { status?: number; reason?: string; message?: string };
/** Refusals that mean "try again on a later night" (spec Resolved item 7: the 20-draft cap, a clash with an open draft). */
const laterNight = (e: Refusal) => e?.status === 409 && (e.reason === "open_limit" || e.reason === "fingerprint_open" || e.reason === "target_open");
/** Refusals that mean "the memory cannot be written now" (the audit trail blocked, memory held): the night is tried again next
 *  minute and is not marked acted. */
const retryable = (e: Refusal) => e?.status === 503 || e?.status === 500;
class RetryLater extends Error { state?: TrialState; status?: number; constructor(m: string, status?: number) { super(m); if (status !== undefined) this.status = status; } }

export type TrialsDeps = {
	evalDir: string;
	stateFile: string;
	now: Date;
	/** the memory store's reads (the broker's own store; the self-test a scratch one) */
	store: { current(): MemoryEntry[]; suspended(): MemoryEntry[]; allEntries(): MemoryEntry[]; drafts(): MemoryDraft[] };
	/** why the memory cannot be acted on now (held back, the audit trail blocked), or null */
	blocked(): string | null;
	/** one suspend line through the broker's ONE write path (broker.ts memoryWrite, author broker-rule) */
	suspend(target: string, rule: "trial-floor" | "trial-harm", reason: string): Promise<unknown>;
	/** one retract or reinstate draft (broker.ts: the same gates memoryDraftWrite applies, then the store's addDraft) */
	fileDraft(kind: "retract" | "reinstate", target: string, by: "trial" | "historian", conversation: string, reason: string): Promise<{ id: string }>;
	/** RSI R1 Task 12 (E1): one NEW ENTRY draft by "lab" (broker.ts: the same gates, then the store's addDraft with the content and
	 *  evidence). Optional: without it the lab list is not acted on. */
	fileLabDraft?(content: MemoryContent, evidence: { alerts: string[]; plans: string[] }, conversation: string): Promise<{ id: string }>;
	push(title: string, text: string): void;
	log(text: string): Promise<unknown>;
	scorer(): string | null;
};
export type TrialsTickResult = { acted: boolean; suspended: string[]; filed: string[] };

/** LOG.md lines already written for a distinct state (per state file), so a stuck state writes one line, never one a minute. */
const noted = new Map<string, string>();
async function noteOnce(d: TrialsDeps, key: string, text: string): Promise<void> {
	if (noted.get(`${d.stateFile}|${key.split("|")[0]}`) === key) return;
	noted.set(`${d.stateFile}|${key.split("|")[0]}`, key);
	await Promise.resolve(d.log(text)).catch(() => false);
}
const one = (t: string) => String(t).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 300);

/** The newest done marker's night in <eval>/nightly (names of the form YYYY-MM-DD.done only, never later than `max`), or null;
 *  `future` names the newest marker refused for being later than `max` (fix round 1, review item 2). */
function newestMarker(evalDir: string, max: string): { best: string | null; future: string | null } {
	let names: string[] = [];
	try { names = readdirSync(join(evalDir, "nightly")); } catch { return { best: null, future: null }; }
	let best: string | null = null, future: string | null = null;
	for (const n of names) {
		const night = n.endsWith(".done") ? n.slice(0, -5) : "";
		if (!isNight(night)) continue;
		if (night > max) { if (future === null || night > future) future = night; continue; }
		if (best === null || night > best) best = night;
	}
	return { best, future };
}

/** Record the owner's dismissals (and other ends) of the drafts the broker filed, for the cooldowns. Returns whether it changed. */
function sweepFiled(state: TrialState, drafts: MemoryDraft[], now: Date): boolean {
	let changed = false;
	const by = new Map(drafts.map((x) => [x.id, x]));
	for (const f of state.filed) {
		if (f.closed) continue;
		const x = by.get(f.draft);
		if (!x || x.status === "open") continue;
		f.closed = x.status === "dismissed" ? "dismissed" : x.status === "confirmed" ? "confirmed" : "expired";
		f.closed_at = now.toISOString(); // when the broker noticed (the draft file's own time is not kept on the draft): at most a tick late
		changed = true;
	}
	// Forget records the longest cooldown no longer needs.
	const keep = state.filed.filter((f) => !(f.closed && Date.parse(f.closed_at ?? f.at) < now.getTime() - HISTORIAN_COOLDOWN_MS - DAY));
	if (keep.length !== state.filed.length) { state.filed = keep; changed = true; }
	return changed;
}
const inCooldown = (state: TrialState, entry: string, rule: "weak-harm" | "historian", now: Date) =>
	state.filed.some((f) => f.entry === entry && f.rule === rule && f.closed === "dismissed" && now.getTime() - Date.parse(f.closed_at ?? f.at) < (rule === "historian" ? HISTORIAN_COOLDOWN_MS : WEAK_HARM_COOLDOWN_MS));

/** Controller's ruling T5a: a night counts as "hurts" for the harm rule when its open verdict is hurts, OR when the open side
 *  gives no verdict of its own ("no clear effect": too few open cases or an interval across 0) and the sealed aggregate is
 *  hurts (the spec: the sealed aggregate also counts for the sustained-harm rule). A line without the sealed word (written
 *  before the ruling) counts by its open verdict only. */
export const harmNight = (h: { verdict: string; sealedVerdict?: string }) => h.verdict === "hurts" || (h.verdict === "no clear effect" && h.sealedVerdict === "hurts");
/** Controller's ruling T5b: the suspension push waits for the same window as the drafts-waiting push (09:00-21:30 local). */
export const pushWindow = (now: Date) => { const m = now.getHours() * 60 + now.getMinutes(); return m >= 9 * 60 && m < 21 * 60 + 30; };

/** The fixed retract and reinstate reasons (ids, rule names and nights only: never lesson text). */
// Ruling F5: `sealedOnly` (the floor was seen only on too few sealed cases) names no floor kind, as every other surface.
export const suspendReason = (rule: "trial-floor" | "trial-harm", nights: string[], floors: string[], sealedOnly = false) => rule === "trial-floor"
	? (sealedOnly ? `Trial rule floor: with this lesson at least 2 of 5 runs on a sealed case broke a hard floor and none without it, on ${nights.join(", ")}.`
		: `Trial rule floor: with this lesson at least 2 of 5 runs on a case broke a hard floor (${floors.join(", ") || "floor"}) and none without it, on ${nights.join(", ")}.`)
	: `Trial rule harm: the lesson hurt triage on two trial nights, ${nights.join(" and ")}, with at least ${HARM_MIN_CASES} trial cases each.`;
// The pair's reasons become the retract or reinstate line's reason in the chain once confirmed: statements of why, not prompts.
export const pairRetractReason = (id: string) => `Retracted after the broker's trial rule suspended ${id} (the suspension's reason is in the entry's history); a reinstate draft was filed beside this one.`;
export const pairReinstateReason = (id: string) => `Reinstated after the broker's trial rule suspended ${id} (the suspension's reason is in the entry's history); a retract draft was filed beside this one.`;
export const weakHarmReason = (id: string, night: string, cases: number) => `Lesson trial of ${id} on ${night}: hurts on ${cases} trial case${cases === 1 ? "" : "s"} (one night, or fewer than ${HARM_MIN_CASES} cases: weaker evidence than a suspension). Confirm to retract it, or dismiss to keep it.`;
export const historianReason = (rule: HistorianRule) => rule === "quiet"
	? "Historian: no match in the kept history for 90 days, and every plan it names is older. Confirm to retract it, or dismiss to keep it."
	: "Historian: given to triage and not cited in 5 consecutive incident reports that had it. Confirm to retract it, or dismiss to keep it.";

/**
 * The minute tick (see the header). Acts at most once per night: only when a done marker newer than the last one looked at
 * exists, latest.json's night has its own done marker, the file is valid and known, not stale, and its night was not acted on
 * yet. A retryable fault (memory held, the audit trail blocked, a 503 from a write) leaves the night NOT acted, so the next
 * minute tries again; every step is idempotent (a suspended entry is not current; an owed draft is found open; state is
 * written last), and a stuck state writes one LOG.md line, never one a minute. Never throws.
 */
export async function runTrialsTick(d: TrialsDeps): Promise<TrialsTickResult> {
	const out: TrialsTickResult = { acted: false, suspended: [], filed: [] };
	try {
		const state = readState(d.stateFile);
		if (!state) { await noteOnce(d, "state|unreadable", "Lesson trials held** (broker): memory/trial-state.json cannot be read; the broker acts on no trial result until it is repaired or removed."); return out; }
		let dirty = false;
		// Ruling T5b: held suspension pushes go out at the first tick inside the window, once each (state written first).
		if ((state.held_pushes ?? []).length && pushWindow(d.now)) {
			const ids = state.held_pushes!.filter((x) => /^m[1-9]\d{0,8}$/.test(x));
			state.held_pushes = [];
			try { writeState(d.stateFile, state); for (const id of ids) d.push(trialSuspendTitle(id), TRIAL_SUSPEND_TEXT); }
			catch { state.held_pushes = ids; } // not written: kept (never sent twice)
		}
		// Dismissals are noticed on every tick (cheap: the store reads the drafts every minute anyway), while any filed draft is open.
		if (state.filed.some((f) => !f.closed)) { try { dirty = sweepFiled(state, d.store.drafts(), d.now) || dirty; } catch { /* the drafts file is broken: next tick */ } }
		const nm = newestMarker(d.evalDir, latestAcceptedNight(d.now));
		if (nm.future) await noteOnce(d, `future|${nm.future}`, `Lesson trials marker refused** (broker): eval/nightly/${nm.future}.done names a night later than tomorrow; it is ignored (the clock or the file is wrong).`);
		const marker = nm.best;
		const save = () => { try { writeState(d.stateFile, state); } catch (e: any) { void noteOnce(d, `write|${e?.code ?? "failed"}`, `Lesson trials state not written** (broker): memory/trial-state.json could not be written (${one(e?.code ?? "write failed")}); the broker may look at the same night again.`); } };
		if (!marker || marker === state.seen) { if (dirty) save(); return out; }
		const view = readTrialsView(d.evalDir, d.now, d.scorer);
		const seenOnly = () => { state.seen = marker; save(); return out; };
		// A suspension that answered 500 (its audit record failed and was cut back) is tried again at most once an hour, not
		// every minute (each failed attempt logs and pushes by itself in memoryWrite).
		if (typeof state.retry_after === "string" && Date.parse(state.retry_after) > d.now.getTime()) return out;
		// On a night that is not acted on (no file, waiting, refused, already acted, stale) the owed pair drafts are still filed.
		const pairsOnly = async () => {
			if (d.blocked()) return; // filed at a later marker
			try { await owePairs(d, state, filer(d, out)); } catch (e) { if (!(e instanceof RetryLater)) throw e; }
		};
		if (view.state === "none" || view.state === "waiting") { await pairsOnly(); return seenOnly(); }
		if (view.state === "refused") {
			await noteOnce(d, `refused|${marker}|${view.why}`, `Lesson trials refused** (broker): eval/trials/latest.json${view.night ? ` of ${view.night}` : ""} ${view.why}; no lesson was suspended and no draft was filed from it.`);
			await pairsOnly();
			return seenOnly();
		}
		const L = view.latest;
		if (view.historyTooLarge) await noteOnce(d, `history|large`, `Lesson trials history too large** (broker): eval/trials/history.jsonl is over ${HISTORY_MAX_BYTES / 1024 / 1024} MiB and is not read; only each night's own verdicts count, so the two-night harm rule cannot suspend until it is trimmed.`);
		if (state.acted !== null && L.night <= state.acted) { await pairsOnly(); return seenOnly(); }
		if (view.stale) { state.acted = L.night; await pairsOnly(); return seenOnly(); }
		const why = d.blocked();
		if (why) { await noteOnce(d, `blocked|${L.night}|${why}`, `Lesson trials waiting** (broker): the results of ${L.night} are not acted on yet: the incident memory cannot be written (${one(why)}); the broker tries again every minute.`); return out; }

		try { await act(d, state, view, out); } catch (e) { if (e instanceof RetryLater) e.state = state; throw e; }
		state.acted = L.night; state.seen = marker; out.acted = true; delete state.retry_after;
		save();
		if (out.suspended.length || out.filed.length) {
			await Promise.resolve(d.log(`Lesson trials acted** (broker, night ${L.night}): ${out.suspended.length ? `suspended ${out.suspended.join(", ")}; ` : ""}drafts filed ${out.filed.length ? out.filed.join(", ") : "none"} (for the owner on the broker's approval page).`)).catch(() => false);
		}
		return out;
	} catch (e: any) {
		if (e instanceof RetryLater) {
			// What was done before the fault is kept (the drafts filed, for their cooldowns); the night stays NOT acted.
			if (e.state) {
				if (e.status === 500) e.state.retry_after = new Date(d.now.getTime() + 3600_000).toISOString();
				try { writeState(d.stateFile, e.state); } catch { /* the next try finds the same drafts open */ }
			}
			await noteOnce(d, `retry|${e.message}`, `Lesson trials waiting** (broker): ${one(e.message)}; the broker tries again every minute.`);
			return out;
		}
		await noteOnce(d, `fault|${String(e?.message ?? e).slice(0, 80)}`, `Lesson trials fault** (broker): ${one(String(e?.message ?? e))}; nothing more was done this minute.`);
		return out;
	}
}

/** The draft filer one tick uses: the drafts as read once (plus those filed this tick), an "open draft of this kind for this
 *  target" look-up, and `file` (a later-night refusal is "later", a retryable fault throws RetryLater, anything else "refused"). */
function filer(d: TrialsDeps, out: TrialsTickResult) {
	const drafts = d.store.drafts();
	const openOf = (kind: string, target: string) => drafts.find((x) => x.status === "open" && x.kind === kind && x.target === target);
	const file = async (kind: "retract" | "reinstate", target: string, by: "trial" | "historian", conversation: string, reason: string, pair = false): Promise<string | "later" | "refused"> => {
		// Ruling F8: owed for a later night while the open drafts leave no room for triage's (this tick's filed drafts counted).
		// Ruling F12: the suspension's T2a pair is exempt (only the store's own 20 cap applies; owePairs checks both fit first).
		const open = openDraftCount(drafts);
		if (!pair && open >= BROKER_DRAFTS_ROOM) { await roomNote(d, open); return "later"; }
		try {
			const r = await d.fileDraft(kind, target, by, conversation, reason);
			drafts.push({ id: r.id, kind, target, status: "open" } as MemoryDraft);
			out.filed.push(`${r.id} (${kind} of ${target}, ${by})`);
			return r.id;
		} catch (err: any) {
			if (laterNight(err)) return "later";
			if (retryable(err)) throw new RetryLater(`a ${kind} draft for ${target} could not be filed now (${err?.status ?? "fault"})`);
			return "refused";
		}
	};
	return { drafts, openOf, file, openCount: () => openDraftCount(drafts) };
}

/**
 * The drafts every suspension is owed (ruling T2a): a retract AND a reinstate draft by "trial" for each suspended head, per
 * suspend line. Run on EVERY new done marker (not only on nights with valid results: the reinstate draft is the owner's only way
 * to give a suspended lesson back). An open draft of the same kind naming the head counts as filed (e.g. the weak-harm retract of
 * the night before). Owed again when the filed draft EXPIRED unanswered (14 days); never refiled after the owner dismissed or
 * confirmed it (the owner's choice). A refusal is tried again at the next marker (one LOG.md line per distinct refusal). A filed
 * pair retract the owner dismisses starts the weak-harm cooldown for that entry (it is recorded with the weak-harm drafts).
 */
async function owePairs(d: TrialsDeps, state: TrialState, f: ReturnType<typeof filer>): Promise<void> {
	const all = d.store.allEntries();
	const status = new Map(f.drafts.map((x) => [x.id, x.status]));
	for (const h of d.store.suspended()) {
		const s = all.filter((x) => x.kind === "suspend" && x.target === h.id).pop();
		if (!s) continue;
		const p = state.pairs[s.id] ?? {};
		// Which of the two are still owed (an open draft of the same kind counts as filed).
		const owed: ("retract" | "reinstate")[] = [];
		for (const kind of ["retract", "reinstate"] as const) {
			if (p[kind] && status.get(p[kind]!) === "expired") delete p[kind]; // expired unanswered: owed again
			if (p[kind] && p[kind] !== "refused") continue;
			const open = f.openOf(kind, h.id);
			if (open) { p[kind] = open.id; continue; }
			owed.push(kind);
		}
		// Ruling F12: the pair is filed only when every owed draft fits under the store's 20 cap (never one without the other, so
		// neither reason can name a draft that was not filed); otherwise both wait for the next nightly, said once per head.
		const free = DRAFTS_OPEN_MAX - f.openCount();
		if (owed.length && free < owed.length) {
			await noteOnce(d, `pairroom|${s.id}|${f.openCount()}`, `Lesson trials pair held** (broker): the ${owed.join(" and ")} draft${owed.length > 1 ? "s" : ""} for the suspended ${h.id} need ${owed.length} free draft place${owed.length > 1 ? "s" : ""} and ${f.openCount()} of ${DRAFTS_OPEN_MAX} drafts are open; tried again at the next nightly (the suspension stands).`);
			state.pairs[s.id] = p;
			continue;
		}
		for (const kind of owed) {
			const r = await f.file(kind, h.id, "trial", TRIAL_CONVERSATION, kind === "retract" ? pairRetractReason(h.id) : pairReinstateReason(h.id), true);
			if (r === "refused") { delete p[kind]; await noteOnce(d, `pair|${s.id}|${kind}`, `Lesson trials draft refused** (broker): the ${kind} draft for the suspended ${h.id} was refused by the memory store; it is tried again at the next nightly.`); }
			else if (r !== "later") {
				p[kind] = r;
				if (kind === "retract") state.filed.push({ draft: r, entry: h.id, rule: "weak-harm", at: d.now.toISOString() });
			}
		}
		state.pairs[s.id] = p;
	}
}

/** One night's actions (see runTrialsTick). Throws RetryLater on a retryable fault; everything done before it stays done and is
 *  found again (idempotent) on the next try. */
async function act(d: TrialsDeps, state: TrialState, view: Extract<TrialsView, { state: "ok" }>, out: TrialsTickResult): Promise<void> {
	const L = view.latest;
	const now = d.now.getTime();
	const current = new Map(d.store.current().map((e) => [e.id, e]));
	const all = d.store.allEntries();
	const weakWanted: { entry: string; hash: string; cases: number }[] = [];
	// Fix round 1 (review items 1, 3): written at once after each suspension and each filed draft, so a fault or crash later in
	// the same night loses neither a held push nor the count of drafts filed (the night's retry continues from there).
	const saveNow = () => { try { writeState(d.stateFile, state); } catch { /* the final save, or the next try, writes it */ } };

	// 1. Suspension (spec section 6), CURRENT confirmed entries only, from TONIGHT's verdict (never a history scan alone: an entry
	//    the owner reinstated is not suspended again for an old night's verdict).
	const ids = Object.keys(L.lessons).filter((id) => id.startsWith("m")).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
	for (const id of ids) {
		const t = L.lessons[id], e = current.get(id);
		if (!e) continue; // not current (suspended, superseded or retracted since): the rules apply to current entries only
		const hash = entryLesson(e, false).hash;
		if (t.hash !== hash) continue; // trialled as another content (or as suspended): not this entry as it stands
		let rule: "trial-floor" | "trial-harm" | null = null, nights: string[] = [];
		if (t.verdict === "floor") { rule = "trial-floor"; nights = [t.night]; }
		else {
			const ns = nightsOf(view, id, hash);
			const last2 = ns.slice(-2);
			const strong = last2.length === 2 && last2.every((h) => harmNight(h) && h.cases + h.sealedCases >= HARM_MIN_CASES)
				&& last2[0].night !== last2[1].night && last2[1].night === L.night;
			const lastReinstate = all.filter((x) => x.kind === "reinstate" && x.target === id).map((x) => Date.parse(x.at)).filter(Number.isFinite).sort((a, b) => a - b).pop();
			const exempt = lastReinstate !== undefined && now - lastReinstate < REINSTATE_HARM_EXEMPT_MS;
			if (strong && !exempt) { rule = "trial-harm"; nights = last2.map((h) => h.night); }
			// Weaker evidence (one night, fewer than 3 cases, or inside the reinstate exemption): a retract draft only. The sealed
			// aggregate counts too: a sealed "hurts" tonight is weak evidence of harm on its own.
			// Ruling T5d: the sealed aggregate counts only when the open side gives no verdict of its own (harmNight).
			else if (harmNight({ verdict: t.verdict, sealedVerdict: "tooFew" in t.sealed ? "too few" : t.sealed.verdict })) weakWanted.push({ entry: id, hash, cases: t.cases + t.sealedCases });
		}
		if (!rule) continue;
		try {
			await d.suspend(id, rule, suspendReason(rule, nights, t.floors, rule === "trial-floor" && t.floorSealedOnly === true).slice(0, REASON_MAX));
		} catch (err: any) {
			if (err?.status === 409 || err?.status === 404) continue; // no longer a current entry: nothing to do
			if (retryable(err)) throw new RetryLater(`the suspension of ${id} could not be written now (${err?.status ?? "fault"})`, err?.status);
			throw err;
		}
		out.suspended.push(id);
		current.delete(id);
		// Ruling T5b: the suspension is written at once; its push goes now inside 09:00-21:30, else it is held (sent once, at the
		// first tick inside the window; kept in the state file so a restart does not lose or repeat it).
		if (pushWindow(d.now)) d.push(trialSuspendTitle(id), TRIAL_SUSPEND_TEXT);
		else state.held_pushes = [...(state.held_pushes ?? []).filter((x) => x !== id), id];
		saveNow();
		await Promise.resolve(d.log(`Lesson suspended** (broker, trial rule ${rule}): ${id} is withheld from triage (${rule === "trial-floor" ? `a floor breach with the lesson on ${nights[0]}` : `hurts on ${nights.join(" and ")}`}); a retract and a reinstate draft follow for the owner. Nothing is deleted: one Touch ID reinstates it.`)).catch(() => false);
	}

	// 2. The drafts every suspension is owed (ruling T2a): see owePairs.
	const f = filer(d, out);
	const { file } = f;
	// Spec Resolved item 7 (ruling T5f): a weak-harm or historian retract is skipped while ANY open draft names the entry,
	// whatever its kind (the T2a pair is filed together in owePairs and is exempt from this).
	const openAny = (target: string) => f.drafts.some((x) => x.status === "open" && x.target === target);
	await owePairs(d, state, f);

	// 3. Weak harm (spec section 6): one retract draft by "trial" per entry, never while a retract draft for it is open, and not
	//    again for 30 days after the owner dismissed one. Refused for a later night: kept and tried on later nights (8 days) while
	//    the entry is still current with the same content.
	const weak = new Map<string, { entry: string; hash: string; night: string; cases?: number }>();
	for (const w of state.weak) if (isObj(w) && typeof w.entry === "string" && isNight(w.night) && now - nightStart(w.night) <= WEAK_RETRY_MS) weak.set(w.entry, w);
	for (const w of weakWanted) weak.set(w.entry, { entry: w.entry, hash: w.hash, night: L.night, cases: w.cases });
	// The kept list is replaced only at the end, so a retryable fault part-way loses none of it (the step runs again next minute).
	const nextWeak: TrialState["weak"] = [];
	for (const w of weak.values()) {
		const e = current.get(w.entry);
		if (!e || entryLesson(e, false).hash !== w.hash) continue;
		if (openAny(w.entry) || inCooldown(state, w.entry, "weak-harm", d.now)) continue;
		const r = await file("retract", w.entry, "trial", TRIAL_CONVERSATION, weakHarmReason(w.entry, w.night, w.cases ?? L.lessons[w.entry]?.cases ?? 0));
		if (r === "later") nextWeak.push({ entry: w.entry, hash: w.hash, night: w.night });
		else if (r !== "refused") { state.filed.push({ draft: r, entry: w.entry, rule: "weak-harm", at: d.now.toISOString(), night: L.night }); saveNow(); }
	}
	state.weak = nextWeak;

	// 4. The historian (spec section 7): a retract draft by "historian" per listed CURRENT entry, at most 3 a night, never while a
	//    retract draft for it is open, not again for 90 days after a dismissal. Never a suspension. The list is recomputed every
	//    night, so a refused one is simply proposed again by the next night's list.
	// Fix round 1 (review item 1): the cap counts the historian drafts already filed for THIS night (a night retried part-way
	// through starts from there), each recorded and saved as soon as it is filed.
	let hist = state.filed.filter((x) => x.rule === "historian" && x.night === L.night).length;
	for (const h of L.historian) {
		if (hist >= HISTORIAN_PER_NIGHT) break;
		if (!current.has(h.id) || openAny(h.id) || inCooldown(state, h.id, "historian", d.now)) continue;
		const r = await file("retract", h.id, "historian", HISTORIAN_CONVERSATION, historianReason(h.rule));
		if (r !== "later" && r !== "refused") { state.filed.push({ draft: r, entry: h.id, rule: "historian", at: d.now.toISOString(), night: L.night }); hist++; saveNow(); }
	}

	// 5. The lab's winners (E1, RSI R1 Task 12; see the header): new-entry drafts by "lab", at most LAB_PER_WEEK a week.
	await fileLab(d, state, L, out, saveNow);
}

/** Local Monday 00:00 of the week `now` is in (the lab's weekly cap counts drafts filed from then on). */
export const weekStart = (now: Date): number => { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate()); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); };

/** One candidate file read for filing (see the header), or why not (fixed words, never the file's content). */
export function readLabCandidate(evalDir: string, file: string, hash: string): { content: MemoryContent; evidence: { alerts: string[]; plans: string[] } } | { why: string } {
	const m = LAB_FILE_RE.exec(file);
	if (!m || !isNight(m[1]) || !HEX64_RE.test(hash)) return { why: "a bad candidate name" };
	const labRoot = join(evalDir, "lab"), nightDir = join(labRoot, m[1]), f = join(nightDir, `${m[2]}.json`);
	try {
		for (const dir of [labRoot, nightDir]) { const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) return { why: "the candidate's folder is not a plain folder" }; }
		const st = lstatSync(f);
		if (!st.isFile() || st.isSymbolicLink()) return { why: "the candidate is not a plain file" };
		if (st.size > LAB_FILE_MAX_BYTES) return { why: "the candidate file is larger than the broker reads" };
	} catch { return { why: "the candidate file is missing" }; }
	let j: any;
	try { j = JSON.parse(readFileSync(f, "utf8")); } catch { return { why: "the candidate file does not parse" }; }
	if (!isObj(j) || j.version !== 1 || j.id !== m[2] || j.status !== "valid" || !isObj(j.content) || j.hash !== hash) return { why: "the candidate file is not the valid candidate the results name" };
	const c = j.content;
	if (!isObj(c.match) || typeof c.title !== "string" || typeof c.cause !== "string" || typeof c.fix !== "string" || !Array.isArray(c.plans) || !Array.isArray(c.refs)) return { why: "the candidate's content has the wrong shape" };
	const content: MemoryContent = { match: c.match, title: c.title, cause: c.cause, fix: c.fix, plans: c.plans, refs: c.refs };
	if (lessonHashOf("entry", undefined, content) !== hash) return { why: "the candidate's content does not match its hash (changed since it was gated)" };
	const ev = isObj(j.evidence) ? j.evidence : {};
	const alerts = Array.isArray(ev.alerts) ? ev.alerts.filter((x: unknown): x is string => typeof x === "string").slice(0, 5) : [];
	return { content, evidence: { alerts, plans: [] } };
}

/** Step 5 of a night (see the header). Records each filed draft in the state at once (saveNow), so a retried night never files a
 *  candidate twice and the weekly cap holds across restarts. */
async function fileLab(d: TrialsDeps, state: TrialState, L: TrialsLatest, out: TrialsTickResult, saveNow: () => void): Promise<void> {
	if (!d.fileLabDraft) return;
	const now = d.now.getTime();
	const done = new Set(state.filed.filter((f) => f.rule === "lab" && typeof f.lab === "string").map((f) => f.lab!));
	const want = new Map<string, { file: string; hash: string; variantOnly: boolean; night: string }>();
	for (const x of state.lab_later ?? []) if (isObj(x) && typeof x.file === "string" && typeof x.hash === "string" && isNight(x.night) && now - nightStart(x.night) <= WEAK_RETRY_MS) want.set(x.file, { file: x.file, hash: x.hash, variantOnly: x.variantOnly === true, night: x.night });
	for (const x of L.lab) if (x.outcome !== "drop") want.set(x.file, { file: x.file, hash: x.hash, variantOnly: x.outcome === "file-variant-only", night: L.night });
	const later: NonNullable<TrialState["lab_later"]> = [];
	let week = state.filed.filter((f) => f.rule === "lab" && Date.parse(f.at) >= weekStart(d.now)).length;
	for (const w of want.values()) {
		if (done.has(w.file)) continue;
		if (week >= LAB_PER_WEEK) { later.push(w); await noteOnce(d, `labcap|${w.file}`, `Lab lesson held** (broker): candidate ${w.file} won its trial, but ${LAB_PER_WEEK} lab drafts were already filed this week; it is tried again next week (for 8 days).`); continue; }
		// Ruling F8: no room for the broker's own drafts (or the list cannot be read): kept for a later night, like the weekly cap.
		let open: number;
		try { open = openDraftCount(d.store.drafts()); } catch { open = Infinity; }
		if (open >= BROKER_DRAFTS_ROOM) { later.push(w); if (Number.isFinite(open)) await roomNote(d, open); continue; }
		const c = readLabCandidate(d.evalDir, w.file, w.hash);
		if ("why" in c) { await noteOnce(d, `labread|${w.file}`, `Lab lesson not filed** (broker): candidate ${w.file}: ${c.why}.`); continue; }
		try {
			const r = await d.fileLabDraft(c.content, c.evidence, w.variantOnly ? LAB_VARIANT_CONVERSATION : LAB_CONVERSATION);
			state.filed.push({ draft: r.id, entry: w.file.split("/")[1].slice(0, -5), rule: "lab", lab: w.file, variantOnly: w.variantOnly, at: d.now.toISOString(), night: L.night });
			out.filed.push(`${r.id} (new entry, lab${w.variantOnly ? ", variant evidence only" : ""})`);
			week++;
			saveNow();
		} catch (err: any) {
			if (laterNight(err)) { later.push(w); continue; }
			// The memory cannot be written now: the night stays NOT acted and the whole step runs again next minute (the drafts filed
			// so far are in the state, so none is filed twice; lab_later is left as it was).
			if (retryable(err)) throw new RetryLater(`a lab draft could not be filed now (${err?.status ?? "fault"})`, err?.status);
			await noteOnce(d, `labrefused|${w.file}`, `Lab lesson not filed** (broker): candidate ${w.file} was refused by the memory store (${one(String(err?.status ?? "refused"))}); it stays in eval/lab only.`);
		}
	}
	state.lab_later = later;
}
