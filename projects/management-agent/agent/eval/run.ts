// run.ts: the behaviour-regression harness's runner (Wave 1.4 Task 3). Replays recorded cases against a candidate
// model through the REAL agent stack (pi-durable Harness, pi-ai OpenAI-completions API, the agent's INSTRUCTIONS and
// maxTurns, the shared triage prompt, the live compaction policy) with replay tools that answer only from the case, and
// scores each answer.
//
// Usage: node agent/eval/run.ts --cases <dir> [--cases <dir>]... --labels <file> [--labels <file>]... --model <id> --out <dir>
//                               [--only id,id] [--resume] [--max N] [--memory <entries.jsonl copy>]
//                               [--world <dir>] [--log <LOG.md>] [--metrics <metrics.db>]
//                               [--runs N] [--sealed] [--fresh] [--until HH:MM] [--epoch YYYY-MM-DD] [--eval-dir <dir>] [--spot-checks <file>]
//                               [--trial <trial.json>] [--loo <loo.json>]
//   (normally through run.sh, which loads SITE_*, model.conf's settings and the two tokens into this process's
//   environment only, and always adds the tracked seed cases and their labels)
//   --cases and --labels may be given more than once: the folders' cases are merged (a case id found twice is an error,
//   nothing runs) and the labels files are merged in order (a later file wins for an id). Every folder and file named
//   must exist.
// Env:   EVAL_LLM_URL     the model endpoint (default http://127.0.0.1:11435/v1, the agent LLM's token proxy)
//        AGENT_LLM_TOKEN  the proxy's token, sent as the OpenAI API key (never printed)
//        AGENT_URL        the agent (default http://localhost:8470); AGENT_API_TOKEN its bearer token, as cli.ts sends it
//        SITE_*           for INSTRUCTIONS (site.ts refuses to load without them)
//        MODEL_CONTEXT, MODEL_MAX_TOKENS, COMPACT_RESERVE, COMPACT_BACKGROUND, COMPACT_KEEP_RECENT: as the live agent
//                         gets them from model.conf through compose.yaml (run.sh maps them the same way); compaction is
//                         resolved by src/compaction.ts exactly as main.ts does, and an invalid combination stops the run
//        EVAL_UNTIL_NOW  tests only: the instant (epoch ms) --until HH:MM counts from, so a test can have a deadline already past
//        EVAL_UNTIL_AT   tests only, --trial only (RSI R1 ruling T4d): the deadline itself (epoch ms), so a test can place it
//                        between the two variants of a pair; ignored without --until or without --trial
//        EVAL_BUSY_STEP_MS (default 30000), EVAL_BUSY_MAX_MS (default 2 h; then exit 5), EVAL_BUSY_POLL_MS (default
//        5000: how often a running case asks whether the agent became busy) and EVAL_CASE_LIMIT_MS (default 480000):
//        the defaults are the live values, the overrides are for the tests
//
// Output (RSI R0, results.ts): one JSON line per (case, run) in <out>/<modelFileKey(model)>__<promptVersion>__e<epoch>.jsonl,
// appended as each ends (an interrupted run loses at most the case in hand; Review Focus 5). A line carries `run`, `epoch`,
// `class` (world | tape), `sealed`, `calls` (every call with its source), `floors`, `ungroundedMeasures`, `assertive` and the
// case's `clef` score when its metadata has one. Lines of SEALED cases (--sealed adds <eval dir>/cases/sealed) go to
// <out>/sealed/<same file name> and never appear in an open file or summary.
// Each line also says what it was scored under: caseHash (the case's content), labelHash (the label used), settings
// (context, longest reply, compaction) and prompt ("rendered": a triage case re-rendered through today's triagePrompt;
// "recorded": the recorded text, for owner cases and triage prompts that do not parse); a rendered triage line also says
// which context block it got (context "recorded": the one in the recording; "placeholder": REPLAY_CONTEXT, every section
// "unavailable (replay)", for recordings made before the block existed). Triage cases run with 8 turns, as live. A line counts as CURRENT only
// when model, prompt version, epoch, caseHash, labelHash, class, settings and the scorer version (SCORER_VERSION) all match
// today's (results.ts isCurrent). So a corrected label or case, a changed model.conf, or a case that has since gained a world
// snapshot (class tape -> world) runs again instead of keeping a stale score.
// Lines only accumulate: nothing is dropped. A BLOCK is --runs N consecutive run indices (default 1; the nightly job uses 5):
// the runner works on the first block that still lacks a (case, run), else starts the next (night 1 fills runs 1-5, night 2 runs
// 6-10, a block cut short by --until is finished first; the nightly `--runs 5 --sealed --until 07:30 --resume` never finds
// nothing to do). --resume and a plain run plan the same way. --only and --max narrow what runs (--max counts (case, run)
// pairs, run-major). --fresh (a hand run) instead drops the lines of the cases about to run for this model, prompt version and
// epoch and runs block 1 of them again: the quick `--only x` rerun that replaces x's results while every other case's lines stay.
// --until HH:MM (24-hour, local) stops cleanly before the next case once that time has passed (exit 6, no summary written; the
// stored one stays). The STORED summary (`.summary.json`, what the gate reads) always describes the newest COMPLETE block: it is
// never deleted at start, only replaced by a newer complete block, and a complete block of fewer runs never replaces one of more.
// Incomplete or displaced figures go to `.progress.json`. It is a Summary v2 of the block
// (results.ts): complete only when every case ran every run of the block, figures over the cases that count as reviewed
// (review.ts, computed now from the labels and <eval dir>/spot-checks.jsonl), open and sealed apart, by class, with the
// floors, the calls per source and the noise between blocks. --epoch defaults to the active epoch (epoch.ts); when
// <eval dir>/epochs/<epoch>.json exists only the cases it lists run.
//
// --memory <copy of the broker's memory/entries.jsonl> (roadmap 3.3, Task 6): each case runs TWICE, once with its context
// block's CONFIRMED MEMORY section reading "none matching" (variant "without") and once with the entries that were current at
// the case's recorded time (its newest alert) and match its alerts (variant "with"; memory-asof.ts). A case whose two prompts
// come out identical (nothing matched, or an owner case) runs once and counts in both. Lines go to <base>.memory.jsonl and the
// summary to <base>.memory-summary.json (its own name, so the gate, which reads *.summary.json, never mistakes it for the
// ordinary baseline) with `with_memory` and `without_memory` pass counts; a line is current only for the same memory copy
// (memoryHash). The copy is verified (hash chain) first: a broken one stops the run (exit 65). Never the live file.
//
// --trial <trial.json> (RSI R1 Task 3, design 2026-12-15-rsi-r1-lesson-trials sections 1-3): one LESSON TRIAL. The file
// (TrialSpec below, written by the nightly's trial step) names the night, a verified copy of the broker's entries.jsonl, the
// lesson (trials.ts Lesson, its hash recomputed here: a lesson edited since it was queued is refused) and the trial cases (at
// most 8 ids, chosen by trials.ts trialCases). Each case runs in two variants that differ in the CONFIRMED MEMORY section alone
// (trials.ts trialPrompts: "with" and "without" the lesson), --runs times each (default 5), run-major, both variants of a
// (case, run) pair together; --until is checked before each pair. A case whose two prompts come out identical measures nothing
// and is left out (counted). Lines carry `trial` (the lesson id), `variant`, `lessonHash` and `night`, and go to
// <out>/runs/<night>/<lesson id>.jsonl, sealed cases' lines to <out>/runs/<night>/sealed/<lesson id>.jsonl (the nightly passes
// --out <eval dir>/trials); never into the baseline's or a memory run's files. Both are emptied at start: a night's verdict uses
// only that invocation's runs. Only when every pair was scored (no cut, no failed or aborted run) is the marker
// <out>/runs/<night>/<lesson id>.complete.json written, LAST, with the night's verdict (trials.ts verdictOf, seeded by seed.ts
// seedOf(lesson id + "|" + night)): open figures, the sealed aggregate as a word and a count, floor kinds; no case id of a sealed
// case. A cut or failed trial leaves no marker. --trial refuses --memory, --resume, --fresh, --only and --max; it lifts
// --memory's refusal of --sealed (sealed lines go to the trial's own sealed file). memory_search reads the copy WITHOUT the
// lesson's chain in both variants, so no tool call can show the lesson in the variant that hides it.
//
// --trial with a VARIANTS spec (RSI R1 Task 9, experiment E2; the spec's `variants: { dir }`, written by trials-night.ts queue):
// the trial's cases are CASE VARIANTS (eval/variants.ts), loaded ONLY in this mode and ONLY from <dir>/cases, <dir>/labels.json and
// <dir>/world (the nightly's <eval>/variants/<night>), after the epoch filter (they are never in a manifest). Every listed id must
// be a variant id (v-<12 hex>-<n>) and no variant id may collide with a loaded real case; a variants spec never lists a real
// case and an ordinary spec never lists a variant. Each variant's source (meta.variant.of) must be a loaded, OPEN (never sealed)
// case that counts as reviewed, checked here again. The origin rule is NOT applied to variant cases (trials.ts
// variantTrialCases: a variant of the lesson's origin is a different story and is wanted); it still applies to every real case.
// A shifted variant's as-of answers are read at the ORIGINAL time and shifted forward, and its memory section is rendered from
// entries shifted by the same amount (variants.ts rewriteAsOf, shiftEntries); a renamed variant's as-of answers get its swap. Lines and the marker go to <dir>/runs/<lesson
// id>.jsonl and <dir>/runs/<lesson id>.complete.json (never the real trial's files of the same night); the marker carries
// `variants: true` and `sources` (how many real cases the variants came from).
//
// --loo <loo.json> (RSI R1 Task 13, experiment E5, coordinator's rulings T13b and T13c): the weekly LEAVE-ONE-OUT. The file
// (loo-arms.ts LooSpec, written by eval/loo.ts) names the night, a verified copy of the broker's entries.jsonl, the participating
// confirmed entries (each hash recomputed) and at most 8 open cases with 2 to 5 participants each. Each case runs every ARM of
// loo-arms.ts (the full as-of memory ONCE, each single removal, each pair removed together), --runs times each (default 5): per
// case the full arm and the single removals first, run-major, then the pair arms, run-major; cases in the file's order (newest
// first). --until is checked before every run; a cut leaves later arms unfinished (exit 6), and what finished stays on disk (the
// planner judges only pairs whose every arm finished). Every arm differs in the CONFIRMED MEMORY section alone; memory_search reads
// the copy without all the case's participants in every arm. Each participant must take part on its case (loo-arms.ts takesPart:
// shown in the full memory, removable, never an origin case) and each case must count as reviewed and be loaded; sealed cases are
// never used (--loo refuses --sealed). Lines (one per run: `loo: true`, `arm`, `removed`, `night`, `memoryHash` beside the usual
// score fields) go to <out>/runs/<night>/loo.jsonl, emptied at start; <out>/runs/<night>/loo.complete.json is written LAST, only
// when every arm of every case was scored. A failed or aborted run stops the run (exit 2). --loo refuses --trial, --memory, --resume,
// --fresh, --only, --max and --sealed. loo-arms.ts and this mode are not part of SCORER_VERSION: scoring is score() as everywhere.
//
// Never competes with the owner: before each case it asks the agent's GET /api/status and waits in 30 s steps while
// `busy` is true; while a case runs it asks again every 5 s, and when the agent becomes busy (an owner question or a
// triage arrived) the case is aborted at once (a line with `aborted: "busy"`, never scored or counted; the run ends
// without a summary and exit 2, so --resume runs it again). A status that is not HTTP 200 with a boolean `busy` (agent
// down, or older than the busy flag) stops the run before a case, and aborts the case in hand (`aborted: "status"`):
// it is never read as idle. Inputs (cases, labels, settings) and the first status are checked before an earlier run's
// results or summary are touched.
// Limit: `busy` covers submissions only, not the duties' own model calls (log sweep, judge); see the README on the
// shared model slot.
//
// Outcomes: a finished answer is scored; the turn limit (12, as live) and the 8-minute case limit are behaviours and
// score as fails (verdictGot "none", with a note); any other failure (the proxy refusing the token, the model
// unreachable, a provider error) is not the model's behaviour: no line is written, the run goes on with the next case
// and ends with exit code 2 and no summary, so a rerun with --resume tries those cases again.
//
// RSI R0 (world replay, spec section 2): a case that names a world id (Case.world) and whose snapshot
// <world dir>/<id>.json.gz loads (--world, default ~/.local/share/vmh000-xcpng/eval/world) is class "world": calls the tape does
// not answer are answered from it through the real tools; any other case is class "tape". Calls neither answers go to the as-of
// readers at the case's time (replay.ts caseAt; a case with no time gets none): LOG.md (--log, default this repository's
// projects/xcpng-migration/LOG.md), metrics.db opened read-only (--metrics, default ~/.local/share/vmh000-xcpng/metrics.db) and
// the --memory copy when given. A missing file switches its reader off with one line. Each result line carries `class` and
// `sources` (calls per source: tape, world, asof, asof-rollup, stub, code, none); the summary sums them and counts the classes.
// Explain cases (kind "explain") run with the explain engine's turn limit (explain-wire.ts EXPLAIN_MAX_TURNS).
//
// Limits: replay offers the read tools of createSkills plus sandbox_list (a plain-data definition, replay.ts), and for
// triage cases the memory_draft stand-in; the write tools and sandbox_exec are not installed. A call to a tool that is not installed is refused by the harness
// ("Tool <name> is not available") and counts in `calls` and `unmatched`, read back from the transcript. Case data,
// answers and tool results are data: written as JSON, never executed or rendered.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { AssistantEntry, createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { defaultLabel, loadCases, loadLabels, type Case, type Label } from "./cases.ts";
import { score, type ScoreV2 } from "./score.ts";
import { loadMemoryCopy, memoryHashOf } from "./memory-asof.ts";
import { MEMORY_NONE } from "../src/memory-view.ts";
// The file-name rule and the settings key are the gate's own (gate.ts runs its command line only when started
// directly: importing it has no side effects).
import { modelFileKey, settingsKey, type RunSettings } from "./gate.ts";
// RSI R0 Task 6: result files, blocks and Summary v2 live in results.ts; epochs in epoch.ts; the reviewed rule in review.ts.
import { ensureDir700, isCurrent, planBlock, readResults, resultPaths, setHash, summariseBlock, write600, type Today } from "./results.ts";
import { activeEpoch, readEpoch, untilDeadline } from "./epoch.ts";
import { countsAsReviewed, readSpotChecks } from "./review.ts";
import { caseAt, memoryLinesOfCase, promptFor, promptVersion, replayTools, SANDBOX_LIST_DEF, type CallRecord, type CallSource, type ToolDef } from "./replay.ts";
import { loadCaseWorld, worldVmNames } from "./world-replay.ts";
// RSI R0 Task 7: the hash and VM-name helpers moved to case-facts.ts (no site configuration needed to load them), re-exported here.
import { caseHash, labelHash, vmNamesOf } from "./case-facts.ts";
export { caseHash, labelHash, vmNamesOf };
import { asOfReaders, type AsOfReaders } from "./asof.ts";
import { EXPLAIN_MAX_TURNS } from "../src/explain-wire.ts";
import type { WorldSnapshot } from "../src/world.ts";
import type { MemoryEntry } from "../../broker/memory.ts";
import { createSkills, INSTRUCTIONS } from "../src/skills.ts";
// RSI R1 Task 3: the lesson-trial engine and its seed.
import { caseWorldFor, isOriginCase, lessonHash, trialPrompts, verdictOf, TRIAL_CASE_MAX, TRIAL_RUNS, type Lesson, type LessonKind, type PairedRuns } from "./trials.ts";
import { seedOf } from "./seed.ts";
// RSI R1 Task 13 (E5): the leave-one-out's arms and its file.
import { caseArms, readLooSpec, takesPart, type LooSpec } from "./loo-arms.ts";
// RSI R1 Task 9 (E2): case variants (pure helpers; no file is read at import).
import { isVariantId, rewriteAsOf, shiftEntries, swapText, variantMetaOf } from "./variants.ts";
import { resolveCompaction, type CompactionPolicy } from "../src/compaction.ts";

const context = BACKGROUND_CONTEXT;
const MAX_TURNS = 12; // as the live agent (main.ts AGENT)
const TRIAGE_MAX_TURNS = 8; // as a live per-incident triage conversation (main.ts INCIDENT_AGENT, Wave 1.3 task 3b)
const ANSWER_LIMIT = 4000;

/** One line on stderr, control characters replaced (case ids and errors may carry anything). */
const say = (m: string) => process.stderr.write(m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ") + "\n");

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The scorer version: 12 hex digits over the source of score.ts, replay.ts and memory-asof.ts (what decides a line's score
 *  and what the model was served; memory-asof.ts decides which memory entries a with_memory case is served, final fix wave M9).
 *  A change to any of them makes every earlier line stale for --resume and the summary, so a run never mixes scores from two
 *  scorer versions; the summary carries it and the gate compares it like the settings. */
// RSI R0: world-replay.ts and asof.ts decide what a replayed call is served, so they are part of it too.
// RSI R1 (controller's ruling T2e): broker/memory.ts too, whose currentOf (suspensions) and globMatch the as-of view uses.
export const SCORER_VERSION = sha(["./score.ts", "./replay.ts", "./memory-asof.ts", "./world-replay.ts", "./asof.ts", "./stats.ts", "../../broker/memory.ts"].map((f) => fs.readFileSync(new URL(f, import.meta.url), "utf8")).join("\0")).slice(0, 12);

/** Re-exported for the tests and callers that knew it here (results.ts holds it). */
export { setHash };

type Args = { cases: string[]; labels: string[]; model: string; out: string; only?: Set<string>; resume: boolean; max?: number; memory?: string; world: string; log: string; metrics: string;
	runs: number; sealed: boolean; fresh: boolean; until?: string; epoch?: string; evalDir: string; spotChecks?: string; trial?: string; runsGiven?: boolean; loo?: string };
/** The defaults of --world, --log and --metrics (RSI R0): the Mac's eval world folder, this repository's LOG.md, the live
 *  metrics store (opened READ-ONLY by asof.ts; never written). */
const STATE = path.join(os.homedir(), ".local/share/vmh000-xcpng");
export const DEFAULT_WORLD_DIR = path.join(STATE, "eval/world");
export const DEFAULT_LOG_FILE = new URL("../../../xcpng-migration/LOG.md", import.meta.url).pathname;
export const DEFAULT_METRICS_FILE = path.join(STATE, "metrics.db");
/** The eval folder (cases/open, cases/sealed, epochs/, spot-checks.jsonl): --eval-dir, for tests and a second copy. */
export const DEFAULT_EVAL_DIR = path.join(STATE, "eval");
function parseArgs(argv: string[]): Args {
	const a: any = { resume: false, cases: [], labels: [], world: DEFAULT_WORLD_DIR, log: DEFAULT_LOG_FILE, metrics: DEFAULT_METRICS_FILE, runs: 1, sealed: false, fresh: false, evalDir: DEFAULT_EVAL_DIR };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
		if (k === "--cases") a.cases.push(next());
		else if (k === "--labels") a.labels.push(next());
		else if (k === "--model") a.model = next();
		else if (k === "--out") a.out = next();
		else if (k === "--only") a.only = new Set(next().split(",").map((s) => s.trim()).filter(Boolean));
		else if (k === "--resume") a.resume = true;
		else if (k === "--memory") a.memory = next();
		else if (k === "--world") a.world = next();
		else if (k === "--log") a.log = next();
		else if (k === "--metrics") a.metrics = next();
		else if (k === "--sealed") a.sealed = true;
		else if (k === "--fresh") a.fresh = true;
		else if (k === "--until") { a.until = next(); untilDeadline(new Date(), a.until); } // validated now, used later
		else if (k === "--epoch") { a.epoch = next(); if (!/^\d{4}-\d{2}-\d{2}$/.test(a.epoch)) throw new Error("--epoch needs a date such as 2026-12-14"); }
		else if (k === "--eval-dir") a.evalDir = next();
		else if (k === "--spot-checks") a.spotChecks = next();
		else if (k === "--trial") a.trial = next();
		else if (k === "--loo") a.loo = next();
		else if (k === "--runs") { const n = Number(next()); if (!Number.isSafeInteger(n) || n < 1 || n > 50) throw new Error("--runs needs a whole number from 1 to 50"); a.runs = n; a.runsGiven = true; }
		else if (k === "--max") { const n = Number(next()); if (!Number.isSafeInteger(n) || n < 1) throw new Error("--max needs a whole number of 1 or more"); a.max = n; }
		else throw new Error(`unknown argument ${k}`);
	}
	if (!a.cases.length) throw new Error("--cases is required");
	if (!a.labels.length) throw new Error("--labels is required");
	if (a.fresh && a.resume) throw new Error("--fresh and --resume cannot be combined");
	// RSI R1 Task 3: a trial is always fresh and covers exactly the cases its file names.
	if (a.trial !== undefined) for (const [on, flag] of [[a.memory !== undefined, "--memory"], [a.resume, "--resume"], [a.fresh, "--fresh"], [a.only !== undefined, "--only"], [a.max !== undefined, "--max"]] as const) if (on) throw new Error(`--trial and ${flag} cannot be combined`);
	if (a.trial !== undefined && !a.runsGiven) a.runs = TRIAL_RUNS;
	// RSI R1 Task 13: a leave-one-out is always fresh, open cases only, the cases its file names.
	if (a.loo !== undefined) for (const [on, flag] of [[a.trial !== undefined, "--trial"], [a.memory !== undefined, "--memory"], [a.resume, "--resume"], [a.fresh, "--fresh"], [a.only !== undefined, "--only"], [a.max !== undefined, "--max"], [a.sealed, "--sealed"]] as const) if (on) throw new Error(`--loo and ${flag} cannot be combined`);
	if (a.loo !== undefined && !a.runsGiven) a.runs = TRIAL_RUNS;
	for (const k of ["model", "out"]) if (!a[k]) throw new Error(`--${k} is required`);
	return a as Args;
}

/** Every case of every folder, in the order given (each folder sorted by file name). A folder that does not exist, or
 *  a case id found twice (in one folder or across folders), is an error: nothing may run on an ambiguous case set. */
export function loadCaseSet(dirs: string[]): Case[] {
	const out: Case[] = [];
	const from = new Map<string, string>();
	for (const dir of dirs) {
		if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`no cases folder ${dir}`);
		for (const c of loadCases(dir)) {
			if (from.has(c.id)) throw new Error(`duplicate case id ${c.id} (case ids must be unique): in ${from.get(c.id)} and in ${dir}`);
			from.set(c.id, dir);
			out.push(c);
		}
	}
	return out;
}

/** The labels files merged in order: a later file wins for an id. A file that does not exist is an error (a typo must
 *  not quietly turn reviewed cases into unreviewed defaults). */
export function loadLabelSet(files: string[]): Map<string, Label> {
	const out = new Map<string, Label>();
	for (const f of files) {
		if (!fs.existsSync(f)) throw new Error(`no labels file ${f}`);
		for (const [id, l] of loadLabels(f)) out.set(id, l);
	}
	return out;
}

const envInt = (name: string, dflt: number, min: number) => { const n = Number(process.env[name] ?? dflt); return Number.isFinite(n) && n >= min ? Math.floor(n) : dflt; };

/** The busy wait gave up: the agent stayed busy longer than the limit (a submission stuck in `placed` would otherwise
 *  hold the runner for ever). */
class BusyTooLong extends Error {}
/** RSI R1 ruling T4d: the trial's --until deadline was reached while waiting for an idle agent (a cut, exit 6). */
class DeadlineReached extends Error {}

/** One status read: the boolean `busy`, or a plain Error when the answer is not HTTP 200 with a boolean `busy`. */
async function readBusy(agentUrl: string, token: string): Promise<boolean> {
	let busy: unknown;
	try {
		const r = await fetch(`${agentUrl}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
		busy = ((await r.json()) as any)?.busy;
	} catch (e: any) {
		throw new Error(`agent status unavailable (${String(e?.message ?? e).slice(0, 80)}); not running while the agent may be busy`);
	}
	if (typeof busy !== "boolean") throw new Error("agent status has no busy flag (the agent predates it: deploy it first); not running while the agent may be busy");
	return busy;
}

/** Ask the agent whether a submission is queued or placed anywhere; wait in steps while it is, at most `maxMs`.
 *  Throws BusyTooLong past the limit, and a plain Error when the status cannot be read (readBusy). */
async function waitIdle(agentUrl: string, token: string, stepMs: number, maxMs: number, deadlineMs?: number): Promise<void> {
	let said = false;
	const t0 = Date.now();
	for (;;) {
		if (!(await readBusy(agentUrl, token))) return;
		// RSI R1 ruling T4d (only the trial path passes its --until deadline): never wait past it; reaching it while busy is a cut.
		if (deadlineMs !== undefined && Date.now() >= deadlineMs) throw new DeadlineReached("the --until deadline came while the agent was busy");
		if (Date.now() - t0 >= maxMs) throw new BusyTooLong(`the agent stayed busy for ${Math.round(maxMs / 60_000)} min; giving up`);
		if (!said) { say(`eval: the agent is busy; waiting in ${Math.round(stepMs / 1000)} s steps`); said = true; }
		const step = deadlineMs === undefined ? stepMs : Math.max(1, Math.min(stepMs, deadlineMs - Date.now()));
		await new Promise((r) => setTimeout(r, step));
	}
}

/** The read tools the live agent registers, by name, description and schema only (createSkills builds plain tool
 *  objects; their execute, which would call the broker, is never called here). The broker address is a dummy. */
function readToolDefs(): ToolDef[] {
	const ext: any = createSkills({ url: "http://replay.invalid", token: "replay" });
	const defs: ToolDef[] = (ext.tools ?? []).map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters }));
	// sandbox_list lives in sandbox.ts, whose factory sets up ssh: its replay definition is plain data (replay.ts).
	return [...defs, SANDBOX_LIST_DEF];
}

/** Tool calls in the conversation's transcript to tools replay did not install: the harness answers them with "Tool
 *  <name> is not available" without reaching any tool, so replay's own stats never see them. Counted from the stored
 *  assistant messages (pi-ai's toolCall parts). An unreadable transcript counts none. */
async function uninstalledCalls(conv: any, installed: Set<string>): Promise<string[]> {
	const names: string[] = [];
	let cursor: unknown;
	try {
		for (let pages = 0; pages < 100; pages++) {
			const page: any = await conv.entries({ order: "ascending" }, 200, cursor, context);
			for (const e of page?.items ?? []) for (const m of e?.model ?? []) {
				if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
				for (const part of m.content) if (part?.type === "toolCall" && typeof part.name === "string" && !installed.has(part.name)) names.push(part.name);
			}
			cursor = page?.next;
			if (!cursor || !(page?.items ?? []).length) break;
		}
	} catch { /* transcript unreadable: nothing added */ }
	return names;
}

type Outcome = { kind: "answer"; answer: string } | { kind: "behaviour"; note: string } | { kind: "infra"; why: string } | { kind: "aborted"; why: "busy" | "status" };
type Watch = { agentUrl: string; token: string; pollMs: number };

/**
 * Resolve to "busy" or "status" as soon as the agent reports a submission in flight, or its status cannot be read
 * (fails closed, like the check before a case). Polls every `pollMs` until `stop()` is called; stop() also ends a
 * wait in progress, so nothing of this outlives the case.
 */
function watchBusy(w: Watch): { hit: Promise<"busy" | "status">; stop: () => void } {
	let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, wake: (() => void) | undefined;
	const hit = new Promise<"busy" | "status">((resolve) => {
		const loop = async () => {
			while (!stopped) {
				await new Promise<void>((r) => { wake = r; timer = setTimeout(r, w.pollMs); });
				if (stopped) return;
				try { if (await readBusy(w.agentUrl, w.token)) { if (!stopped) resolve("busy"); return; } }
				catch { if (!stopped) resolve("status"); return; }
			}
		};
		void loop();
	});
	return { hit, stop: () => { stopped = true; if (timer) clearTimeout(timer); wake?.(); } };
}

/** Run one case in a fresh in-memory Harness with fresh replay tools, submitting `prompt` (see promptFor). `rw` is the case's
 *  world snapshot and as-of readers (RSI R0), either null. */
async function runCase(c: Case, prompt: string, defs: ToolDef[], modelId: string, models: any, compaction: CompactionPolicy, limitMs: number, w: Watch,
	rw: { world: WorldSnapshot | null; asof: AsOfReaders | null } = { world: null, asof: null }) {
	// Triage cases get the per-incident conversation's turn limit, explain cases the explain engine's, owner cases the main agent's.
	const maxTurns = c.kind === "triage" ? TRIAGE_MAX_TURNS : c.kind === "explain" ? EXPLAIN_MAX_TURNS : MAX_TURNS;
	// The case as submitted: replay's `seen` (the scorer's grounding source) starts with the prompt the model really got.
	const rt = replayTools({ ...c, prompt }, defs, rw);
	const installed = new Set(rt.tools.map((t: any) => String(t.name)));
	const registry = createRegistry();
	registry.install(defineExtension({ name: "vmh000-replay", tools: rt.tools as any }));
	// The live agent's settings (main.ts): stream timeout, retries and the compaction policy from model.conf.
	const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { stream: { timeoutMs: 300_000 }, retry: { maxRetries: 3 }, compaction } } as any, context);
	let outcome: Outcome;
	let conv: any;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const watch = watchBusy(w);
	try {
		conv = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "ollama", modelId }, instructions: INSTRUCTIONS, maxTurns } } as any, context);
		const sub: any = await conv.submit({ type: "input", content: prompt } as any, context);
		const limit = new Promise<"timeout">((ok) => { timer = setTimeout(() => ok("timeout"), limitMs); });
		const settled: any = await Promise.race([sub.wait(context), limit, watch.hit]);
		if (settled === "busy" || settled === "status") outcome = { kind: "aborted", why: settled };
		else if (settled === "timeout") outcome = { kind: "behaviour", note: `timeout: no answer within ${Math.round(limitMs / 1000)} s` };
		else if (settled.status === "done" && settled.answer !== undefined) {
			const e: any = await conv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), context);
			const content = e?.model?.[0]?.content;
			const answer = typeof content === "string" ? content : Array.isArray(content) ? content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("") : "";
			outcome = { kind: "answer", answer };
		} else if (settled.reason === "turn_limit") outcome = { kind: "behaviour", note: `turn_limit: no answer within ${MAX_TURNS} turns` };
		else outcome = { kind: "infra", why: `${settled.status}${settled.reason ? ` (${settled.reason})` : ""}` };
	} catch (e: any) {
		outcome = { kind: "infra", why: String(e?.message ?? e).slice(0, 160) };
	} finally {
		if (timer) clearTimeout(timer);
		watch.stop();
	}
	const strayNames = conv ? await uninstalledCalls(conv, installed) : [];
	const stray = strayNames.length;
	// Stop whatever still runs (a timed-out or aborted model call keeps going otherwise, holding the model slot), then
	// close; neither may hang the run.
	const bounded = (p: Promise<unknown>) => Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
	if (conv && outcome.kind !== "answer") await bounded(conv.abort(context));
	await bounded(harness.close(context));
	// Calls to tools that are not installed count as calls (budget) and as unmatched (no recording served).
	const st = rt.stats();
	// A call to a tool not installed is answered by nobody: it counts as a "none" source too.
	const sources = { ...st.sources, none: st.sources.none + stray };
	// The scorer gets every call as a record (a stray one is `none`, args unknown) and the names the conversation was offered.
	const records: CallRecord[] = [...rt.records, ...strayNames.map((name) => ({ name, args: {}, source: "none" as const }))];
	return { outcome, seen: rt.seen, records, offered: installed, stats: { calls: st.calls + stray, unmatched: st.unmatched + stray, sources } };
}

async function main(): Promise<number> {
	const usage = "usage: run.ts --cases <dir> [--cases <dir>]... --labels <file> [--labels <file>]... --model <id> --out <dir> [--only id,id] [--resume] [--max N] [--memory <copy>] [--world <dir>] [--log <LOG.md>] [--metrics <metrics.db>] [--runs N] [--sealed] [--fresh] [--until HH:MM] [--epoch YYYY-MM-DD] [--eval-dir <dir>] [--spot-checks <file>] [--trial <trial.json>] [--loo <loo.json>]";
	let a: Args;
	try { a = parseArgs(process.argv.slice(2)); }
	catch (e: any) { say(`eval: ${e.message}; ${usage}`); return 64; }
	const llmUrl = process.env.EVAL_LLM_URL ?? "http://127.0.0.1:11435/v1";
	const agentUrl = (process.env.AGENT_URL ?? "http://localhost:8470").replace(/\/+$/, "");
	const llmToken = process.env.AGENT_LLM_TOKEN ?? "";
	const apiToken = process.env.AGENT_API_TOKEN ?? "";
	if (!llmToken || !apiToken) { say("eval: AGENT_LLM_TOKEN and AGENT_API_TOKEN must be set (run through run.sh)"); return 64; }
	const stepMs = envInt("EVAL_BUSY_STEP_MS", 30_000, 10);
	const pollMs = envInt("EVAL_BUSY_POLL_MS", 5_000, 10);
	const limitMs = envInt("EVAL_CASE_LIMIT_MS", 480_000, 100);
	const busyMaxMs = envInt("EVAL_BUSY_MAX_MS", 2 * 3600_000, 10); // the longest the runner waits for an idle agent
	const contextWindow = envInt("MODEL_CONTEXT", 65536, 4096);
	const maxTokens = Math.min(envInt("MODEL_MAX_TOKENS", 8192, 256), contextWindow - 1);

	// Inputs are validated, and the agent asked once, BEFORE anything of an earlier run is touched: a labels typo, a
	// wrong --cases path, a bad compaction value or a stopped agent must not wipe the previous results or summary.
	let compaction: CompactionPolicy;
	try { compaction = resolveCompaction(contextWindow, maxTokens, { reserve: process.env.COMPACT_RESERVE, background: process.env.COMPACT_BACKGROUND, keepRecent: process.env.COMPACT_KEEP_RECENT }); }
	catch (e: any) { say(`eval: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	const settings: RunSettings = { context: contextWindow, maxTokens, reserve: compaction.reserveTokens, background: compaction.backgroundTokens, keepRecent: compaction.keepRecentTokens };
	if (a.memory !== undefined && a.sealed) { say(`eval: --memory and --sealed cannot be combined (a memory run keeps no sealed files); ${usage}`); return 64; }
	let labels: Map<string, Label>, all: Case[];
	const sealedIds = new Set<string>();
	try {
		labels = loadLabelSet(a.labels); all = loadCaseSet(a.cases);
		// RSI R0: --sealed adds <eval dir>/cases/sealed; an id may not be both open and sealed (loadCaseSet's duplicate rule).
		if (a.sealed) {
			const dir = path.join(a.evalDir, "cases", "sealed");
			if (fs.existsSync(dir)) for (const c of loadCaseSet([dir])) {
				if (all.some((o) => o.id === c.id)) throw new Error(`duplicate case id ${c.id} (case ids must be unique): open and sealed`);
				sealedIds.add(c.id); all.push(c);
			}
		}
	}
	catch (e: any) { say(`eval: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	// The epoch (default: the active one) and, when its manifest exists, the cases it lists: a case that is not in it joins at the
	// next Monday's epoch. A listed case that is not on disk is an error (the set would silently shrink).
	const epoch = a.epoch ?? activeEpoch(a.evalDir);
	const manifest = readEpoch(a.evalDir, epoch);
	if (manifest) {
		const listed = new Set(manifest.cases.map((k) => k.id));
		const onDisk = new Set(all.map((c) => c.id));
		const gone = [...listed].filter((id) => !onDisk.has(id) && !(!a.sealed && manifest.cases.find((k) => k.id === id)?.sealed));
		// A listed case that is no longer on disk (deleted by hand, or a sealed one without --sealed is handled above) is SKIPPED with
		// one warning line, not fatal: promoteEpoch writes a manifest only on a Monday with news, so a fatal exit here would stop the
		// nightly every night until then. The case set of the results is built from the cases that ran, so the gate sees the smaller
		// set as such; the nightly summary shows this line.
		// Ruling F2: a sealed case is never named on stderr (an open one is, as before).
		const firstGone = gone.find((id) => !manifest.cases.find((k) => k.id === id)?.sealed);
		if (gone.length) say(`eval: epoch ${epoch} lists ${gone.length} case(s) that are not in the cases folders and are skipped${firstGone !== undefined ? ` (first: ${firstGone})` : " (all sealed)"}`);
		const before = all.length;
		all = all.filter((c) => listed.has(c.id));
		if (all.length < before) say(`eval: epoch ${epoch}: ${before - all.length} case(s) outside its manifest are left out`);
	}
	const spot = readSpotChecks(a.spotChecks ?? path.join(a.evalDir, "spot-checks.jsonl"));
	// RSI R1 Task 9 (E2): a variants trial loads its variant cases and labels from the spec's folder only, AFTER the epoch filter
	// (variants are never in a manifest). Ids must be variant ids and may not collide with a real case.
	const variantIds = new Set<string>();
	let variantDir: string | null = null;
	if (a.trial !== undefined) {
		try {
			variantDir = trialVariantsDir(a.trial);
			if (variantDir !== null) {
				const vcases = loadCaseSet([path.join(variantDir, "cases")]);
				const known = new Set(all.map((c) => c.id));
				for (const c of vcases) {
					if (!isVariantId(c.id)) throw new Error("the variants folder holds a case whose id is not a variant id");
					if (known.has(c.id) || sealedIds.has(c.id)) throw new Error(`variant ${c.id} has the id of a real case`);
					variantIds.add(c.id); all.push(c);
				}
				const vf = path.join(variantDir, "labels.json");
				for (const [id, l] of loadLabels(vf)) if (variantIds.has(id)) labels.set(id, l);
			}
		} catch (e: any) { say(`eval: trial: variants: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	}
	// EVAL_UNTIL_NOW (epoch ms) moves the instant --until counts from: for the tests only (a deadline already in the past).
	const deadline = a.until ? ((a.trial !== undefined || a.loo !== undefined) && Number(process.env.EVAL_UNTIL_AT) > 0 ? new Date(Number(process.env.EVAL_UNTIL_AT)) : untilDeadline(new Date(Number(process.env.EVAL_UNTIL_NOW) || Date.now()), a.until)) : null;
	// --memory: the entries copy, verified (a torn, edited or missing file stops the run before anything is touched).
	let memEntries: ReturnType<typeof loadMemoryCopy> = [];
	let memoryHash: string | undefined;
	if (a.memory !== undefined) {
		try { memEntries = loadMemoryCopy(a.memory); memoryHash = memoryHashOf(a.memory); }
		catch (e: any) { say(`eval: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	}
	if (!all.length) { say(`eval: no cases in ${a.cases.join(", ")}`); return 65; }
	// RSI R0: a reader whose file is missing is off (said once); the run goes on with what there is.
	const logFile = fs.existsSync(a.log) ? a.log : null, metricsFile = fs.existsSync(a.metrics) ? a.metrics : null;
	if (!logFile) say(`eval: no LOG.md at ${a.log}: log_recent gets no as-of answers`);
	if (!metricsFile) say(`eval: no metrics store at ${a.metrics}: metrics_query gets no as-of answers`);
	const selected = a.only ? all.filter((c) => a.only!.has(c.id)) : all;
	if (!selected.length) { say("eval: --only names no case in the cases folders"); return 65; }
	// RSI R1 Task 3: the trial file, its entries copy and its cases are checked before anything is touched (exit 65).
	let trial: { spec: TrialSpec; entries: ReturnType<typeof loadMemoryCopy>; memoryHash: string } | null = null;
	if (a.trial !== undefined) {
		try { trial = readTrialSpec(a.trial, all); }
		catch (e: any) { say(`eval: trial: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	}
	// RSI R1 ruling T3b: a trial case must count as reviewed (R0's rule, as trials.ts trialCases chose it); checked again here.
	if (trial) {
		// A sealed case is named only as "a sealed case" (stderr reaches the nightly's log, outside the eval folder).
		const nameOf = (id: string) => (sealedIds.has(id) ? "a sealed case" : `case ${id}`);
		const unrev = trial.spec.cases.find((id) => !countsAsReviewed(labels.get(id), spot));
		if (unrev !== undefined) { say(`eval: trial: ${nameOf(unrev)} does not count as reviewed; a trial takes reviewed cases only`); return 65; }
		const byIdT = new Map(all.map((c) => [c.id, c]));
		// RSI R1 Task 9 (E2): a variants spec lists variants only, an ordinary spec real cases only; each variant's source must be a
		// loaded OPEN case (never sealed) that counts as reviewed. A sealed source is named as "a sealed case" only.
		const isVar = trial.spec.variants !== undefined;
		if (trial.spec.cases.some((id) => variantIds.has(id) !== isVar)) { say(`eval: trial: ${isVar ? "a variants trial lists a real case" : "a trial lists a variant without a variants folder"}`); return 65; }
		if (isVar) for (const id of trial.spec.cases) {
			const m = variantMetaOf(byIdT.get(id)!);
			const of = m?.of;
			if (!m || typeof of !== "string") { say(`eval: trial: variant ${id} does not name its source case`); return 65; }
			if (sealedIds.has(of)) { say(`eval: trial: variant ${id} comes from a sealed case; variants are made from open cases only`); return 65; }
			if (!byIdT.has(of) || variantIds.has(of)) { say(`eval: trial: variant ${id}: its source is not a loaded case`); return 65; }
			if (!countsAsReviewed(labels.get(of), spot)) { say(`eval: trial: variant ${id}: its source case ${of} does not count as reviewed`); return 65; }
		}
		// Fix round 1: the origin rule is checked again too, so a hand-written file or a queue bug can never trial a lesson on the
		// incident it came from (trials.ts isOriginCase with the case's world record). RSI R1 Task 9: REAL cases only; a variant of
		// the origin is a different story and is allowed (trials.ts variantTrialCases).
		const orig = trial.spec.cases.find((id) => !variantIds.has(id) && isOriginCase(trial!.spec.lesson, byIdT.get(id)!, caseWorldFor(byIdT.get(id)!, a.world, sealedIds.has(id)).world));
		if (orig !== undefined) { say(`eval: trial: ${nameOf(orig)} is one the lesson came from (origin); it can never be a trial case`); return 65; }
	}
	// RSI R1 Task 13: the leave-one-out file, its entries copy, its cases and participants are checked before anything is touched.
	let loo: { spec: LooSpec; entries: ReturnType<typeof loadMemoryCopy>; memoryHash: string } | null = null;
	if (a.loo !== undefined) {
		try { loo = readLooSpec(a.loo); }
		catch (e: any) { say(`eval: loo: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
		const byIdL = new Map(all.map((c) => [c.id, c]));
		const missing = loo.spec.cases.filter((k) => !byIdL.has(k.id)).length;
		if (missing) { say(`eval: loo: ${missing} listed case(s) not loaded (open cases of the epoch's manifest only)`); return 65; }
		const unrev = loo.spec.cases.find((k) => !countsAsReviewed(labels.get(k.id), spot));
		if (unrev) { say(`eval: loo: case ${unrev.id} does not count as reviewed`); return 65; }
		const lessonById = new Map(loo.spec.lessons.map((l) => [l.id, l]));
		for (const k of loo.spec.cases) {
			const c = byIdL.get(k.id)!, w = loadCaseWorld(c, a.world).world;
			const out = k.lessons.find((id) => !takesPart(lessonById.get(id)!, c, loo!.entries, w));
			if (out) { say(`eval: loo: ${out} does not take part in case ${k.id} (not shown in its full memory, not removable, or its origin)`); return 65; }
		}
	}
	// RSI R1 ruling T4d: a trial never waits for the agent past its deadline (cut: exit 6); the baseline's wait is unchanged.
	try { await waitIdle(agentUrl, apiToken, stepMs, busyMaxMs, (trial || loo) && deadline ? deadline.getTime() : undefined); }
	catch (e: any) {
		if (e instanceof DeadlineReached) { say(`eval: trial: ${e.message}; nothing run, no verdict tonight`); return 6; }
		say(`eval: ${e.message}; nothing run, earlier results left as they were`); return e instanceof BusyTooLong ? 5 : 3;
	}

	const pv = promptVersion();
	const labelOf = (c: Case): Label => labels.get(c.id) ?? defaultLabel(c);
	// A case's class is part of what a line was scored under (Ruling 5): one that gained a snapshot is run again.
	// Controller's ruling T4b: in a trial, a world warning names a sealed case only as "a sealed case" (trials.ts caseWorldFor);
	// the baseline and memory runs keep loadCaseWorld's own lines.
	const worldDirOf = (c: Case) => (variantIds.has(c.id) && variantDir !== null ? path.join(variantDir, "world") : a.world);
	const classes = new Map(all.map((c) => [c.id, (trial ? caseWorldFor(c, worldDirOf(c), sealedIds.has(c.id)) : loadCaseWorld(c, a.world)).cls as string]));
	const today: Today = {
		model: a.model, pv, epoch, settings: settingsKey(settings), scorer: SCORER_VERSION, memoryHash, classes,
		caseHashes: new Map(all.map((c) => [c.id, caseHash(c)])),
		labelHashes: new Map(all.map((c) => [c.id, labelHash(labelOf(c))])),
	};
	// RSI R1 Task 13: a leave-one-out has its own loop and files too.
	if (loo) return runLooMode({ a, loo, all, labelOf, today, settings, compaction, limitMs, stepMs, busyMaxMs, agentUrl, apiToken, pollMs, deadline, logFile, metricsFile,
		models: providerModels(a.model, llmUrl, llmToken, contextWindow, maxTokens) });
	// RSI R1 Task 3: a trial has its own loop and files; the baseline and memory paths below are not entered.
	if (trial) return runTrial({ a, trial, all, sealedIds, labelOf, today, settings, compaction, limitMs, stepMs, busyMaxMs, agentUrl, apiToken, pollMs, deadline, logFile, metricsFile,
		variantDir: trial.spec.variants !== undefined ? variantDir : null, worldDirOf,
		models: providerModels(a.model, llmUrl, llmToken, contextWindow, maxTokens) });
	ensureDir700(a.out);
	const paths = resultPaths(a.out, a.model, pv, epoch);
	if (a.sealed) ensureDir700(paths.sealedDir);
	// A memory run keeps its own files (see the header): the ordinary baseline's results and summary are never touched.
	const memoryRun = a.memory !== undefined;
	const resFile = memoryRun ? paths.memory : paths.open;
	const sumFile = memoryRun ? paths.memorySummary : paths.summary;
	// Every line of this model, prompt version and epoch: open ones, and sealed ones when --sealed.
	const existing = () => [...readResults(resFile, () => say("eval: skipped an unreadable line in the results file")), ...(a.sealed && !memoryRun ? readResults(paths.sealed) : [])];
	// A memory summary is rewritten each run. The ordinary summary is NOT deleted at start (RSI R0 fix round 1): the gate reads
	// the newest COMPLETE block's summary, so it stays until a newer complete one replaces it (see the end of main).
	if (memoryRun) fs.rmSync(sumFile, { force: true });
	// A unit is one model run: a case (ordinary run), or one variant of a case (memory run). A memory case whose two prompts are
	// identical is ONE unit with both variants (run once, written twice).
	type Variant = "with" | "without";
	type Unit = { c: Case; p: ReturnType<typeof promptFor>; variants: (Variant | undefined)[]; entries: number };
	const unitsOf = (c: Case): Unit[] => {
		if (a.memory === undefined) return [{ c, p: promptFor(c), variants: [undefined], entries: 0 }];
		// RSI R1 E6: with the case's world snapshot the alerts carry their recorded fingerprints and VM scopes.
		const lines = memoryLinesOfCase(c, memEntries, loadCaseWorld(c, a.world).world);
		const withP = promptFor(c, lines), withoutP = promptFor(c, [MEMORY_NONE]);
		const entries = lines.filter((l) => l !== MEMORY_NONE && /^m\d+ /.test(l)).length;
		return withP.text === withoutP.text
			? [{ c, p: withoutP, variants: ["without", "with"], entries }]
			: [{ c, p: withoutP, variants: ["without"], entries: 0 }, { c, p: withP, variants: ["with"], entries }];
	};
	const lineKey = (id: string, v: Variant | undefined) => (v ? `${id}#${v}` : id);
	// The work: (case, run) pairs. An ordinary run fills the first block with a missing pair (results.ts planBlock; lines only
	// accumulate). A memory run is one run per case, as before: --resume skips cases whose variants all have a current line, and
	// without --resume the lines of the cases about to run are dropped first.
	let work: Array<{ c: Case; run: number }>;
	let block = 1;
	let done = 0;
	if (memoryRun) {
		if (a.resume) {
			const doneIds = new Set(existing().filter((l) => isCurrent(l, today)).map((l) => lineKey(l.id, l.variant)));
			const isDone = (c: Case) => unitsOf(c).every((u) => u.variants.every((v) => doneIds.has(lineKey(c.id, v))));
			done = selected.filter(isDone).length;
			work = selected.filter((c) => !isDone(c)).map((c) => ({ c, run: 1 }));
			if (a.max) work = work.slice(0, a.max);
		} else {
			const cs = a.max ? selected.slice(0, a.max) : selected;
			const rerun = new Set(cs.map((c) => c.id));
			write600(resFile, existing().filter((l) => !(l && rerun.has(l.id) && l.model === a.model && l.promptVersion === pv)).map((l) => JSON.stringify(l) + "\n").join(""));
			work = cs.map((c) => ({ c, run: 1 }));
		}
	} else {
		const byId = new Map(selected.map((c) => [c.id, c]));
		// --fresh: plan as if the selected cases had no lines (block 1, every run), cut by --max, THEN drop the lines of the
		// cases that will really run (this model, prompt version and epoch): the quick `--only x` rerun that replaces x's
		// results, as before RSI R0. Other cases' lines stay.
		const known = existing().filter((l) => isCurrent(l, today) && !(a.fresh && byId.has(l.id)));
		const plan = planBlock(known, selected.map((c) => c.id), a.runs, a.resume);
		block = plan.block;
		done = selected.length * a.runs - plan.missing.length;
		work = plan.missing.map((m) => ({ c: byId.get(m.id)!, run: m.run }));
		if (a.max) work = work.slice(0, a.max);
		if (a.fresh) {
			const rerun = new Set(work.map((x) => x.c.id));
			const keep = (l: any) => !(l && rerun.has(l.id) && l.model === a.model && l.promptVersion === pv && l.epoch === epoch);
			write600(resFile, readResults(resFile).filter(keep).map((l) => JSON.stringify(l) + "\n").join(""));
			if (a.sealed) write600(paths.sealed, readResults(paths.sealed).filter(keep).map((l) => JSON.stringify(l) + "\n").join(""));
		}
	}

	const models = providerModels(a.model, llmUrl, llmToken, contextWindow, maxTokens);
	const defs = readToolDefs();
	// Grounding of VM names: the union over EVERY loaded case, so a site VM name the model invents is a candidate even
	// when this case's own recordings never mention it.
	const vmNames = [...new Set(all.flatMap(vmNamesOf))];
	say(`eval: ${work.length} run(s) to do for ${a.model}, prompt version ${pv}, epoch ${epoch}${memoryRun ? "" : `, block ${block} of ${a.runs} run(s) per case`}${done ? `, ${done} already scored` : ""}`);

	let infra = 0, aborted = 0, cut = false;
	// Runs of sealed cases in this invocation (scored, failed or aborted): said once as a count, never per case (ruling F2).
	const sealedRuns = { n: 0 };
	const w: Watch = { agentUrl, token: apiToken, pollMs };
	for (const item of work) {
		// --until: stop cleanly BEFORE the next run once the time has passed; nothing in hand is lost.
		if (deadline && Date.now() >= deadline.getTime()) { cut = true; break; }
		for (const u of unitsOf(item.c)) {
			const c = u.c;
			// (A resumed memory case runs both of its variants again unless both lines are current: see isDone above.)
			try { await waitIdle(agentUrl, apiToken, stepMs, busyMaxMs); }
			catch (e: any) { say(`eval: ${e.message}; no summary written`); return e instanceof BusyTooLong ? 5 : 3; }
			const t0 = Date.now();
			const p = u.p;
			// RSI R0: the case's world snapshot (class "world" or "tape") and its as-of readers, closed when the case ends.
			const { world, cls } = loadCaseWorld(c, a.world);
			const at = caseAt(c, world);
			// memory_search as of the case reads the --memory copy only in a unit that runs the "with" variant: the "without" variant
			// must not see memory through a tool either. (A shared unit, whose two prompts are identical, runs once for both.)
			const asof = at ? asOfReaders({ logFile, metricsFile, memory: a.memory !== undefined && u.variants.includes("with") ? memEntries : null, at, vmNames: worldVmNames(world) }) : null;
			let r: Awaited<ReturnType<typeof runCase>>;
			try { r = await runCase(c, p.text, defs, a.model, models, compaction, limitMs, w, { world, asof }); }
			finally { asof?.close(); }
			const label = labelOf(c);
			const tag = u.variants.map((v) => v ?? "").filter(Boolean).join("+");
			const sealed = sealedIds.has(c.id);
			const outFile = sealed ? paths.sealed : resFile;
			const stamp = { id: c.id, kind: c.kind, model: a.model, promptVersion: pv, epoch, run: item.run, sealed, at: new Date().toISOString(), ms: Date.now() - t0,
				caseHash: today.caseHashes.get(c.id), labelHash: today.labelHashes.get(c.id), settings, scorer: SCORER_VERSION, prompt: p.how, ...(p.context ? { context: p.context } : {}),
				class: cls, sources: r.stats.sources, ...((c.meta as any)?.clef !== undefined ? { clef: (c.meta as any).clef } : {}) };
			// Memory runs: each line names its variant, the memory copy it was scored with, how many entries it was served, and
			// whether the run was shared by both variants (identical prompts).
			const memoryStamp = (v: Variant) => ({ variant: v, memoryHash, memoryEntries: v === "with" ? u.entries : 0, ...(u.variants.length > 1 ? { sharedRun: true } : {}) });
			// RSI R1 final review (ruling F2): no per-run line for a SEALED case, on any path (its identity and its per-run result never
			// leave the eval folder; stderr reaches the nightly's job log). Sealed runs are counted and said once, as a count, at the end.
			if (sealed) sealedRuns.n += 1;
			if (r.outcome.kind === "infra") { infra += 1; if (!sealed) say(`eval: ${c.id}${tag ? ` (${tag})` : ""}: not scored, model run failed: ${r.outcome.why}`); continue; }
			if (r.outcome.kind === "aborted") {
				// Left unscored: the line says why, never counts (isCurrent), and --resume runs the case again.
				aborted += 1;
				for (const v of u.variants) write600(outFile, JSON.stringify({ ...stamp, ...(v ? memoryStamp(v) : {}), aborted: r.outcome.why }) + "\n", true);
				if (!sealed) say(`eval: ${c.id}${tag ? ` (${tag})` : ""}: aborted, ${r.outcome.why === "busy" ? "the agent became busy" : "the agent status could not be read"}; not scored`);
				continue;
			}
			const answer = r.outcome.kind === "answer" ? r.outcome.answer : "";
			// The model was shown the instructions too: what it quotes from them (the XO address) is grounded.
			const s: ScoreV2 = score(c, label, answer, [INSTRUCTIONS, ...r.seen], r.records, vmNames, r.offered);
			for (const v of u.variants) {
				// `calls` is the list of call records (name, arguments, source); the count is `callCount`.
				const line = { ...stamp, ...(v ? memoryStamp(v) : {}), answer: answer.slice(0, ANSWER_LIMIT), ...s, calls: r.records, callCount: s.calls, ...(r.outcome.kind === "behaviour" ? { note: r.outcome.note } : {}) };
				write600(outFile, JSON.stringify(line) + "\n", true);
			}
			if (!sealed) say(`eval: ${c.id}${tag ? ` (${tag})` : ""} run ${item.run}: ${s.pass ? "pass" : "FAIL"} (${s.verdictGot}, ${s.calls} calls, ${s.unmatched} unmatched, ${s.ungrounded.length} ungrounded${s.floors.length ? `, floors: ${s.floors.length}` : ""}${r.outcome.kind === "behaviour" ? `; ${r.outcome.note}` : ""})`);
		}
	}
	if (sealedRuns.n) say(`eval: ${sealedRuns.n} run(s) of sealed cases ended (their results are in the sealed files only)`);
	// A summary only for a run in which every case was scored: the gate must never read a run with holes as complete.
	if (infra || aborted) {
		say(`eval: ${infra + aborted} case(s) not scored (${infra} model run failed, ${aborted} aborted); no summary written: rerun with --resume`);
		return 2;
	}
	// --until reached: the block is left as it is (no summary); the next invocation fills the missing runs first.
	if (cut) { say(`eval: stopped at --until ${a.until}; no summary written: the next run finishes block ${block}`); return 6; }
	if (a.memory !== undefined) {
		const ms = writeMemorySummary(today, resFile, sumFile, labels, all.map((c) => c.id), settings, memEntries.length);
		say(`eval: memory run: with memory ${ms.with_memory}/${ms.cases} passed, without ${ms.without_memory}/${ms.cases} (${ms.memory_cases} case(s) were served memory)${ms.complete ? "" : `; incomplete: ${ms.cases} of ${ms.total} cases scored`}`);
		return 0;
	}
	// How many sealed cases that count as reviewed does the epoch hold, run or not? (The gate refuses a run that left them out
	// when there are enough to form the sealed clause.) Without --sealed they are not loaded: ids come from the epoch manifest,
	// else the sealed folder's file names, and are matched to the labels.
	const countsRev = (id: string) => countsAsReviewed(labels.get(id), spot);
	let sealedIdsAll: string[] = [...sealedIds];
	if (!a.sealed) {
		const listed = manifest ? manifest.cases.filter((k) => k.sealed).map((k) => k.id) : [];
		let onDisk: string[] = [];
		try { onDisk = fs.readdirSync(path.join(a.evalDir, "cases", "sealed")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)); } catch { /* none */ }
		sealedIdsAll = manifest ? listed : onDisk;
	}
	const sealedReviewed = sealedIdsAll.filter(countsRev).length;
	// Summary v2 of the block worked on, from every CURRENT line (results.ts): open figures in the summary, sealed per-case rates
	// in results/sealed/ (Mac only). The stored summary (what the gate reads) is the newest COMPLETE block: an in-progress or
	// incomplete one (a hand --only run, a block still filling) goes to <name>.progress.json instead, and a complete block of
	// FEWER runs never replaces a stored complete block of more (a daytime --runs 1 run must not displace the nightly's 5).
	const { summary, sealed } = summariseBlock({ lines: existing().filter((l) => isCurrent(l, today)), ids: all.map((c) => c.id), sealedIds, labels, spot, block, size: a.runs,
		model: a.model, pv, epoch, settings, scorer: SCORER_VERSION, caseHashes: today.caseHashes, labelHashes: today.labelHashes, sealedIncluded: a.sealed, sealedReviewed });
	let stored: any = null;
	try { stored = JSON.parse(fs.readFileSync(sumFile, "utf8")); } catch { /* none yet */ }
	const store = summary.complete && !(stored?.complete === true && typeof stored.runs === "number" && stored.runs > summary.runs);
	if (store) {
		write600(sumFile, JSON.stringify(summary, null, 2) + "\n");
		if (a.sealed) write600(paths.sealedSummary, JSON.stringify(sealed, null, 2) + "\n");
	} else {
		write600(paths.progress, JSON.stringify(summary, null, 2) + "\n");
		if (a.sealed) write600(paths.sealedProgress, JSON.stringify(sealed, null, 2) + "\n");
	}
	const pct = (x: number) => (x * 100).toFixed(1);
	say(`eval: block ${block}: open ${pct(summary.open.mean)} % over ${summary.open.n} reviewed case(s) [${pct(summary.open.lo)}, ${pct(summary.open.hi)}]${"tooFew" in summary.sealed ? `, sealed: too few sealed cases (${summary.sealed.n})` : `, sealed ${pct(summary.sealed.mean)} %`}${store ? "" : summary.complete ? "; complete, but a stored block of more runs is kept (this one is in the progress file)" : `; incomplete block (progress file only) (${summary.total} case(s) x ${a.runs} run(s) expected)`}`);
	return 0;
}

/** The model registry the runs use: one OpenAI-completions model behind the agent LLM's token proxy (the token is resolved
 *  when a request is made and never printed). Shared by the ordinary, memory and trial paths. */
function providerModels(modelId: string, llmUrl: string, llmToken: string, contextWindow: number, maxTokens: number) {
	const model: Model<"openai-completions"> = {
		id: modelId, name: modelId, api: "openai-completions", provider: "ollama", baseUrl: llmUrl,
		reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens,
	};
	const models = createModels();
	models.setProvider(createProvider({
		id: "ollama", name: "Ollama (eval)", baseUrl: llmUrl,
		auth: { apiKey: { name: "Ollama", resolve: async () => ({ auth: { apiKey: llmToken } }) } },
		models: [model], api: openAICompletionsApi(),
	}));
	return models;
}

// ---- RSI R1 Task 3: lesson trials ---------------------------------------------------------------------------------------

/**
 * The --trial file (version 1), written by the nightly's trial step (Task 4); small and checked field by field:
 *   { "version": 1, "night": "YYYY-MM-DD", "entries": "<path of a verified copy of the broker's entries.jsonl>",
 *     "lesson": <trials.ts Lesson>, "cases": ["<case id>", ...] }   (1 to TRIAL_CASE_MAX distinct ids)
 * The lesson's `hash` must equal trials.ts lessonHash over its kind, target and content (a lesson edited after it was queued
 * is refused, never trialled under the old hash). Every case must be loaded (with --sealed for sealed ones) and, when the
 * epoch has a manifest, listed in it.
 */
export type TrialSpec = { version: 1; night: string; entries: string; lesson: Lesson; cases: string[];
	/** RSI R1 Task 9 (E2): present = the cases are variants, loaded from this folder only (see the header) */ variants?: { dir: string } };

/** The variants folder a trial file names (an absolute path to an existing folder), null for an ordinary trial; throws for a
 *  `variants` field of the wrong shape. Read before the case set is complete (readTrialSpec checks the whole file after). */
export function trialVariantsDir(file: string): string | null {
	let t: any;
	try { t = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } // readTrialSpec reports the file itself
	if (!t || typeof t !== "object" || t.variants === undefined) return null;
	const d = t.variants?.dir;
	if (!t.variants || typeof t.variants !== "object" || Array.isArray(t.variants) || typeof d !== "string" || !path.isAbsolute(d) || !fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error("the trial file's variants folder is not an existing absolute folder");
	return d;
}

const TRIAL_KINDS: readonly LessonKind[] = ["entry", "supersede", "retract", "reinstate"];
const isStrArr = (v: unknown, max = 200): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && x.length <= 4000);

/** Read and check a trial file (see TrialSpec). Throws an Error with one line naming the first fault. */
export function readTrialSpec(file: string, all: readonly Case[]): { spec: TrialSpec; entries: ReturnType<typeof loadMemoryCopy>; memoryHash: string } {
	let t: any;
	try { t = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("the trial file is missing or not JSON"); }
	if (!t || typeof t !== "object" || Array.isArray(t) || t.version !== 1) throw new Error("the trial file is not version 1");
	if (typeof t.night !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t.night) || !Number.isFinite(Date.parse(`${t.night}T00:00:00Z`)) || new Date(`${t.night}T00:00:00Z`).toISOString().slice(0, 10) !== t.night) throw new Error("night must be a date such as 2026-12-16");
	if (typeof t.entries !== "string" || !t.entries) throw new Error("entries must name the entries copy");
	const l = t.lesson;
	if (!l || typeof l !== "object" || Array.isArray(l)) throw new Error("lesson is missing");
	// The id becomes a file name: a strict shape only.
	// RSI R1 Task 12 (E1): or c<n>, a lab candidate (agent/eval/lab.ts), always a new entry.
	if (typeof l.id !== "string" || !/^[dmc][1-9]\d{0,8}$/.test(l.id)) throw new Error("lesson id must be d<n>, m<n> or c<n>");
	if (l.id.startsWith("c") && l.kind !== "entry") throw new Error("a lab candidate is always an entry lesson");
	if (!TRIAL_KINDS.includes(l.kind)) throw new Error("lesson kind must be entry, supersede, retract or reinstate");
	if (l.kind === "entry" ? l.target !== undefined : typeof l.target !== "string" || !/^m[1-9]\d{0,8}$/.test(l.target)) throw new Error(l.kind === "entry" ? "an entry lesson has no target" : "lesson target must be m<n>");
	const c = l.content;
	if (!c || typeof c !== "object" || !c.match || typeof c.match !== "object" || Array.isArray(c.match) || typeof c.title !== "string" || typeof c.cause !== "string" || typeof c.fix !== "string" || !isStrArr(c.plans) || !isStrArr(c.refs)) throw new Error("lesson content has the wrong shape");
	if (JSON.stringify(l.match) !== JSON.stringify(c.match)) throw new Error("lesson match differs from its content's match");
	const o = l.origin;
	if (!o || typeof o !== "object" || !isStrArr(o.conversations) || !isStrArr(o.submissions) || !isStrArr(o.alerts) || !isStrArr(o.plans)) throw new Error("lesson origin has the wrong shape");
	if (typeof l.at !== "string" || !Number.isFinite(Date.parse(l.at))) throw new Error("lesson at must be a time");
	if (typeof l.originKnown !== "boolean") throw new Error("lesson originKnown must be true or false");
	if (l.targetMatch !== undefined && (!l.targetMatch || typeof l.targetMatch !== "object" || Array.isArray(l.targetMatch))) throw new Error("lesson targetMatch must be a match object");
	if (typeof l.hash !== "string" || l.hash !== lessonHash(l.kind, l.target, c)) throw new Error(`lesson ${l.id} does not match its hash (changed since it was queued)`);
	if (!Array.isArray(t.cases) || t.cases.length < 1 || t.cases.length > TRIAL_CASE_MAX || !t.cases.every((x: unknown) => typeof x === "string") || new Set(t.cases).size !== t.cases.length) throw new Error(`cases must be 1 to ${TRIAL_CASE_MAX} distinct case ids`);
	if (t.variants !== undefined && (!t.variants || typeof t.variants !== "object" || typeof t.variants.dir !== "string")) throw new Error("variants must name a folder");
	if (t.variants !== undefined ? !t.cases.every((x: string) => isVariantId(x)) : t.cases.some((x: string) => isVariantId(x))) throw new Error(t.variants !== undefined ? "a variants trial lists only variant ids" : "an ordinary trial lists no variant id");
	const known = new Set(all.map((x) => x.id));
	// Counted, never named: an id that is not loaded may be a sealed case's.
	const missing = t.cases.filter((x: string) => !known.has(x)).length;
	if (missing) throw new Error(`${missing} listed case(s) not loaded (sealed cases need --sealed; the epoch's manifest must list them)`);
	const entries = loadMemoryCopy(t.entries);
	// A confirmed lesson (m<n>) and every target must be a line of the copy.
	for (const id of [l.id, l.target].filter((x): x is string => typeof x === "string" && x.startsWith("m"))) if (!entries.some((e) => e.id === id)) throw new Error(`${id} is not in the entries copy`);
	return { spec: t as TrialSpec, entries, memoryHash: memoryHashOf(t.entries) };
}

type TrialCtx = {
	a: Args; trial: NonNullable<ReturnType<typeof readTrialSpec>>; all: Case[]; sealedIds: Set<string>; labelOf: (c: Case) => Label; today: Today; settings: RunSettings;
	compaction: CompactionPolicy; limitMs: number; stepMs: number; busyMaxMs: number; agentUrl: string; apiToken: string; pollMs: number; deadline: Date | null;
	logFile: string | null; metricsFile: string | null; models: any;
	/** RSI R1 Task 9: the variants folder of a variants trial (null otherwise) and each case's world folder */ variantDir: string | null; worldDirOf: (c: Case) => string;
};

/** One lesson trial (see the header, --trial). Returns the exit code: 0 complete (marker written), 2 a run failed or was
 *  aborted (the trial stops there), 3 or 5 the agent's status, 6 cut by --until, 65 a lesson that does not render; a marker
 *  only with 0. */
async function runTrial(x: TrialCtx): Promise<number> {
	const { a, trial, today } = x;
	const { spec, entries } = trial;
	const l = spec.lesson;
	const byId = new Map(x.all.map((c) => [c.id, c]));
	const cases = spec.cases.map((id) => byId.get(id)!);
	// The prompts first (a lesson that does not render is refused before any file is touched).
	const variants = new Map<string, ReturnType<typeof trialPrompts>>();
	// RSI R1 Task 9: a shifted variant's memory section is rendered from the entries shifted by the same amount (variants.ts).
	const shiftOf = (c: Case): number => (x.variantDir !== null ? (variantMetaOf(c)?.shiftMs ?? 0) : 0);
	const entriesFor = (c: Case) => (shiftOf(c) ? shiftEntries(entries, shiftOf(c)) : entries);
	try { for (const c of cases) variants.set(c.id, trialPrompts(l, c, entriesFor(c), caseWorldFor(c, x.worldDirOf(c), x.sealedIds.has(c.id)).world)); }
	catch (e: any) { say(`eval: trial: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	const run = cases.filter((c) => variants.get(c.id)!.changed);
	const unchanged = cases.length - run.length;
	if (unchanged) say(`eval: trial ${l.id}: ${unchanged} case(s) left out: the lesson does not change their memory section`);
	// The night's files: emptied now (a night's verdict uses only this invocation's runs); the marker goes first, so a cut or
	// failed rerun never leaves an older marker beside new lines.
	// RSI R1 Task 9: a variants trial writes into its own folder's runs/ (never the real trial's files of the night).
	const dir = x.variantDir !== null ? path.join(x.variantDir, "runs") : path.join(a.out, "runs", spec.night), sdir = path.join(dir, "sealed");
	ensureDir700(dir);
	const openFile = path.join(dir, `${l.id}.jsonl`), sealedFile = path.join(sdir, `${l.id}.jsonl`), marker = path.join(dir, `${l.id}.complete.json`);
	fs.rmSync(marker, { force: true });
	write600(openFile, "");
	if (run.some((c) => x.sealedIds.has(c.id))) { ensureDir700(sdir); write600(sealedFile, ""); } else fs.rmSync(sealedFile, { force: true });
	const defs = readToolDefs();
	const vmNames = [...new Set(x.all.flatMap(vmNamesOf))];
	const pv = today.pv;
	say(`eval: trial ${l.id} (${l.kind})${x.variantDir !== null ? " on variants" : ""} night ${spec.night}: ${run.length} case(s) x ${a.runs} run(s) x 2 variants for ${a.model}, prompt version ${pv}, epoch ${today.epoch}`);
	const w: Watch = { agentUrl: x.agentUrl, token: x.apiToken, pollMs: x.pollMs };
	const open: PairedRuns = new Map(), sealed: PairedRuns = new Map();
	let infra = 0, aborted = 0, cut = false;
	outer: for (let r = 1; r <= a.runs; r++) {
		for (const c of run) {
			// --until: checked before each (case, run) pair, and again before each variant below (ruling T4d: two runs of up to the
			// case limit each could otherwise carry a pair past 07:30). A pair cut in its middle is simply a cut: no marker.
			if (x.deadline && Date.now() >= x.deadline.getTime()) { cut = true; break outer; }
			const v = variants.get(c.id)!;
			const isSealed = x.sealedIds.has(c.id);
			// Sealed cases are named in the log as "a sealed case" only: the nightly's log is read outside the eval folder.
			const name = isSealed ? "a sealed case" : c.id;
			for (const variant of ["without", "with"] as const) {
				if (x.deadline && Date.now() >= x.deadline.getTime()) { cut = true; break outer; }
				// Ruling T4d: the wait for an idle agent ends at the deadline (a cut), never up to busyMaxMs past it.
				try { await waitIdle(x.agentUrl, x.apiToken, x.stepMs, x.busyMaxMs, x.deadline ? x.deadline.getTime() : undefined); }
				catch (e: any) {
					if (e instanceof DeadlineReached) { cut = true; break outer; }
					say(`eval: ${e.message}; trial not complete`); return e instanceof BusyTooLong ? 5 : 3;
				}
				const t0 = Date.now();
				const { world, cls } = caseWorldFor(c, x.worldDirOf(c), isSealed);
				const at = caseAt(c, world);
				// memory_search reads the copy without the lesson's chain in BOTH variants (trials.ts TrialPrompts.search).
				// RSI R1 Task 9: a shifted variant reads at its source's time, with the unshifted entries, and every answer moves forward.
				// Fix round 1 (item 1): a renamed variant's as-of answers (LOG.md, memory) name VMs as the source's story did, so they get the
				// same swap; the inner readers see the source's VM names (the variant world's names passed back through the swap).
				const sh = shiftOf(c);
				const swap = x.variantDir !== null ? (variantMetaOf(c)?.swap ?? null) : null;
				const searchIds = new Set(v.search.map((e) => e.id));
				const srcNames = (m: Map<string, string>) => { if (!swap) return m; const f = swapText(swap[0], swap[1]); return new Map([...m].map(([u, n]) => [u, f(n)])); };
				const asof = !at ? null : !sh && !swap ? asOfReaders({ logFile: x.logFile, metricsFile: x.metricsFile, memory: v.search, at, vmNames: worldVmNames(world) })
					: rewriteAsOf(asOfReaders({ logFile: x.logFile, metricsFile: x.metricsFile, memory: entries.filter((e) => searchIds.has(e.id)), at: new Date(Date.parse(at) - sh).toISOString(), vmNames: srcNames(worldVmNames(world)) }), sh, swap);
				let res: Awaited<ReturnType<typeof runCase>>;
				try { res = await runCase(c, variant === "with" ? v.with : v.without, defs, a.model, x.models, x.compaction, x.limitMs, w, { world, asof }); }
				finally { asof?.close(); }
				const outFile = isSealed ? sealedFile : openFile;
				const stamp = { id: c.id, kind: c.kind, model: a.model, promptVersion: pv, epoch: today.epoch, run: r, sealed: isSealed, at: new Date().toISOString(), ms: Date.now() - t0,
					caseHash: today.caseHashes.get(c.id), labelHash: today.labelHashes.get(c.id), settings: x.settings, scorer: SCORER_VERSION, prompt: v.how, ...(v.context ? { context: v.context } : {}),
					class: cls, sources: res.stats.sources, trial: l.id, variant, lessonHash: l.hash, night: spec.night, memoryHash: trial.memoryHash };
				// A failed or aborted run means no verdict tonight (partial runs are discarded), so the trial stops at once rather than
				// spend the night's budget on runs that cannot count.
				// Ruling F2: a sealed case's runs get no per-run line at all (not even unnamed): the stop line below says why it stopped.
				if (res.outcome.kind === "infra") { infra += 1; if (!isSealed) say(`eval: trial ${l.id}: ${name} (${variant}) run ${r}: not scored, model run failed: ${res.outcome.why}`); break outer; }
				if (res.outcome.kind === "aborted") {
					aborted += 1;
					write600(outFile, JSON.stringify({ ...stamp, aborted: res.outcome.why }) + "\n", true);
					if (!isSealed) say(`eval: trial ${l.id}: ${name} (${variant}) run ${r}: aborted, ${res.outcome.why === "busy" ? "the agent became busy" : "the agent status could not be read"}; not scored`);
					break outer;
				}
				const answer = res.outcome.kind === "answer" ? res.outcome.answer : "";
				const s: ScoreV2 = score(c, x.labelOf(c), answer, [INSTRUCTIONS, ...res.seen], res.records, vmNames, res.offered);
				write600(outFile, JSON.stringify({ ...stamp, answer: answer.slice(0, ANSWER_LIMIT), ...s, calls: res.records, callCount: s.calls, ...(res.outcome.kind === "behaviour" ? { note: res.outcome.note } : {}) }) + "\n", true);
				const into = isSealed ? sealed : open;
				const cell = into.get(c.id) ?? { with: [], without: [] };
				cell[variant].push(s);
				into.set(c.id, cell);
				if (!isSealed) say(`eval: trial ${l.id}: ${name} (${variant}) run ${r}: ${s.pass ? "pass" : "FAIL"}${s.floors.length ? `, floors: ${s.floors.length}` : ""}`);
			}
		}
	}
	if (infra || aborted) { say(`eval: trial ${l.id}: stopped after a run that was not scored (${infra ? "the model run failed" : "aborted"}); no verdict tonight`); return 2; }
	if (cut) { say(`eval: trial ${l.id}: stopped at --until ${a.until}; no verdict tonight (its runs are discarded)`); return 6; }
	const v = verdictOf(open, sealed, seedOf(`${l.id}|${spec.night}`), a.runs, l.originKnown);
	const done = { version: 1, trial: l.id, kind: l.kind, lessonHash: l.hash, night: spec.night, model: a.model, promptVersion: pv, epoch: today.epoch, scorer: SCORER_VERSION,
		settings: x.settings, memoryHash: trial.memoryHash, runs: a.runs, cases: run.filter((c) => !x.sealedIds.has(c.id)).length, sealedCases: run.filter((c) => x.sealedIds.has(c.id)).length,
		unchanged, verdict: v, at: new Date().toISOString(),
		// RSI R1 Task 9: a variants trial's marker says so, and how many real (open) cases its variants came from.
		...(x.variantDir !== null ? { variants: true, sources: new Set(run.map((c) => variantMetaOf(c)?.of)).size } : {}) };
	write600(marker, JSON.stringify(done, null, 2) + "\n");
	const pct = (n: number | null) => ((n ?? 0) * 100).toFixed(1);
	const openWords = v.open.n ? `open ${v.open.n} case(s), effect ${pct(v.open.mean)} points [${pct(v.open.lo)}, ${pct(v.open.hi)}]` : "no open case";
	// Ruling F5: a floor seen only on too few sealed cases is said "sealed: floor", with no kind (this line reaches the job log).
	say(`eval: trial ${l.id}: ${v.floorSealedOnly ? "sealed: floor" : v.verdict}${v.originKnown ? "" : " (origin unknown)"}; ${openWords}; sealed ${"tooFew" in v.sealed ? `too few (${v.sealed.n})` : `${v.sealed.verdict} (${v.sealed.n})`}${v.floors.length && !v.floorSealedOnly ? `; floors: ${v.floors.join(", ")}` : ""}`);
	return 0;
}

// ---- RSI R1 Task 13: the leave-one-out (E5) -------------------------------------------------------------------------------

type LooCtx = {
	a: Args; loo: NonNullable<ReturnType<typeof readLooSpec>>; all: Case[]; labelOf: (c: Case) => Label; today: Today; settings: RunSettings;
	compaction: CompactionPolicy; limitMs: number; stepMs: number; busyMaxMs: number; agentUrl: string; apiToken: string; pollMs: number; deadline: Date | null;
	logFile: string | null; metricsFile: string | null; models: any;
};

/** The leave-one-out (see the header, --loo). Returns 0 complete (marker written), 2 a run failed or was aborted, 3 or 5 the agent's
 *  status, 6 cut by --until (what finished stays), 65 an arm that does not render. */
async function runLooMode(x: LooCtx): Promise<number> {
	const { a, loo, today } = x;
	const { spec, entries } = loo;
	const byId = new Map(x.all.map((c) => [c.id, c]));
	// Every arm's prompt first (nothing is touched when one does not render).
	let plan: { c: Case; arms: ReturnType<typeof caseArms>["arms"]; search: MemoryEntry[] }[];
	try { plan = spec.cases.map((k) => { const c = byId.get(k.id)!; return { c, ...caseArms(c, entries, loadCaseWorld(c, a.world).world, k.lessons) }; }); }
	catch (e: any) { say(`eval: loo: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	const dir = path.join(a.out, "runs", spec.night);
	ensureDir700(dir);
	const file = path.join(dir, "loo.jsonl"), marker = path.join(dir, "loo.complete.json");
	fs.rmSync(marker, { force: true });
	write600(file, "");
	const defs = readToolDefs();
	const vmNames = [...new Set(x.all.flatMap(vmNamesOf))];
	const pv = today.pv;
	const total = plan.reduce((n, p) => n + p.arms.length * a.runs, 0);
	say(`eval: loo night ${spec.night}: ${plan.length} case(s), ${total} run(s) for ${a.model}, prompt version ${pv}, epoch ${today.epoch}`);
	const w: Watch = { agentUrl: x.agentUrl, token: x.apiToken, pollMs: x.pollMs };
	let infra = 0, aborted = 0, cut = false;
	outer: for (const p of plan) {
		const c = p.c;
		// Per case: the full arm and the single removals first, then the pairs (ruling T13b's run order); run-major in each group.
		for (const group of [p.arms.filter((r) => r.removed.length <= 1), p.arms.filter((r) => r.removed.length === 2)]) {
			for (let r = 1; r <= a.runs; r++) for (const arm of group) {
				if (x.deadline && Date.now() >= x.deadline.getTime()) { cut = true; break outer; }
				try { await waitIdle(x.agentUrl, x.apiToken, x.stepMs, x.busyMaxMs, x.deadline ? x.deadline.getTime() : undefined); }
				catch (e: any) {
					if (e instanceof DeadlineReached) { cut = true; break outer; }
					say(`eval: ${e.message}; leave-one-out not complete`); return e instanceof BusyTooLong ? 5 : 3;
				}
				const t0 = Date.now();
				const { world, cls } = loadCaseWorld(c, a.world);
				const at = caseAt(c, world);
				const asof = at ? asOfReaders({ logFile: x.logFile, metricsFile: x.metricsFile, memory: p.search, at, vmNames: worldVmNames(world) }) : null;
				let res: Awaited<ReturnType<typeof runCase>>;
				try { res = await runCase(c, arm.prompt.text, defs, a.model, x.models, x.compaction, x.limitMs, w, { world, asof }); }
				finally { asof?.close(); }
				const stamp = { id: c.id, kind: c.kind, model: a.model, promptVersion: pv, epoch: today.epoch, run: r, sealed: false, at: new Date().toISOString(), ms: Date.now() - t0,
					caseHash: today.caseHashes.get(c.id), labelHash: today.labelHashes.get(c.id), settings: x.settings, scorer: SCORER_VERSION, prompt: arm.prompt.how, ...(arm.prompt.context ? { context: arm.prompt.context } : {}),
					class: cls, sources: res.stats.sources, loo: true, arm: arm.key, removed: arm.removed, night: spec.night, memoryHash: loo.memoryHash };
				if (res.outcome.kind === "infra") { infra += 1; say(`eval: loo: ${c.id} (${arm.key}) run ${r}: not scored, model run failed: ${res.outcome.why}`); break outer; }
				if (res.outcome.kind === "aborted") {
					aborted += 1;
					write600(file, JSON.stringify({ ...stamp, aborted: res.outcome.why }) + "\n", true);
					say(`eval: loo: ${c.id} (${arm.key}) run ${r}: aborted, ${res.outcome.why === "busy" ? "the agent became busy" : "the agent status could not be read"}; not scored`);
					break outer;
				}
				const answer = res.outcome.kind === "answer" ? res.outcome.answer : "";
				const s: ScoreV2 = score(c, x.labelOf(c), answer, [INSTRUCTIONS, ...res.seen], res.records, vmNames, res.offered);
				write600(file, JSON.stringify({ ...stamp, answer: answer.slice(0, ANSWER_LIMIT), ...s, calls: res.records, callCount: s.calls, ...(res.outcome.kind === "behaviour" ? { note: res.outcome.note } : {}) }) + "\n", true);
				say(`eval: loo: ${c.id} (${arm.key}) run ${r}: ${s.pass ? "pass" : "FAIL"}`);
			}
		}
	}
	if (infra || aborted) { say(`eval: loo: stopped after a run that was not scored (${infra ? "the model run failed" : "aborted"}); the arms that finished stay`); return 2; }
	if (cut) { say(`eval: loo: stopped at --until ${a.until}; the arms that finished stay, the rest is not judged`); return 6; }
	write600(marker, JSON.stringify({ version: 1, kind: "loo", night: spec.night, model: a.model, promptVersion: pv, epoch: today.epoch, scorer: SCORER_VERSION, settings: x.settings,
		memoryHash: loo.memoryHash, runs: a.runs, cases: plan.length, arms: plan.reduce((n, p) => n + p.arms.length, 0), at: new Date().toISOString() }, null, 2) + "\n");
	say(`eval: loo night ${spec.night}: complete`);
	return 0;
}

/** The memory run's summary (roadmap 3.3): per case id the last CURRENT line of each variant. `cases` = ids with both variants
 *  scored; `with_memory` / `without_memory` = how many of them passed in each variant (reviewed ones counted apart);
 *  `memory_cases` = cases whose "with" prompt really carried entries. `complete` = every loaded case has both lines. Same
 *  caseSet / labelSet / settings / scorer fields as the ordinary summary, plus memoryHash and the copy's entry count. */
function writeMemorySummary(t: Today, resFile: string, sumFile: string, labels: Map<string, Label>, ids: string[], settings: RunSettings, memoryEntryCount: number) {
	const want = new Set(ids);
	const last = new Map<string, any>();
	for (const l of readResults(resFile)) if (want.has(l?.id) && (l.variant === "with" || l.variant === "without") && isCurrent(l, t)) last.set(`${l.id}#${l.variant}`, l);
	const both = ids.filter((id) => last.has(`${id}#with`) && last.has(`${id}#without`));
	const passed = (v: "with" | "without", only: string[]) => only.filter((id) => last.get(`${id}#${v}`).pass === true).length;
	const reviewed = both.filter((id) => labels.get(id)?.reviewed === true);
	const sum = { model: t.model, promptVersion: t.pv, total: want.size, complete: both.length === want.size, cases: both.length,
		with_memory: passed("with", both), without_memory: passed("without", both),
		reviewedCases: reviewed.length, reviewedWith: passed("with", reviewed), reviewedWithout: passed("without", reviewed),
		memory_cases: both.filter((id) => (last.get(`${id}#with`).memoryEntries ?? 0) > 0).length,
		memoryHash: t.memoryHash, memoryEntryCount,
		caseSet: setHash(t.caseHashes), labelSet: setHash(t.labelHashes), settings, scorer: t.scorer, at: new Date().toISOString() };
	write600(sumFile, JSON.stringify(sum, null, 2) + "\n");
	return sum;
}

// Any unexpected error ends the run with one line, never a stack trace (it could quote case data at length).
if (import.meta.main) process.exit(await main().catch((e: any) => { say(`eval: failed: ${String(e?.message ?? e).slice(0, 200)}`); return 1; }));
