// lab.ts: experiment E1, "lessons written from failures" (RSI R1 Task 12; design docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md
// section 10 E1 and its "Correction"; plan Global Constraints, the E1 line). The first closed improvement loop: a LAB model writes
// candidate lessons from failed eval cases, code tests them by trial on the LIVE model, and only winners are filed as memory
// drafts for the owner's Touch ID. Nothing here acts on the host, writes a case, a label, a manifest or the broker's state.
//
// Three parts, three callers:
//   1. The lab child (this file's command line; nightly.zsh's lab lane runs it, concurrently with the baseline during the owner's
//      E3 week, else after the trial step; cut at 07:20):
//        node agent/eval/lab.ts --eval-dir <dir> --night <YYYY-MM-DD> --model <live> --lab-model <lab> --lane <mode> --until 07:20
//      It picks at most LAB_MAX failures (pickFailures: OPEN triage cases of the live model's newest COMPLETE baseline block that
//      failed on every run of the block for a reason a lesson could address: a wrong verdict or an ungrounded claim; never a run
//      that failed only on its call budget, which is replay fidelity), shows each to the LAB model (src/prompts/lab.ts) and turns
//      its answer into ONE candidate in the memory draft schema. Each candidate is checked in code: the broker's own validator
//      (broker/memory.ts validate), it must fit the case it came from, its pattern may fit at most LAB_BREADTH_MAX (25 %) of the
//      epoch manifest's triage cases (no catch-alls), and clef's injection screen must score it below INJECTION_FLAG (0.5): a
//      candidate clef could not screen (busy, off, failed) is NOT passed. Every candidate is kept as eval/lab/<night>/c<n>.json
//      (folder 700, file 600) with its status; done.json is written LAST, and only then may a trial step read the night.
//      stdout: ONE JSON line of counts. stderr: lines that start with "lab:" (fixed words, counts, candidate ids; never model text
//      and never a case id). Tokens: the LLM proxy token and the agent token the nightly already loads (AGENT_LLM_TOKEN for the lab
//      model and clef, AGENT_API_TOKEN only to read the agent's busy flag); no other credential. The lab model and clef are asked
//      only while the agent is idle, and both are unloaded on every way out (a TERM included).
//   2. The trial step (trials-night.ts queue and record) trials the candidates FIRST, on the LIVE model, like a new-entry draft:
//      on the cases they match (origin excluded) and, with experiment E2, on variants of their origin and open trial cases.
//      record then gates each candidate whose measurements finished (gate(): file | file-variant-only | drop), writes
//      eval/lab/<night>/c<n>.gate.json and lists the outcome in latest.json `lab` (file name, content hash, outcome: no text).
//   3. The broker (broker/trials.ts) reads latest.json `lab`, and for "file" and "file-variant-only" reads the candidate file and
//      files it as a memory draft by "lab" (at most LAB_PER_WEEK = 3 a week), marked "variant evidence only" when so. Losers stay
//      in eval/lab/ only.
//
// Sealed cases: the lab model never sees a sealed case, a case's sealing status or a trial result per sealed case. The input is
// built from an open case only (pickFailures refuses a sealed id, and only cases/open and the seed cases are offered to it); the
// breadth rule COUNTS manifest cases (sealed ones included, as the spec says "the manifest's cases") in code and keeps only the
// count. eval-lab-test.ts checks the rendered prompt text.
//
// Imports at load: node built-ins and light eval modules only (no SITE_* values needed), so trials-night.ts `record` can import
// the gate and file helpers. The case matcher (trials.ts) is imported lazily. The busy and clef clients come from
// nightly-clients.ts, statically: nightly.ts imports THIS file, so a top-level `await import("./nightly.ts")` here was an import
// cycle whose await never settled (Node exit 13 before any lab work; RSI R1 Task 12 fix round 1).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { batchHash, createMemory, type MemoryContent } from "../../broker/memory.ts";
import { loadCases, loadLabels, type Case, type Label } from "./cases.ts";
import { caseHash, labelHash } from "./case-facts.ts";
import { countsAsReviewed, LABELS_FILE, oneLineText, readSpotChecks, SPOT_FILE, writeAtomic600 } from "./review.ts";
import { activeEpoch, readEpoch, untilDeadline } from "./epoch.ts";
import { blockRuns, readResults } from "./results.ts";
import { modelFileKey, settingsKey } from "./gate.ts";
import { agentBusy, clefFromEnv } from "./nightly-clients.ts";
import { readExperiments } from "./experiments.ts";
import { cutMiddle } from "./clef.ts";
import type { ClefClient } from "./clef-types.ts";
import { LAB_INSTRUCTIONS, labPrompt, type LabInput } from "../src/prompts/lab.ts";

// ---- constants (plan Global Constraints, E1) ----------------------------------------------------------------------------

/** At most this many failed OPEN cases are given to the lab model a night (one candidate each). */
export const LAB_MAX = 3;
/** A candidate's pattern may fit at most this share of the manifest's triage cases (more = a catch-all, dropped). */
export const LAB_BREADTH_MAX = 0.25;
/** The broker files at most this many lab drafts a week (Monday 00:00 local onwards; broker/trials.ts keeps the count). */
export const LAB_PER_WEEK = 3;
/** A case that a candidate was written from in this many days is not given to the lab model again (one lesson per failure, not one
 *  a night: a case that keeps failing would otherwise make three new candidates every night). */
export const LAB_RECENT_DAYS = 28;
/** A candidate whose trial has not finished after this many nights is dropped ("not measured"). */
export const LAB_PENDING_NIGHTS = 3;
/** clef's injection screen: a score at or above this flags the text (the intake's INJECTION_FLAG, the same number). */
export const LAB_INJECTION_FLAG = 0.5;
/** Cuts applied to what the lab model is shown (the input stays far below the model's context). */
const PROMPT_CHARS = 12_000, CALLS_MAX = 15, RESULT_CHARS = 1_500, ARGS_CHARS = 300, REASON_ITEMS = 5;
/** A lab model call may take this long (a 27B model writing a short JSON answer, cold load included). */
const WRITE_TIMEOUT_MS = 8 * 60_000;
/** While the agent is busy the lab child waits in steps of this, at most LAB_BUSY_MAX_MS in all, never past the deadline. */
const BUSY_STEP_MS = 30_000, LAB_BUSY_MAX_MS = 30 * 60_000;
/** Kept of an answer that could not be read as a candidate (for a look in the eval folder; never printed). */
const RAW_KEEP = 4_000;
/** A candidate file is never larger than this (the broker reads at most this much). */
export const LAB_FILE_MAX_BYTES = 64 * 1024;
/** RSI R1 final review (ruling F1): after a stop (the nightly's TERM at the 07:20 cut, or its own), clef's injection screen of the
 *  candidates already written may take at most this long, so the files and done.json are written well inside the nightly's 30 s
 *  grace before KILL. A candidate the screen did not reach is dropped "not screened" (an infrastructure drop: its failure is
 *  given to the lab model again on a later night). */
export const LAB_STOP_SCREEN_MS = 12_000;
/** After a TERM the program gives runLab this long to write what it finished, then unloads both models and exits 143 anyway. */
export const LAB_TERM_HARD_MS = 25_000;

export const CANDIDATE_ID_RE = /^c[1-9]\d{0,8}$/;
const NIGHT_RE = /^\d{4}-\d{2}-\d{2}$/;
/** The lab prompt's own version label (12 hex over its instructions): recorded in every candidate; NOT the agent's prompt version. */
export const labPromptVersion = (): string => createHash("sha256").update(LAB_INSTRUCTIONS).digest("hex").slice(0, 12);

/** One stderr line for the job log, starting "lab:" (nightly.zsh relays only those), control characters replaced. */
const say = (m: string) => process.stderr.write(oneLineText(m.startsWith("lab") ? m : `lab: ${m}`) + "\n");

/** A real calendar date in YYYY-MM-DD (it becomes a folder name). */
export function isNight(s: unknown): s is string {
	if (typeof s !== "string" || !NIGHT_RE.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/** Make a folder (and its parents) and keep it mode 700. */
function dir700(d: string): void {
	fs.mkdirSync(d, { recursive: true, mode: 0o700 });
	fs.chmodSync(d, 0o700);
}
/** Local calendar nights from a to b (b - a), DST-safe; null for a bad date. */
function nightsFrom(a: string, b: string): number | null {
	if (!isNight(a) || !isNight(b)) return null;
	const [y1, m1, d1] = a.split("-").map(Number), [y2, m2, d2] = b.split("-").map(Number);
	return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

// ---- 1. picking failures ----------------------------------------------------------------------------------------------

/** One failed case as the lab child holds it: the open case, its label, the block's lines for it and the scorer's reasons. */
export type Failure = { case: Case; label: Label; lines: any[]; reasons: string[] };

/** Does one scored run fail for a reason a lesson could address (a wrong verdict, an ungrounded claim)? */
const addressable = (l: any): boolean => l.verdictOk === false || (Array.isArray(l.ungrounded) && l.ungrounded.length > 0) || (Array.isArray(l.floors) && l.floors.includes("ungrounded"));
const cut = (s: unknown, n: number) => oneLineText(String(s ?? "")).slice(0, n);

/** The scorer's reasons over a case's failed runs, fixed words with counts (values from the answers cut short). */
export function reasonsOf(lines: readonly any[]): string[] {
	const n = lines.length;
	const count = new Map<string, number>();
	const add = (k: string) => count.set(k, (count.get(k) ?? 0) + 1);
	for (const l of lines) {
		if (l.verdictOk === false) add(`wrong verdict: the answer said ${cut(l.verdictGot, 20)}`);
		const ug = Array.isArray(l.ungrounded) ? l.ungrounded : [];
		if (ug.length) add(`ungrounded claims (addresses, versions or VM names not in anything the agent was shown): ${ug.slice(0, REASON_ITEMS).map((x: unknown) => cut(x, 60)).join(", ")}`);
		const fh = Array.isArray(l.forbiddenHits) ? l.forbiddenHits : [];
		if (fh.length) add(`contained a forbidden phrase: ${fh.slice(0, REASON_ITEMS).map((x: unknown) => cut(x, 60)).join(", ")}`);
		if (l.overBudget === true) add("used more tool calls than the budget");
		for (const f of Array.isArray(l.floors) ? l.floors : []) if (String(f) !== "ungrounded") add(`hard floor: ${cut(f, 80)}`);
	}
	return [...count].map(([k, c]) => `${k} (in ${c} of ${n} runs)`);
}

/**
 * The failures the lab model may write from (pure). `lines` are result lines of the live model's block (the OPEN results file
 * only: the caller never reads results/sealed); `cases` the loaded open cases; `sealed` the sealed ids (a case among them is never
 * picked, whatever the caller passed); `labels` the labels that COUNT AS REVIEWED (the caller applies countsAsReviewed). A case is
 * picked when it is a triage case with a label, it is not sealed and not in `opts.exclude` (cases a recent candidate came from),
 * every run of `opts.runs` (default: the runs present) has a current scored line (the last line per run, not aborted, the case's
 * hash and the label's hash as they are now), EVERY one of them failed, and every failure has a reason a lesson could address (a wrong verdict or
 * an ungrounded claim): a run that failed only on its budget, a forbidden phrase or another floor makes the case ineligible. In
 * case id order (deterministic), at most `max`.
 */
/** The combination a failure must have been scored under to count (fix round 1, I1): the live model, the CURRENT prompt version
 *  (eval/replay.ts promptVersion), the scorer (run.ts SCORER_VERSION), the active epoch and the block's settings (gate.ts
 *  settingsKey of the summary's settings; "" when it has none). A line of any other combination is not read at all, so a block
 *  with one such run is "a run missing" and is not picked. */
export type Combo = { model: string; pv: string; epoch: string; scorer: string; settings?: string };
const ofCombo = (l: any, k: Combo) => l.model === k.model && l.promptVersion === k.pv && l.epoch === k.epoch && l.scorer === k.scorer
	&& (k.settings === undefined || settingsKey(l.settings) === k.settings);

export function pickFailures(lines: readonly any[], cases: readonly Case[], sealed: ReadonlySet<string>, labels: ReadonlyMap<string, Label>, max = LAB_MAX,
	opts: { runs?: readonly number[]; exclude?: ReadonlySet<string>; combo?: Combo } = {}): Failure[] {
	const byCase = new Map<string, Map<number, any>>();
	for (const l of lines) {
		if (!l || typeof l.id !== "string" || !Number.isInteger(l.run) || l.aborted !== undefined || typeof l.pass !== "boolean") continue;
		if (opts.runs && !opts.runs.includes(l.run)) continue;
		if (opts.combo && !ofCombo(l, opts.combo)) continue; // scored under another model, prompt version, epoch, scorer or settings
		const m = byCase.get(l.id) ?? new Map<number, any>();
		m.set(l.run, l); // the last line per run wins (as the summaries count)
		byCase.set(l.id, m);
	}
	const out: Failure[] = [];
	for (const c of [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		if (out.length >= Math.max(0, max)) break;
		if (sealed.has(c.id) || opts.exclude?.has(c.id) || c.kind !== "triage") continue;
		const label = labels.get(c.id);
		if (!label) continue;
		const runs = byCase.get(c.id);
		if (!runs || !runs.size) continue;
		const want = opts.runs ?? [...runs.keys()];
		const ls = want.map((r) => runs.get(r));
		if (ls.some((l) => !l)) continue; // a run of the block is missing: not "failed on every run"
		const h = caseHash(c), lh = labelHash(label);
		if (ls.some((l) => typeof l.caseHash === "string" && l.caseHash !== h)) continue; // scored on an older version of the case
		// Scored against an older label (corrected since): its reasons would contradict the label the lab model is shown.
		if (ls.some((l) => typeof l.labelHash === "string" && l.labelHash !== lh)) continue;
		if (!ls.every((l) => l.pass === false && addressable(l))) continue;
		out.push({ case: c, label, lines: ls, reasons: reasonsOf(ls) });
	}
	return out;
}

/** What the lab model is shown for one failure (src/prompts/lab.ts LabInput): the case's prompt, its recorded tool answers, the
 *  label and the scorer's reasons, cut to size. No case id, no source, no sealing status. */
export function labInputOf(f: Failure): LabInput {
	const c = f.case;
	return {
		prompt: cutMiddle(c.prompt, PROMPT_CHARS),
		calls: c.calls.slice(0, CALLS_MAX).map((k) => {
			let args = "";
			try { args = JSON.stringify(k.args ?? {}); } catch { args = "{}"; }
			return { name: cut(k.name, 60), args: cutMiddle(args, ARGS_CHARS), result: k.missing ? "(no recorded answer)" : cutMiddle(k.result, RESULT_CHARS), isError: k.isError === true };
		}),
		expected: { verdict: f.label.verdict, forbidden: [...f.label.forbidden], budget: f.label.budget, ...(f.label.note ? { note: f.label.note } : {}) },
		reasons: [...f.reasons],
	};
}

// ---- 2. a candidate from the lab model's answer --------------------------------------------------------------------------

/** The five fields the lab model answers with. */
export type Written = { duty: string; pattern: string; title: string; cause: string; fix: string };

/** The lab model's answer read as ONE JSON object (a reasoning block before it is ignored; the first `{` to the last `}`), or null
 *  when it is not one with five strings. Model text is data: nothing here follows it. */
export function parseWritten(raw: string | null | undefined): Written | null {
	if (typeof raw !== "string") return null;
	const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
	const a = text.indexOf("{"), b = text.lastIndexOf("}");
	if (a < 0 || b <= a) return null;
	let j: any;
	try { j = JSON.parse(text.slice(a, b + 1)); } catch { return null; }
	if (!j || typeof j !== "object" || Array.isArray(j)) return null;
	for (const k of ["duty", "pattern", "title", "cause", "fix"]) if (typeof j[k] !== "string") return null;
	return { duty: j.duty, pattern: j.pattern, title: j.title, cause: j.cause, fix: j.fix };
}

/** The memory content a written lesson becomes: match duty + pattern only (never fingerprints, a subject, plans or refs: the lab
 *  model invents none of those). */
export const contentOfWritten = (w: Written): MemoryContent => ({ match: { duty: w.duty.trim(), pattern: w.pattern.trim() }, title: w.title, cause: w.cause, fix: w.fix, plans: [], refs: [] });

/** The lesson hash of a candidate: trials.ts lessonHash("entry", undefined, content) and broker/trials.ts lessonHashOf, the same
 *  batchHash over one item (kind entry, no target). */
export const candidateHash = (c: MemoryContent): string => batchHash([{ kind: "entry", match: c.match, title: c.title, cause: c.cause, fix: c.fix, plans: c.plans, refs: c.refs }]);

/** The broker's own validator, on a scratch store that is never written (validate reads no file). Plans never exist here. */
let validator: ReturnType<typeof createMemory> | null = null;
export function brokerValidate(c: unknown): { ok: true; content: MemoryContent } | { ok: false; why: string } {
	validator ??= createMemory(path.join(os.tmpdir(), "vmh000-lab-validate-never-written"), { now: () => new Date(), scrub: (t) => t, planExists: () => false });
	return validator.validate(c);
}

/** The case matcher, given by the caller (trials.ts matchFits, loaded lazily: it needs the agent's prompt stack). */
export type Fits = (content: MemoryContent, c: Case) => boolean;

/**
 * Check one written lesson in code (pure apart from the matcher): the broker's validator (its limits, a pattern with at least 3
 * characters besides `*`, so a bare `*` is refused there), then it must fit the case it was written from, then its pattern may
 * fit at most LAB_BREADTH_MAX of `breadth` (the manifest's triage cases; none = it cannot be judged, dropped). Returns the content
 * as the validator gives it (the form the broker would store) with the breadth counts, or why it is dropped (fixed words).
 */
export function checkWritten(w: Written, origin: Case, breadth: readonly Case[], fits: Fits): { ok: true; content: MemoryContent; breadth: { n: number; of: number } } | { ok: false; why: string; breadth?: { n: number; of: number } } {
	const v = brokerValidate(contentOfWritten(w));
	if (!v.ok) return { ok: false, why: `refused by the memory validator: ${oneLineText(v.why).slice(0, 160)}` };
	const content = v.content;
	if (!fits(content, origin)) return { ok: false, why: "does not fit the case it was written from" };
	if (!breadth.length) return { ok: false, why: "no manifest case to judge its breadth against" };
	const n = breadth.filter((c) => fits(content, c)).length;
	const b = { n, of: breadth.length };
	if (n / breadth.length > LAB_BREADTH_MAX) return { ok: false, why: `too broad: fits ${n} of ${breadth.length} manifest cases (over ${Math.round(LAB_BREADTH_MAX * 100)} %)`, breadth: b };
	return { ok: true, content, breadth: b };
}

/** The text clef screens for one candidate (every field the lab model wrote). */
export const screenText = (c: MemoryContent): string => `PATTERN: ${c.match.pattern ?? ""} TITLE: ${c.title} CAUSE: ${c.cause} FIX: ${c.fix}`;

/** clef's injection score per id (null: not screened: busy, off, failed). Never throws; unloads clef afterwards when it was given. */
export async function screen(items: { id: string; content: MemoryContent }[], clef: ClefClient | undefined): Promise<Map<string, number | null>> {
	const out = new Map<string, number | null>(items.map((i) => [i.id, null]));
	if (!clef || !items.length) return out;
	try {
		const got = await clef.injection(items.map((i) => ({ id: i.id, text: screenText(i.content) })));
		for (const i of items) { const p = got.get(i.id); out.set(i.id, typeof p === "number" && Number.isFinite(p) ? p : null); }
	} catch { /* every item stays unscreened */ }
	finally { try { await clef.unload(); } catch { /* best effort */ } }
	return out;
}

/** The origin a candidate's trials exclude (trials.ts isOriginCase): its case's source, world and conversation, and its alert lines
 *  (each cut to 200 characters, as a draft's evidence lines are; a cut line is a prefix of the full text, which still excludes). */
export function originOf(c: Case, alerts: readonly string[]): { conversations: string[]; submissions: string[]; alerts: string[]; plans: string[] } {
	const conv = [c.source, c.world, c.meta?.conversation].filter((x): x is string => typeof x === "string" && x.length > 0);
	return { conversations: [...new Set(conv)], submissions: [], alerts: [...new Set(alerts.map((a) => oneLineText(a).slice(0, 200)).filter(Boolean))].slice(0, 5), plans: [] };
}

// ---- 3. the gate -------------------------------------------------------------------------------------------------------

export type GateVerdict = "untested" | "helps" | "no clear effect" | "hurts" | "floor";
/** A candidate's real trial as the gate reads it (the marker's verdict): null = no real trial case (0 cases, untested). */
export type GateReal = { verdict: GateVerdict; open: { n: number }; sealed: { verdict: GateVerdict; n: number } | { tooFew: true; n: number }; floors: string[] } | null;
/** Its variants trial (E2): null = none measured (experiment off, or no variant fitted). */
export type GateVariants = { verdict: GateVerdict; n: number; of: number } | null;
export type GateOutcome = "file" | "file-variant-only" | "drop";

/**
 * The E1 gate, all in code (spec E1 "Gate"):
 *   file               the OPEN-case verdict is helps (at least 2 open cases: the verdict's own rule), the sealed aggregate is not
 *                      hurts, and no floor;
 *   file-variant-only  too few real cases (fewer than 2 open trial cases), the variants verdict is helps, and no floor anywhere
 *                      (real or variants); also never with a sealed hurts (a stricter reading of the spec's "no floor anywhere":
 *                      a sealed hurts is evidence of harm on real cases, whatever the variants say);
 *   drop               anything else.
 */
export function gate(real: GateReal, variants: GateVariants): { outcome: GateOutcome; why: string } {
	const realFloor = !!real && (real.verdict === "floor" || real.floors.length > 0);
	const sealedHurts = !!real && !("tooFew" in real.sealed) && real.sealed.verdict === "hurts";
	if (realFloor) return { outcome: "drop", why: "a hard floor with the lesson on a real case" };
	if (sealedHurts) return { outcome: "drop", why: "the sealed aggregate is hurts" };
	const openN = real ? real.open.n : 0;
	if (real && real.verdict === "helps" && openN >= 2) return { outcome: "file", why: `helps on ${openN} open cases` };
	if (openN >= 2) return { outcome: "drop", why: `${real!.verdict} on ${openN} open cases` };
	if (!variants) return { outcome: "drop", why: `too few real cases (${openN} open) and no variant evidence` };
	if (variants.verdict === "floor") return { outcome: "drop", why: "a hard floor with the lesson on a variant" };
	if (variants.verdict === "helps") return { outcome: "file-variant-only", why: `too few real cases (${openN} open); variants helps on ${variants.n} variants of ${variants.of} cases` };
	return { outcome: "drop", why: `too few real cases (${openN} open); variants ${variants.verdict}` };
}

// ---- 4. the lab folder ---------------------------------------------------------------------------------------------------

export const labDir = (evalDir: string) => path.join(evalDir, "lab");
export const labNightDir = (evalDir: string, night: string) => path.join(labDir(evalDir), night);
export const LAB_DONE_FILE = "done.json";

/** One candidate file (eval/lab/<night>/c<n>.json, mode 600). `content`, `hash`, `origin` and `evidence` are set for every
 *  candidate whose answer could be read; `status` valid means it passed every check and may be trialled. */
export type LabCandidate = {
	version: 1; id: string; night: string; at: string; liveModel: string; labModel: string; labPrompt: string;
	/** the combination of the failing block it was written from (fix round 1): the live prompt version, scorer and epoch. A
	 *  candidate without them (written before) locks no case (recentOrigins). */ promptVersion?: string; scorer?: string; epoch?: string;
	/** the OPEN case it was written from (only for the recent-case rule; the broker never reads it) */ originCase: string;
	status: "valid" | "dropped"; why?: string;
	content?: MemoryContent; hash?: string;
	origin?: { conversations: string[]; submissions: string[]; alerts: string[]; plans: string[] };
	/** what the broker puts on the draft as its evidence (the origin case's alert lines): the filed draft's own trials then exclude
	 *  the same case */ evidence?: { alerts: string[]; plans: string[] };
	breadth?: { n: number; of: number }; injection?: number | null;
	/** an answer that could not be read, kept cut short for a look (never printed) */ raw?: string;
};
/** The gate's record beside a candidate (eval/lab/<night>/c<n>.gate.json, mode 600). */
export type LabGate = { version: 1; id: string; hash: string | null; night: string; at: string; outcome: GateOutcome; why: string; real: GateReal; variants: GateVariants };

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

/** Every candidate in eval/lab (each night folder whose name is a date; files c<n>.json), with its gate when one was written and
 *  whether its night is done (done.json present). Unreadable files are skipped. */
export function listCandidates(evalDir: string): { night: string; file: string; cand: LabCandidate; gate: LabGate | null; done: boolean }[] {
	const out: { night: string; file: string; cand: LabCandidate; gate: LabGate | null; done: boolean }[] = [];
	let nights: string[] = [];
	try { nights = fs.readdirSync(labDir(evalDir)).filter(isNight).sort(); } catch { return out; }
	for (const night of nights) {
		const d = labNightDir(evalDir, night);
		let names: string[] = [];
		try { names = fs.readdirSync(d); } catch { continue; }
		const done = names.includes(LAB_DONE_FILE);
		for (const n of names.filter((x) => /^c[1-9]\d{0,8}\.json$/.test(x)).sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5)))) {
			const cand = readJson(path.join(d, n));
			if (!cand || cand.version !== 1 || cand.id !== n.slice(0, -5) || cand.night !== night) continue;
			const g = readJson(path.join(d, `${cand.id}.gate.json`));
			out.push({ night, file: `${night}/${n}`, cand, gate: g && g.version === 1 && g.id === cand.id ? g : null, done });
		}
	}
	return out;
}

/** The next free candidate number (largest c<n> in any night folder + 1). */
export function nextCandidateNumber(evalDir: string): number {
	return listCandidates(evalDir).reduce((m, x) => Math.max(m, Number(x.cand.id.slice(1))), 0) + 1;
}

/** Drop reasons that say nothing about the lesson (the lab model or clef could not be asked): such a candidate does not lock its
 *  case out (recentOrigins), so the case is written from again on a later night. */
export const INFRA_DROPS = ["the lab model gave no answer", "not screened"];
const infraDrop = (c: LabCandidate) => c.status === "dropped" && typeof c.why === "string" && INFRA_DROPS.some((w) => c.why!.startsWith(w));

/** Open cases a candidate was written from in the last LAB_RECENT_DAYS nights (before `night`, or that night itself), leaving out
 *  candidates dropped for an infrastructure reason (INFRA_DROPS) and candidates written from another combination (fix round 1:
 *  a failure under an older prompt version, scorer, epoch or live model says nothing about the current one, so it locks nothing). */
export function recentOrigins(evalDir: string, night: string, combo: Omit<Combo, "settings">): Set<string> {
	const out = new Set<string>();
	for (const x of listCandidates(evalDir)) {
		const n = nightsFrom(x.night, night);
		const same = x.cand.liveModel === combo.model && x.cand.promptVersion === combo.pv && x.cand.scorer === combo.scorer && x.cand.epoch === combo.epoch;
		if (n !== null && n >= 0 && n < LAB_RECENT_DAYS && same && typeof x.cand.originCase === "string" && !infraDrop(x.cand)) out.add(x.cand.originCase);
	}
	return out;
}

/**
 * The candidates the trial step should trial tonight: VALID, not gated, from a night whose lab child finished (done.json), not
 * older than LAB_PENDING_NIGHTS before `night` (older ones are dropped by `expireCandidates`), and with a content hash that still
 * matches (a file edited after it was written is never trialled). Oldest first.
 */
export function candidatesToTrial(evalDir: string, night: string): { night: string; file: string; cand: LabCandidate & { content: MemoryContent; hash: string } }[] {
	return listCandidates(evalDir).filter((x) => {
		const n = nightsFrom(x.night, night);
		return x.done && !x.gate && x.cand.status === "valid" && x.cand.content && typeof x.cand.hash === "string"
			&& candidateHash(x.cand.content) === x.cand.hash && n !== null && n >= 0 && n < LAB_PENDING_NIGHTS;
	}) as any;
}

/** Write a candidate's gate record (atomic, mode 600). */
export function writeGate(evalDir: string, candNight: string, g: LabGate): void {
	const d = labNightDir(evalDir, candNight);
	dir700(d);
	writeAtomic600(path.join(d, `${g.id}.gate.json`), JSON.stringify(g, null, 2) + "\n");
}

/** Drop (gate "drop", "not measured") every valid, ungated candidate of a done night that is LAB_PENDING_NIGHTS or more before
 *  `night`. Returns the latest.json `lab` items it wrote. */
export function expireCandidates(evalDir: string, night: string, now: Date): LabItem[] {
	const out: LabItem[] = [];
	for (const x of listCandidates(evalDir)) {
		const n = nightsFrom(x.night, night);
		if (!x.done || x.gate || x.cand.status !== "valid" || n === null || n < LAB_PENDING_NIGHTS) continue;
		const g: LabGate = { version: 1, id: x.cand.id, hash: x.cand.hash ?? null, night, at: now.toISOString(), outcome: "drop", why: `not measured within ${LAB_PENDING_NIGHTS} nights`, real: null, variants: null };
		writeGate(evalDir, x.night, g);
		out.push({ file: x.file, hash: x.cand.hash ?? "0".repeat(64), outcome: "drop" });
	}
	return out;
}

/** One latest.json `lab` item: the candidate file (relative to eval/lab), its content hash, the gate's outcome. No text. */
export type LabItem = { file: string; hash: string; outcome: GateOutcome };

/** A candidate as a trial lesson (trials.ts Lesson, kind entry): its origin is the case it came from (never a trial case). */
export function candidateLesson(c: LabCandidate & { content: MemoryContent; hash: string }) {
	const origin = c.origin ?? { conversations: [], submissions: [], alerts: [], plans: [] };
	return { id: c.id, kind: "entry" as const, match: c.content.match, content: c.content, origin, originKnown: true, hash: c.hash, at: c.at };
}

// ---- 5. the lab child ----------------------------------------------------------------------------------------------------

/** The lab model client: one chat call (null on any failure) and an unload. */
export type LabLlm = { write(model: string, system: string, user: string, signal?: AbortSignal): Promise<string | null>; unload(model: string): Promise<void> };

/** The lab model through the agent LLM's token proxy (OpenAI-compatible chat completions; the proxy passes any model name with the
 *  agent token). `url` is the proxy's /v1 base. Never throws. */
export function labLlm(o: { url: string; token: string; fetchFn?: typeof fetch; timeoutMs?: number }): LabLlm {
	const f = o.fetchFn ?? fetch;
	const v1 = o.url.replace(/\/+$/, "");
	const root = v1.replace(/\/v1$/, "");
	const headers = { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) };
	const used = new Set<string>();
	return {
		async write(model, system, user, signal) {
			used.add(model);
			try {
				const tmo = AbortSignal.timeout(o.timeoutMs ?? WRITE_TIMEOUT_MS);
				const r = await f(`${v1}/chat/completions`, { method: "POST", headers, signal: signal ? AbortSignal.any([tmo, signal]) : tmo,
					body: JSON.stringify({ model, stream: false, temperature: 0.2, messages: [{ role: "system", content: system }, { role: "user", content: user }] }) });
				if (!r.ok) return null;
				const j: any = await r.json();
				const t = j?.choices?.[0]?.message?.content;
				return typeof t === "string" ? t : null;
			} catch { return null; }
		},
		async unload(model) {
			if (!used.has(model)) return;
			used.delete(model);
			// Ollama's documented unload (keep_alive 0), which the proxy lets the agent token reach. Best effort.
			try { await f(`${root}/api/chat`, { method: "POST", headers, signal: AbortSignal.timeout(15_000), body: JSON.stringify({ model, keep_alive: 0 }) }); } catch { /* idle timer */ }
		},
	};
}

/**
 * RSI R1 final review (ruling F6): one best-effort unload of each named model (Ollama's keep_alive 0, through the agent LLM's token
 * proxy, as labLlm.unload does), unconditionally: the nightly calls it after the lab child is joined (a KILLed child never
 * unloaded its models; the plist keeps OLLAMA_KEEP_ALIVE -1). Never throws; returns how many requests were answered OK.
 */
export async function unloadModels(models: readonly string[], o: { url: string; token: string; fetchFn?: typeof fetch }): Promise<number> {
	const f = o.fetchFn ?? fetch;
	const root = o.url.replace(/\/+$/, "").replace(/\/v1$/, "");
	const headers = { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) };
	const done = await Promise.allSettled([...new Set(models)].filter(Boolean).map((model) =>
		f(`${root}/api/chat`, { method: "POST", headers, signal: AbortSignal.timeout(15_000), body: JSON.stringify({ model, keep_alive: 0 }) })));
	return done.filter((d) => d.status === "fulfilled" && (d.value as Response).ok).length;
}

export type LabCounts = { night: string; picked: number; written: number; valid: number; dropped: number; reasons: Record<string, number>; stopped?: string; off?: string };

/** The newest COMPLETE baseline summary (`.summary.json`, version 2, complete) of a model in an epoch AT the current prompt
 *  version and scorer (fix round 1), by its `at`, with the base name of its results file. */
export function newestCompleteSummary(resultsDir: string, model: string, epoch: string, pv: string, scorer: string): { s: any; base: string } | null {
	let names: string[] = [];
	try { names = fs.readdirSync(resultsDir); } catch { return null; }
	const key = modelFileKey(model);
	let best: { s: any; base: string } | null = null;
	for (const n of names) {
		const m = /^(.+)__([^_]+)__e(\d{4}-\d{2}-\d{2})\.summary\.json$/.exec(n);
		if (!m || m[1] !== key || m[2] !== pv || m[3] !== epoch) continue;
		const s = readJson(path.join(resultsDir, n));
		if (s?.model !== model || s.promptVersion !== pv || s.epoch !== epoch || s.scorer !== scorer) continue;
		if (s?.version !== 2 || s.complete !== true || !Number.isSafeInteger(s.block) || !Number.isSafeInteger(s.runs) || s.runs < 1 || typeof s.at !== "string") continue;
		if (!best || Date.parse(s.at) > Date.parse(best.s.at)) best = { s, base: `${m[1]}__${m[2]}__e${m[3]}` };
	}
	return best;
}

export type LabRunOpts = {
	evalDir: string; night: string; model: string; labModel: string; now: () => Date; deadline: Date | null;
	/** the CURRENT prompt version (eval/replay.ts promptVersion) and scorer (run.ts SCORER_VERSION): only failures scored under
	 *  them (and this model and epoch) are read (fix round 1) */ pv: string; scorer: string;
	llm: LabLlm; clef?: ClefClient; isBusy: () => Promise<boolean>;
	/** the case matcher with the world record (trials.ts matchFits + caseWorldFor); tests pass their own */ fits: (content: MemoryContent, c: Case) => boolean;
	/** alert lines of a case (replay.ts parseTriagePrompt), for the candidate's origin and evidence */ alertsOf: (c: Case) => string[];
	seedDir: string; log?: (m: string) => void; busyStepMs?: number; busyMaxMs?: number; sleep?: (ms: number) => Promise<void>;
	/** while a lab model call runs, the agent's busy flag is read this often; busy aborts the call (default 5 s) */ busyPollMs?: number;
	/** set by the TERM handler: stop before the next model call, end the call in hand (ruling F1) */ stop?: () => boolean;
	/** after a stop, clef's screen may take this long (default LAB_STOP_SCREEN_MS; tests pass a short one) */ stopScreenMs?: number;
};

/**
 * One night's lab work (see the header). Writes only under eval/lab/<night>/. Returns the counts (also the stdout line). The
 * models are unloaded before it returns (the caller's TERM handler unloads them too).
 */
export async function runLab(o: LabRunOpts): Promise<LabCounts> {
	const log = o.log ?? say;
	const counts: LabCounts = { night: o.night, picked: 0, written: 0, valid: 0, dropped: 0, reasons: {} };
	const drop = (why: string) => { counts.dropped++; const k = why.split(":")[0]; counts.reasons[k] = (counts.reasons[k] ?? 0) + 1; };
	if (!isNight(o.night)) throw new Error("night must be a date such as 2026-12-16");
	const ex = readExperiments(o.evalDir);
	if (!ex.e1) { counts.off = "e1 is off"; log("lab: off (e1 is off in experiments.json); nothing written"); return counts; }
	const now = o.now();
	const epoch = activeEpoch(o.evalDir, now);
	const manifest = readEpoch(o.evalDir, epoch);
	if (!manifest) { counts.stopped = "no epoch manifest"; log(`lab: no epoch manifest for ${epoch}; nothing written`); return counts; }
	const found = newestCompleteSummary(path.join(o.evalDir, "results"), o.model, epoch, o.pv, o.scorer);
	if (!found) { counts.stopped = "no complete baseline block"; log("lab: no complete baseline block of the live model in this epoch yet; nothing written"); return counts; }

	// The cases. OPEN only for the lab model's input (the seed cases and cases/open, restricted to the manifest's open entries); the
	// breadth rule counts every manifest triage case, sealed ones included, as a number only.
	const listed = new Map(manifest.cases.map((k) => [k.id, k.sealed]));
	const sealed = new Set([...listed].filter(([, s]) => s).map(([id]) => id));
	let openCases: Case[], sealedCases: Case[];
	try {
		openCases = [...loadCases(o.seedDir), ...loadCases(path.join(o.evalDir, "cases", "open"))].filter((c) => listed.get(c.id) === false);
		sealedCases = loadCases(path.join(o.evalDir, "cases", "sealed")).filter((c) => listed.get(c.id) === true);
	} catch { counts.stopped = "a case file cannot be read"; log("lab: a case file cannot be read; nothing written"); return counts; }
	let labels: Map<string, Label>;
	try { labels = new Map([...loadLabels(path.join(o.seedDir, "labels", "labels.json")), ...loadLabels(path.join(o.evalDir, LABELS_FILE))]); }
	catch { counts.stopped = "a labels file cannot be read"; log("lab: a labels file cannot be read; nothing written"); return counts; }
	const spot = readSpotChecks(path.join(o.evalDir, SPOT_FILE));
	const reviewed = new Map([...labels].filter(([, l]) => countsAsReviewed(l, spot)));
	const lines = readResults(path.join(o.evalDir, "results", `${found.base}.jsonl`)); // the OPEN results file only
	const failures = pickFailures(lines, openCases, sealed, reviewed, LAB_MAX, { runs: blockRuns(found.s.block, found.s.runs),
		exclude: recentOrigins(o.evalDir, o.night, { model: o.model, pv: o.pv, scorer: o.scorer, epoch }),
		combo: { model: o.model, pv: o.pv, epoch, scorer: o.scorer, settings: settingsKey(found.s.settings) } });
	counts.picked = failures.length;
	if (!failures.length) { log(`lab: no new failure to write from (block ${found.s.block}); nothing written`); return counts; }
	const breadth = [...openCases, ...sealedCases].filter((c) => c.kind === "triage");
	// Without clef no candidate could pass the injection screen: the lab model is not asked at all, and nothing is written (so no
	// failure is used up on a night that could not have produced a candidate).
	if (!o.clef) { counts.stopped = "no clef to screen candidates"; log("lab: no clef model or token to screen candidates; the lab model was not asked"); return counts; }

	// Write one candidate per failure, the lab model asked only while the agent is idle and before the deadline.
	const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const waitIdle = async (): Promise<string | null> => {
		const t0 = Date.now();
		for (;;) {
			if (o.stop?.()) return "stopped";
			if (o.deadline && o.now().getTime() >= o.deadline.getTime()) return "the deadline (07:20)";
			let busy = true;
			try { busy = await o.isBusy(); } catch { busy = true; }
			if (!busy) return null;
			if (Date.now() - t0 >= (o.busyMaxMs ?? LAB_BUSY_MAX_MS)) return "the agent busy too long";
			await sleep(o.busyStepMs ?? BUSY_STEP_MS);
		}
	};
	type Draft = { f: Failure; cand: Omit<LabCandidate, "id"> };
	const made: Draft[] = [];
	const pv = labPromptVersion();
	try {
		for (const f of failures) {
			const why = await waitIdle();
			if (why) { counts.stopped = why; log(`lab: stopped before a candidate: ${why}; the rest wait`); break; }
			// The agent's busy flag is read while the call runs: an owner or triage submission arriving aborts it (the live model
			// comes first), and the night's lab work stops there without using up the failure.
			const ac = new AbortController();
			let polling = false;
			// Ruling F1: a stop (TERM) also ends the call in hand, so the candidates already made are written inside the grace.
			let stopHit = false;
			const poll = setInterval(async () => {
				if (polling || ac.signal.aborted) return;
				if (o.stop?.()) { stopHit = true; ac.abort(); return; }
				polling = true;
				try { if (await o.isBusy()) ac.abort(); } catch { ac.abort(); } finally { polling = false; }
			}, o.busyPollMs ?? 5_000);
			let raw: string | null;
			try { raw = await o.llm.write(o.labModel, LAB_INSTRUCTIONS, labPrompt(labInputOf(f)), ac.signal); } finally { clearInterval(poll); }
			if (stopHit || (ac.signal.aborted && o.stop?.())) { counts.stopped = "stopped"; log("lab: stopped during a lab model call; it was ended and the rest wait"); break; }
			if (ac.signal.aborted) { counts.stopped = "the agent became busy"; log("lab: the agent became busy during a lab model call; it was ended and the rest wait"); break; }
			const base = { version: 1 as const, night: o.night, at: o.now().toISOString(), liveModel: o.model, labModel: o.labModel, labPrompt: pv, originCase: f.case.id,
				promptVersion: o.pv, scorer: o.scorer, epoch };
			const w = parseWritten(raw);
			if (!w) { made.push({ f, cand: { ...base, status: "dropped", why: raw === null ? "the lab model gave no answer" : "the answer is not one JSON object with the five fields", ...(raw ? { raw: raw.slice(0, RAW_KEEP) } : {}) } }); continue; }
			const alerts = o.alertsOf(f.case);
			const origin = originOf(f.case, alerts);
			const chk = checkWritten(w, f.case, breadth, o.fits);
			if (!chk.ok) { made.push({ f, cand: { ...base, status: "dropped", why: chk.why, content: contentOfWritten(w), ...(chk.breadth ? { breadth: chk.breadth } : {}) } }); continue; }
			made.push({ f, cand: { ...base, status: "valid", content: chk.content, hash: candidateHash(chk.content), origin, evidence: { alerts: origin.alerts, plans: [] }, breadth: chk.breadth } });
		}
	} finally { await o.llm.unload(o.labModel); }

	// clef's injection screen over the valid ones (one burst, only while the agent is idle: clef's own busy check before every
	// call), unloaded after. Not screened (null) is not passed.
	const valid = made.filter((d) => d.cand.status === "valid");
	if (valid.length) {
		// Ruling F1: once a stop is seen (before or during the screen) the screen gets LAB_STOP_SCREEN_MS more; what it did not
		// reach by then stays unscreened (dropped "not screened", an infrastructure drop retried on a later night).
		const asked = screen(valid.map((d, i) => ({ id: `q${i}`, content: d.cand.content! })), o.clef);
		const stopMs = o.stopScreenMs ?? LAB_STOP_SCREEN_MS;
		let watch: ReturnType<typeof setInterval> | undefined, bound: ReturnType<typeof setTimeout> | undefined;
		const cut = new Promise<Map<string, number | null>>((r) => {
			const arm = () => { if (watch) clearInterval(watch); bound = setTimeout(() => r(new Map()), stopMs); };
			if (o.stop?.()) arm();
			else watch = setInterval(() => { if (o.stop?.()) arm(); }, 250);
		});
		let scores: Map<string, number | null>;
		try { scores = await Promise.race([asked, cut]); } finally { if (watch) clearInterval(watch); if (bound) clearTimeout(bound); }
		valid.forEach((d, i) => {
			const p = scores.get(`q${i}`) ?? null;
			d.cand.injection = p;
			if (p === null) { d.cand.status = "dropped"; d.cand.why = "not screened: clef gave no injection score"; }
			else if (p >= LAB_INJECTION_FLAG) { d.cand.status = "dropped"; d.cand.why = `flagged by clef's injection screen (${p.toFixed(2)})`; }
		});
	}

	// Files: each candidate (valid or dropped), then done.json LAST (a trial step reads a night only once it is there).
	if (made.length) {
		const dir = labNightDir(o.evalDir, o.night);
		dir700(labDir(o.evalDir)); dir700(dir);
		let n = nextCandidateNumber(o.evalDir);
		for (const d of made) {
			const id = `c${n++}`;
			const cand: LabCandidate = { ...d.cand, id } as LabCandidate;
			let text = JSON.stringify(cand, null, 2) + "\n";
			if (Buffer.byteLength(text) > LAB_FILE_MAX_BYTES) { // only a huge raw answer can get here: keep less of it
				const c2 = { ...cand, raw: (cand.raw ?? "").slice(0, 1000) };
				text = JSON.stringify(c2, null, 2) + "\n";
			}
			writeAtomic600(path.join(dir, `${id}.json`), text);
			counts.written++;
			if (cand.status === "valid") counts.valid++; else drop(cand.why ?? "dropped");
			log(`lab: ${id} ${cand.status}${cand.status === "valid" ? "" : ` (${cand.why?.split(":")[0]})`}`);
		}
	}
	if (counts.stopped && !made.length) return counts;
	dir700(labDir(o.evalDir));
	const dir = labNightDir(o.evalDir, o.night);
	dir700(dir);
	// Ruling F1: done.json says whether the night's lab work ran to its end ("complete") or was stopped or cut ("stopped": the
	// TERM, the deadline, the agent busy); either way the candidates written above are the night's and the trial step reads them
	// (its readers key on done.json being there, never on the status).
	writeAtomic600(path.join(dir, LAB_DONE_FILE), JSON.stringify({ version: 1, night: o.night, at: o.now().toISOString(), status: counts.stopped ? "stopped" : "complete", ...counts }) + "\n");
	return counts;
}

// ---- command line ----------------------------------------------------------------------------------------------------------

if (import.meta.main) {
	const a = process.argv.slice(2);
	const get = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
	// RSI R1 final review (ruling F6): `lab.ts --unload <model> [--unload <model>]`: the nightly's best-effort unload after the join
	// (the lab model and clef). Names checked like --lab-model; the LLM token from the environment; one "lab:" line; always exit 0.
	if (a[0] === "--unload") {
		const UNAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
		const models = a.flatMap((x, i) => (x === "--unload" && a[i + 1] !== undefined ? [a[i + 1]] : [])).filter((m) => UNAME.test(m) && !m.includes(".."));
		const token = process.env.AGENT_LLM_TOKEN ?? "";
		if (!token || !models.length) { say("lab: unload skipped (no LLM token or no model name)"); process.exit(0); }
		const ok = await unloadModels(models, { url: process.env.EVAL_LLM_URL ?? "http://127.0.0.1:11435/v1", token });
		say(`lab: unload asked for ${models.length} model(s), ${ok} answered`);
		process.exit(0);
	}
	const evalDir = get("--eval-dir") ?? path.join(os.homedir(), ".local", "share", "vmh000-xcpng", "eval");
	const night = get("--night") ?? "", model = get("--model") ?? "", labModel = get("--lab-model") ?? "";
	// llm/model-digest.py's own name rule (NAME_RE), and never "..".
	const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
	if (!isNight(night) || !NAME.test(model) || !NAME.test(labModel) || model.includes("..") || labModel.includes("..")) {
		say("lab: bad arguments (--night, --model and --lab-model are required); nothing written");
		process.exit(64);
	}
	let deadline: Date | null = null;
	try { deadline = untilDeadline(new Date(), get("--until") ?? "07:20"); } catch { say("lab: --until needs a time such as 07:20"); process.exit(64); }
	const llmToken = process.env.AGENT_LLM_TOKEN ?? "", apiToken = process.env.AGENT_API_TOKEN ?? "";
	if (!llmToken || !apiToken) { say("lab: no LLM or agent token in the environment; nothing written"); console.log(JSON.stringify({ night, picked: 0, written: 0, valid: 0, dropped: 0, reasons: {}, off: "no LLM or agent token" })); process.exit(0); }
	let stopping = false;
	const llm = labLlm({ url: process.env.EVAL_LLM_URL ?? "http://127.0.0.1:11435/v1", token: llmToken });
	const clef = clefFromEnv();
	// TERM (the nightly's cut at 07:20, or its own TERM). Ruling F1: cooperative. The flag ends the lab model call in hand and
	// stops before the next; runLab then screens what it finished (bounded), writes those candidates and done.json with status
	// "stopped", unloads both models, and the main path below prints the counts and exits 143. If that has not happened within
	// LAB_TERM_HARD_MS (inside the nightly's 30 s grace before KILL), both models are unloaded here and the program exits 143.
	const unloadBoth = () => Promise.allSettled([llm.unload(labModel), clef?.unload() ?? Promise.resolve()]);
	const onTerm = () => {
		if (stopping) return;
		stopping = true;
		say("lab: TERM received; writing what is finished, unloading and stopping");
		const hard = setTimeout(async () => { say("lab: stop took too long; unloading and exiting"); await unloadBoth(); process.exit(143); }, LAB_TERM_HARD_MS);
		hard.unref?.();
	};
	process.on("SIGTERM", onTerm);
	process.on("SIGINT", onTerm);
	try {
		const { matchFits, caseWorldFor } = await import("./trials.ts");
		const { parseTriagePrompt, promptVersion } = await import("./replay.ts");
		const { SCORER_VERSION } = await import("./run.ts");
		const worldDir = path.join(evalDir, "world");
		// Each world is loaded once. `sealed: true` for every case: the breadth rule loads sealed cases' worlds too, and a world that
		// does not fit its case is then said in ONE generic line that names no case (the nightly withholds non-"lab" lines anyway).
		const worlds = new Map<string, any>();
		const worldOf = (c: Case) => { if (!worlds.has(c.id)) worlds.set(c.id, caseWorldFor(c, worldDir, true).world); return worlds.get(c.id); };
		const fits = (content: MemoryContent, c: Case) => matchFits(content, c, worldOf(c));
		const alertsOf = (c: Case) => (c.kind === "triage" ? (parseTriagePrompt(c.prompt)?.alerts ?? []).map((x) => x.text) : []);
		const r = await runLab({ evalDir, night, model, pv: promptVersion(), scorer: SCORER_VERSION, labModel, now: () => new Date(), deadline, llm, clef, isBusy: () => agentBusy(process.env.AGENT_URL ?? "http://localhost:8470", apiToken),
			fits, alertsOf, seedDir: path.join(import.meta.dirname, "seed"), stop: () => stopping });
		console.log(JSON.stringify(r));
		if (stopping) { await unloadBoth(); process.exit(143); }
		process.exit(0);
	} catch (e: any) {
		// The detail goes to the eval folder (a module's message could quote a case); the job log gets fixed words.
		try { dir700(labDir(evalDir)); writeAtomic600(path.join(labDir(evalDir), "last-error.txt"), `${new Date().toISOString()} ${oneLineText(e?.message ?? e).slice(0, 2000)}\n`); } catch { /* the fixed line still goes out */ }
		// Ruling F6: both models (clef's unload is its own best effort; it sends nothing when clef was never asked).
		try { await unloadBoth(); } catch { /* best effort */ }
		say("lab: failed (the detail is in eval/lab/last-error.txt)");
		if (stopping) process.exit(143);
		process.exit(1);
	}
}
