// loo.ts: experiment E5, the weekly leave-one-out over all confirmed lessons (RSI R1 Task 13; design
// docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md section 10 E5; plan Global Constraints, the E5 line: "Saturday
// nights only, replacing the trial step; report only").
//
// The question: do two confirmed lessons interact? A lesson's TRIAL (trials.ts, the weeknights) measures it on its own cases; when
// two lessons sit in the same CONFIRMED MEMORY section they may cover the same ground (redundant: each looks useless once the other
// is there) or pull against each other. On Saturday nights (experiment e5 on) the nightly runs this instead of the trial step.
//
//   node agent/eval/loo.ts --eval-dir <dir> --night <YYYY-MM-DD> --model <id> --until 07:20 --entries <copy> --drafts <copy>
//        [--pv <prompt version>] [--world <dir>] [--seed-dir <dir>]
//
// What it does, in order:
//   1. The case set as the trials see it (the tracked seed cases and <eval>/cases/open, restricted to the epoch manifest), OPEN cases
//      only: E5 is report only, and sealed cases are not used at all (so none is ever listed or named, not even in an aggregate).
//   2. The participants (looCases): only CURRENT confirmed entries (lessonsFrom kind "entry", ids m<n>; no draft, no suspended
//      entry). A case is selected when at least TWO of them are in its "full as-of memory", the CONFIRMED MEMORY section the R0
//      memory replay serves it (replay.ts memoryLinesOfCase), AND removing each of them changes the prompt. Concretely, entry L takes
//      part on case c when trials.ts trialPrompts(L, c) "with" equals that full prompt (so L was current at the case's time and is
//      shown, not a later lesson added by the trial rule "whatever its date") and "without" differs from it (L ranks among the
//      shown lines). The trials' own rules still hold: the case counts as reviewed (R0's rule) and is never one L came from
//      (trials.ts isOriginCase; run.ts checks both again). At most LOO_CASE_MAX cases, the newest (trials.ts TRIAL_CASE_MAX: the
//      runner refuses more per trial file).
//   3. "Removing a lesson" is the trial engine's "without" arm for an entry: the as-of memory minus that entry's chain. Each
//      participant L is run as ONE ordinary trial (run.ts --trial, through run.sh, 5 runs per arm) on the selected cases it takes
//      part in: arm "with" is the full as-of memory, arm "without" the same with L removed. The full arm is run again for each
//      lesson (the runner pairs its arms per case); that costs 5 runs per extra lesson per case and needs no new runner mode.
//      Results go to <eval>/loo/runs/<night>/ (the runner's own lines and marker, its stderr as <id>.err; spec files in specs/),
//      never to <eval>/trials/: the broker reads trials/latest.json and acts on it, and E5 must never act.
//   4. Per lesson, its effect IN COMPANY: the paired per-case difference in pass rate, full minus removed (stats.ts pairedDiff,
//      seeded by seedOf("<id>|loo|<night>")). Its SOLO effect is its trial effect: the newest history line in
//      <eval>/trials/history.jsonl for the same lesson hash under the SAME model, prompt version, scorer version and epoch (other
//      combinations count for nothing), whose open mean and interval are read from that night's completion marker (history lines
//      carry the verdict word only): trials/runs/<night>/<item id>.complete.json, the item found through that night's plan.json.
//   5. interactions(): for each pair of participants that share at least LOO_PAIR_MIN cases, the JOINT effect in company is the sum
//      of their two removal effects per shared case (each measured while the other is present), with a seeded bootstrap interval
//      (the noise band); the SUM of their solo effects carries the band of the two solo intervals added. The pair is "interacting"
//      when the two bands do not overlap (the joint effect differs from the sum beyond the noise). A pair with a lesson that has no
//      solo effect on record is listed but not judged (interacting null). Reading of the spec (a Claude Code choice, said in the
//      task report): leave-one-out has no "both removed" arm, so the pair's joint removal is not measured directly; what is
//      compared is how much the two lessons are worth in each other's company against what they are worth alone.
//   6. The result <eval>/loo/<night>.json (folder 700, file 600, atomic, written LAST, after every run: the done file, as
//      eval/lab/'s done.json): status (ok | partial | none | off | cut | stopped | failed), the night's combination, the count of
//      cases, per lesson its case count, exit, in-company and solo figures, the pairs and the interacting ids ("m3+m7"). It names no
//      case and holds no case, alert, lesson or model text. The nightly's LOG line takes the clause from it (nightly.ts looClause);
//      the digest does not (controller's ruling T13a: the container cannot read the Mac's eval folder).
//
// Report only: nothing here files a draft, suspends, retracts, writes the memory, calls the broker or writes the trials' files. The
// only network traffic is the runner's own (the model, through the LLM proxy, and the agent's busy flag).
//
// stdout: ONE JSON line of counts. stderr: lines that start with "loo:" (fixed words, counts, entry ids; never a case id, model
// text or the runner's own lines, which go to <id>.err in the eval folder). The last line is "loo: done: ..." on a normal end.
// Exit: 0 (ok, partial, none, off), 6 (cut at --until), 64 (bad arguments), 1 (failed: the detail in <eval>/loo/last-error.txt),
// 143 (TERM, HUP or INT: passed on to the runner in hand, the result says stopped).
//
// The runner: `zsh run.sh` (the nightly's tokens and SITE_* come with the environment; run.sh loads them again as for any trial).
// EVAL_LOO_RUN_CMD replaces it ONLY when EVAL_DRYRUN=1 (the tests: run.ts itself against fake servers).
//
// Imports at load: node built-ins and light eval modules (no SITE_* values needed); the trial engine, run.ts and replay.ts load the
// agent's prompt stack, which needs SITE_*, so they are loaded by loadEngine() (main, and the tests). This file imports neither
// nightly.ts nor lab.ts directly (RSI R1 Task 12's lesson: a child the nightly runs must not form an import cycle with nightly.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { MemoryEntry } from "../../broker/memory.ts";
import { loadCases, loadLabels, type Case, type Label } from "./cases.ts";
import { activeEpoch, readEpoch, untilDeadline } from "./epoch.ts";
import { LABELS_FILE, oneLineText, readSpotChecks, SPOT_FILE, writeAtomic600 } from "./review.ts";
import { loadMemoryCopy } from "./memory-asof.ts";
import { readExperiments } from "./experiments.ts";
import { pairedDiff } from "./stats.ts";
import { seedOf } from "./seed.ts";
import { isNight, readDraftsCopy, readHistory, SEED_DIR, type Combo } from "./trials-night.ts";
import type { Lesson, TrialReview } from "./trials.ts";
import type { WorldSnapshot } from "../src/world.ts";

// ---- constants -------------------------------------------------------------------------------------------------------------

/** At most this many cases a night (the newest): the runner refuses a trial file of more (trials.ts TRIAL_CASE_MAX). */
export const LOO_CASE_MAX = 8;
/** A pair is judged only over at least this many shared cases (a verdict needs at least 2 cases too). */
export const LOO_PAIR_MIN = 2;
/** Runs per arm per case (one R0 block, as the trials). */
export const LOO_RUNS = 5;
/** No runner is STARTED within this long of the deadline: run.ts turns --until into a deadline when it starts, and one computed
 *  after 07:20 would be TOMORROW's 07:20 (epoch.ts untilDeadline rolls over). The nightly's trial_window keeps the same margin. */
export const LOO_START_MARGIN_MS = 5 * 60_000;

/** One stderr line, control characters replaced. */
const say = (m: string) => process.stderr.write(oneLineText(m) + "\n");
const ENTRY_RE = /^m[1-9]\d{0,8}$/;
const idNum = (id: string) => Number(id.slice(1));
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export const looDir = (evalDir: string) => path.join(evalDir, "loo");
export const looResultFile = (evalDir: string, night: string) => path.join(looDir(evalDir), `${night}.json`);
/** The runner writes <out>/runs/<night>/ (run.ts --trial with --out <eval>/loo). */
export const looRunsDir = (evalDir: string, night: string) => path.join(looDir(evalDir), "runs", night);

// ---- the trial engine, loaded on demand -------------------------------------------------------------------------------------

type Engine = {
	lessonsFrom: typeof import("./trials.ts").lessonsFrom; trialCases: typeof import("./trials.ts").trialCases; trialPrompts: typeof import("./trials.ts").trialPrompts;
	isOriginCase: typeof import("./trials.ts").isOriginCase; memoryLinesOfCase: typeof import("./replay.ts").memoryLinesOfCase; promptFor: typeof import("./replay.ts").promptFor;
	caseAt: typeof import("./replay.ts").caseAt; promptVersion: typeof import("./replay.ts").promptVersion; loadCaseWorld: typeof import("./world-replay.ts").loadCaseWorld; SCORER_VERSION: string;
};
let engine: Engine | null = null;
/** Load the trial engine (it needs the SITE_* environment). Idempotent. */
export async function loadEngine(): Promise<Engine> {
	if (engine) return engine;
	const T = await import("./trials.ts"), R = await import("./replay.ts"), W = await import("./world-replay.ts"), { SCORER_VERSION } = await import("./run.ts");
	engine = { lessonsFrom: T.lessonsFrom, trialCases: T.trialCases, trialPrompts: T.trialPrompts, isOriginCase: T.isOriginCase, memoryLinesOfCase: R.memoryLinesOfCase,
		promptFor: R.promptFor, caseAt: R.caseAt, promptVersion: R.promptVersion, loadCaseWorld: W.loadCaseWorld, SCORER_VERSION };
	return engine;
}
const eng = (): Engine => { if (!engine) throw new Error("the trial engine is not loaded (call loadEngine first)"); return engine; };

// ---- selection and prompts (pure once the engine is loaded) ----------------------------------------------------------------

/**
 * The two prompts of a removal: `full` (the case's full as-of memory, exactly the R0 memory replay's prompt) and `removed` (the
 * same with `l` taken out: the trial engine's "without" arm). null when `l` does not take part on `c`: it is not shown in the full
 * memory (not current at the case's time, not matching, or outranked), removing it changes nothing, the case is one it came from,
 * or the engine refuses to render it.
 */
export function removalPrompts(l: Lesson, c: Case, entries: readonly MemoryEntry[], world: WorldSnapshot | null): { full: string; removed: string } | null {
	const E = eng();
	try {
		const full = E.promptFor(c, E.memoryLinesOfCase(c, entries, world)).text;
		const tp = E.trialPrompts(l, c, entries, world);
		if (!tp.changed || tp.with !== full || tp.without === full) return null;
		if (E.isOriginCase(l, c, world)) return null;
		return { full, removed: tp.without };
	} catch { return null; }
}

export type LooCase = { id: string; lessons: string[] };
/**
 * The night's cases (see the header, step 2): `cases` must be OPEN cases only (the caller's set). Returns at most LOO_CASE_MAX
 * cases, newest first (replay.ts caseAt, ties by id), each with its participants by id number, and the participating lessons.
 */
export function looCases(lessons: readonly Lesson[], cases: readonly Case[], entries: readonly MemoryEntry[], review: TrialReview, worldOf: (c: Case) => WorldSnapshot | null): { cases: LooCase[]; lessons: Lesson[] } {
	const E = eng();
	const current = lessons.filter((l) => l.kind === "entry" && ENTRY_RE.test(l.id)).sort((a, b) => idNum(a.id) - idNum(b.id));
	const byId = new Map(cases.map((c) => [c.id, c]));
	const parts = new Map<string, string[]>();
	for (const l of current) {
		// trialCases gives the reviewed, matching, non-origin cases (no cap here: the night's cap is applied to the selection).
		for (const t of E.trialCases(l, cases, new Set(), review, Number.MAX_SAFE_INTEGER, worldOf)) {
			const c = byId.get(t.id);
			if (!c || !removalPrompts(l, c, entries, worldOf(c))) continue;
			parts.set(c.id, [...(parts.get(c.id) ?? []), l.id]);
		}
	}
	const t = (id: string) => { const at = E.caseAt(byId.get(id)!, worldOf(byId.get(id)!)); return at ? Date.parse(at) : -Infinity; };
	const picked = [...parts].filter(([, ls]) => ls.length >= 2).map(([id, ls]) => ({ id, lessons: ls, t: t(id) }))
		.sort((a, b) => b.t - a.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, LOO_CASE_MAX).map(({ id, lessons: ls }) => ({ id, lessons: ls }));
	const used = new Set(picked.flatMap((c) => c.lessons));
	return { cases: picked, lessons: current.filter((l) => used.has(l.id)) };
}

// ---- results -------------------------------------------------------------------------------------------------------------------

/** Per lesson, per case: the pass rate with the full memory and with the lesson removed. */
export type LooRates = Record<string, Record<string, { full: number; removed: number }>>;
export type Solo = { mean: number; lo: number; hi: number; n: number; night: string };
export type LooResults = { rates: LooRates; solo: Record<string, Solo | null> };
export type Band = { mean: number; lo: number; hi: number };
export type Pair = { a: string; b: string; n: number; joint: Band; sum: Band | null; interacting: boolean | null };

/**
 * The runner's lines of ONE lesson's removal as per-case rates (arm "with" = full, "without" = removed). Only lines of this trial,
 * hash and night, scored (never an aborted one), and only cases with the whole block (`runs` lines) in both arms.
 */
export function ratesFromLines(lines: readonly any[], want: { trial: string; hash: string; night: string }, runs = LOO_RUNS): Record<string, { full: number; removed: number }> {
	const by = new Map<string, { with: boolean[]; without: boolean[] }>();
	for (const l of lines) {
		if (!l || l.trial !== want.trial || l.lessonHash !== want.hash || l.night !== want.night || l.aborted !== undefined || typeof l.pass !== "boolean" || (l.variant !== "with" && l.variant !== "without") || typeof l.id !== "string") continue;
		const cell = by.get(l.id) ?? { with: [], without: [] };
		cell[l.variant as "with" | "without"].push(l.pass);
		by.set(l.id, cell);
	}
	const rate = (xs: boolean[]) => xs.filter(Boolean).length / xs.length;
	const out: Record<string, { full: number; removed: number }> = {};
	for (const [id, c] of [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) if (c.with.length === runs && c.without.length === runs) out[id] = { full: rate(c.with), removed: rate(c.without) };
	return out;
}

/** A lesson's effect in company: full minus removed, paired per case, seeded bootstrap interval; null with no case. */
export function inCompany(cells: Record<string, { full: number; removed: number }>, seed: number): (Band & { n: number }) | null {
	const ids = Object.keys(cells);
	if (!ids.length) return null;
	const d = pairedDiff(new Map(ids.map((id) => [id, cells[id].full])), new Map(ids.map((id) => [id, cells[id].removed])), seed);
	return { n: ids.length, mean: r3(d.mean), lo: r3(d.lo), hi: r3(d.hi) };
}

/** Floating-point slack when two bands are compared (rates are multiples of 1/5; sums of three such numbers drift). */
const EPS = 1e-9;

/**
 * The pairs (see the header, step 5): every pair of lessons in `results.rates` (by id number) that shares at least LOO_PAIR_MIN
 * cases. `joint` is the seeded bootstrap band of the per-case sum of the two removal effects; `sum` the two solo effects added (mean,
 * lo and hi each added); `interacting` true when the bands do not overlap, false when they do, null when a solo effect is missing.
 * PURE: no I/O. `seed` is mixed with the pair's ids, so each pair has its own fixed resampling.
 */
export function interactions(results: LooResults, seed: number): Pair[] {
	const ids = Object.keys(results.rates).filter((id) => ENTRY_RE.test(id)).sort((a, b) => idNum(a) - idNum(b));
	const out: Pair[] = [];
	for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
		const a = ids[i], b = ids[j], A = results.rates[a], B = results.rates[b];
		const shared = Object.keys(A).filter((c) => c in B).sort();
		if (shared.length < LOO_PAIR_MIN) continue;
		const joint = new Map(shared.map((c) => [c, (A[c].full - A[c].removed) + (B[c].full - B[c].removed)]));
		const jd = pairedDiff(joint, new Map(shared.map((c) => [c, 0])), (seed ^ seedOf(`${a}+${b}`)) >>> 0);
		const sa = results.solo[a], sb = results.solo[b];
		const sum = sa && sb ? { mean: sa.mean + sb.mean, lo: sa.lo + sb.lo, hi: sa.hi + sb.hi } : null;
		const interacting = sum ? jd.hi < sum.lo - EPS || jd.lo > sum.hi + EPS : null;
		out.push({ a, b, n: shared.length, joint: { mean: r3(jd.mean), lo: r3(jd.lo), hi: r3(jd.hi) }, sum: sum ? { mean: r3(sum.mean), lo: r3(sum.lo), hi: r3(sum.hi) } : null, interacting });
	}
	return out;
}

/** The interacting pairs as entry ids joined with "+" (the LOG line's words). */
export const interactingIds = (pairs: readonly Pair[]): string[] => pairs.filter((p) => p.interacting === true).map((p) => `${p.a}+${p.b}`);

// ---- solo effects from the trials ------------------------------------------------------------------------------------------

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const sameCombo = (h: Combo, c: Combo) => h.model === c.model && h.promptVersion === c.promptVersion && h.scorer === c.scorer && h.epoch === c.epoch;

/**
 * A lesson's solo effect (see the header, step 4), or null: no history line for this id and hash under `combo` with a verdict other
 * than untested, or its night's plan and marker cannot be read, do not belong to it, or carry no open figures.
 */
export function soloEffect(evalDir: string, id: string, hash: string, combo: Combo): Solo | null {
	const hs = readHistory(evalDir).filter((h) => h.id === id && h.hash === hash && h.verdict !== "untested" && sameCombo(h, combo));
	if (!hs.length) return null;
	const night = hs.map((h) => h.night).sort().at(-1)!;
	const dir = path.join(evalDir, "trials", "runs", night);
	// The measurement that gave the verdict: its plan item (twins share one, ruling T3c), else the lesson's own id.
	let itemId = id;
	try {
		const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
		const it = (Array.isArray(plan?.items) ? plan.items : []).find((x: any) => x?.id === id || (Array.isArray(x?.members) && x.members.includes(id)));
		if (it && typeof it.id === "string" && /^[dm][1-9]\d{0,8}$/.test(it.id)) itemId = it.id;
	} catch { /* no plan: the lesson's own marker */ }
	let m: any;
	try { m = JSON.parse(fs.readFileSync(path.join(dir, `${itemId}.complete.json`), "utf8")); } catch { return null; }
	if (!m || m.version !== 1 || m.trial !== itemId || m.night !== night || m.lessonHash !== hash || !sameCombo(m, combo)) return null;
	const o = m.verdict?.open;
	if (!o || !Number.isSafeInteger(o.n) || o.n < 1 || !finite(o.mean) || !finite(o.lo) || !finite(o.hi)) return null;
	return { mean: o.mean, lo: o.lo, hi: o.hi, n: o.n, night };
}

// ---- the result file ---------------------------------------------------------------------------------------------------------

export type LooStatus = "ok" | "partial" | "none" | "off" | "cut" | "stopped" | "failed";
export type LooResult = {
	version: 1; night: string; at: string; status: LooStatus; why?: string; cases: number;
	lessons: Record<string, { cases: number; exit: number | null; inCompany: (Band & { n: number }) | null; solo: Solo | null }>;
	pairs: Pair[]; interacting: string[];
} & Partial<Combo>;

function dir700(d: string): void { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); fs.chmodSync(d, 0o700); }
function writeResult(evalDir: string, r: LooResult): void {
	dir700(looDir(evalDir));
	writeAtomic600(looResultFile(evalDir, r.night), JSON.stringify(r, null, 2) + "\n");
}

// ---- the command line --------------------------------------------------------------------------------------------------------

type Opts = { evalDir: string; night: string; model: string; until: string; entries: string; drafts: string; pv?: string; worldDir: string; seedDir: string };

/** The runner command: `zsh run.sh`, or EVAL_LOO_RUN_CMD in a dry run only (split on spaces; the tests' run.ts). */
function runnerCmd(): string[] {
	if (process.env.EVAL_DRYRUN === "1" && process.env.EVAL_LOO_RUN_CMD) return process.env.EVAL_LOO_RUN_CMD.split(/\s+/).filter(Boolean);
	return ["zsh", path.join(import.meta.dirname, "run.sh")];
}

// The runner in hand and the signal that asked us to stop. The handlers are installed only when this file runs as a program (the
// command line below): an importer (a test) keeps the default behaviour of TERM, HUP and INT.
let child: ChildProcess | null = null;
let stopping: string | null = null;

/** Run one runner to its end; its stderr goes to `errFile` (mode 600), never to ours (it names cases). Resolves to the exit code. */
function runOne(cmd: string[], args: string[], errFile: string): Promise<number> {
	return new Promise((ok) => {
		const fd = fs.openSync(errFile, "w", 0o600);
		fs.fchmodSync(fd, 0o600);
		let p: ChildProcess;
		try { p = spawn(cmd[0], [...cmd.slice(1), ...args], { stdio: ["ignore", "ignore", fd], env: process.env }); }
		catch { fs.closeSync(fd); ok(127); return; }
		child = p;
		p.on("error", () => { /* "close" follows with a code */ });
		p.on("close", (code, signal) => { child = null; fs.closeSync(fd); ok(code ?? (signal ? 143 : 1)); });
	});
}

/** Each opened world snapshot once; world-replay.ts's warnings (they name a case and a snapshot) are held back and counted. */
function worldLoader(dir: string): { worldOf: (c: Case) => WorldSnapshot | null; held: () => number } {
	const E = eng();
	const cache = new Map<string, WorldSnapshot | null>();
	let held = 0;
	return {
		worldOf: (c) => {
			if (!cache.has(c.id)) {
				const write = process.stderr.write;
				(process.stderr as any).write = () => { held++; return true; };
				try { cache.set(c.id, E.loadCaseWorld(c, dir).world); } finally { (process.stderr as any).write = write; }
			}
			return cache.get(c.id)!;
		},
		held: () => held,
	};
}

async function run(o: Opts): Promise<{ code: number; result: LooResult }> {
	const at = () => new Date().toISOString();
	const base = { version: 1 as const, night: o.night, cases: 0, lessons: {}, pairs: [], interacting: [] };
	// Any older result of the same night goes first, so a crash leaves no result rather than a stale one.
	fs.rmSync(looResultFile(o.evalDir, o.night), { force: true });
	if (!readExperiments(o.evalDir, say).e5) return { code: 0, result: { ...base, at: at(), status: "off", why: "e5 off" } };
	const E = await loadEngine();
	const now = new Date();
	// EVAL_UNTIL_NOW (tests only, honoured only with EVAL_DRYRUN=1, as run.ts takes it): the instant --until counts from, so a test
	// can place the deadline in the past (a cut) or far ahead (no flake when the suite runs at 07:15-07:20).
	const untilNow = process.env.EVAL_DRYRUN === "1" && Number(process.env.EVAL_UNTIL_NOW) > 0 ? new Date(Number(process.env.EVAL_UNTIL_NOW)) : now;
	const deadline = untilDeadline(untilNow, o.until);
	/** The clock the margin is checked against: the real one, moved by the test's offset when EVAL_UNTIL_NOW is honoured. */
	const clock = () => untilNow.getTime() + (Date.now() - now.getTime());
	const combo: Combo = { model: o.model, promptVersion: o.pv ?? E.promptVersion(), scorer: E.SCORER_VERSION, epoch: activeEpoch(o.evalDir, now) };
	const entries = loadMemoryCopy(o.entries);
	const lessons = E.lessonsFrom(readDraftsCopy(o.drafts, o.entries, now), entries);

	// The case set as the trials load it, OPEN cases only (header, step 1). Loader messages name files (a case file's name is its
	// id): a fault is said in fixed words.
	let loaded: Case[], labels: Map<string, Label>;
	try { loaded = [...loadCases(o.seedDir), ...loadCases(path.join(o.evalDir, "cases", "open"))]; }
	catch { throw new Error("a case file in the cases folders cannot be read"); }
	try { labels = new Map<string, Label>([...loadLabels(path.join(o.seedDir, "labels", "labels.json")), ...loadLabels(path.join(o.evalDir, LABELS_FILE))]); }
	catch { throw new Error("a labels file cannot be read"); }
	const manifest = readEpoch(o.evalDir, combo.epoch);
	if (!manifest) say(`loo: no epoch manifest for ${combo.epoch}: no cases tonight`);
	const open = new Set((manifest?.cases ?? []).filter((k) => !k.sealed).map((k) => k.id));
	const caseSet = loaded.filter((c) => open.has(c.id));
	const wl = worldLoader(o.worldDir);
	const sel = looCases(lessons, caseSet, entries, { labels, spot: readSpotChecks(path.join(o.evalDir, SPOT_FILE)) }, wl.worldOf);
	if (wl.held()) say(`loo: ${wl.held()} world snapshot warning(s) withheld (they name cases)`);
	const head = { ...base, ...combo, cases: sel.cases.length };
	if (!sel.cases.length) return { code: 0, result: { ...head, at: at(), status: "none", why: "no case matched by two lessons" } };
	say(`loo: ${sel.cases.length} case(s), ${sel.lessons.length} lesson(s): ${sel.lessons.map((l) => l.id).join(", ")}`);

	const runs = looRunsDir(o.evalDir, o.night), specs = path.join(runs, "specs");
	dir700(runs); dir700(specs);
	const cmd = runnerCmd();
	const labelsFile = path.join(o.evalDir, LABELS_FILE);
	const lessonOut: LooResult["lessons"] = {};
	const rates: LooRates = {};
	let status: LooStatus = "ok", why: string | undefined;
	for (const l of sel.lessons) {
		const ids = sel.cases.filter((c) => c.lessons.includes(l.id)).map((c) => c.id);
		lessonOut[l.id] = { cases: ids.length, exit: null, inCompany: null, solo: soloEffect(o.evalDir, l.id, l.hash, combo) };
		if (stopping) { status = "stopped"; why = `stopped by ${stopping}`; break; }
		if (clock() >= deadline.getTime() - LOO_START_MARGIN_MS) { status = "cut"; why = `cut at ${o.until}`; break; }
		const spec = path.join(specs, `${l.id}.json`);
		writeAtomic600(spec, JSON.stringify({ version: 1, night: o.night, entries: path.resolve(o.entries), lesson: l, cases: ids }) + "\n");
		const args = ["--trial", spec, "--cases", path.join(o.evalDir, "cases", "open"), ...(fs.existsSync(labelsFile) ? ["--labels", labelsFile] : []),
			"--model", o.model, "--until", o.until, "--out", looDir(o.evalDir), "--eval-dir", o.evalDir, "--world", o.worldDir];
		const rc = await runOne(cmd, args, path.join(runs, `${l.id}.err`));
		lessonOut[l.id].exit = rc;
		say(`loo: ${l.id}: exit ${rc}`);
		if (stopping) { status = "stopped"; why = `stopped by ${stopping}`; break; }
		if (rc === 6) { status = "cut"; why = `cut at ${o.until}`; break; }
		if (rc === 3 || rc === 5) { status = "stopped"; why = "the agent was busy or unreadable"; break; }
		if (rc !== 0) { status = "partial"; continue; }
		// Only a whole trial counts: its marker (written last by the runner) for this lesson, night, hash and combination.
		let m: any;
		try { m = JSON.parse(fs.readFileSync(path.join(runs, `${l.id}.complete.json`), "utf8")); } catch { m = null; }
		if (!m || m.version !== 1 || m.trial !== l.id || m.night !== o.night || m.lessonHash !== l.hash || !sameCombo(m, combo)) { status = "partial"; say(`loo: ${l.id}: no matching completion marker`); continue; }
		let lines: any[] = [];
		try { lines = fs.readFileSync(path.join(runs, `${l.id}.jsonl`), "utf8").split("\n").filter(Boolean).map((x) => { try { return JSON.parse(x); } catch { return null; } }); } catch { lines = []; }
		rates[l.id] = ratesFromLines(lines, { trial: l.id, hash: l.hash, night: o.night }, Number.isSafeInteger(m.runs) ? m.runs : LOO_RUNS);
		lessonOut[l.id].inCompany = inCompany(rates[l.id], seedOf(`${l.id}|loo|${o.night}`));
	}
	if (status !== "ok" && status !== "partial" && Object.keys(lessonOut).length < sel.lessons.length) why = `${why}; after ${Object.keys(rates).length} of ${sel.lessons.length} lessons`;
	const solo = Object.fromEntries(Object.keys(rates).map((id) => [id, lessonOut[id].solo]));
	const pairs = interactions({ rates, solo }, seedOf(`loo|${o.night}`));
	const result: LooResult = { ...head, at: at(), status, ...(why ? { why } : status === "partial" ? { why: "a lesson's removal did not finish" } : {}), lessons: lessonOut, pairs, interacting: interactingIds(pairs) };
	return { code: stopping ? 143 : status === "cut" ? 6 : 0, result };
}

if (import.meta.main) {
	for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
		// A signal is passed on to the runner in hand (it stops between runs and writes no marker), then the result says stopped.
		process.on(sig, () => { stopping = sig; try { child?.kill("SIGTERM"); } catch { /* gone */ } });
	}
	const argv = process.argv.slice(2);
	const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
	const evalDir = get("--eval-dir") ?? path.join(os.homedir(), ".local", "share", "vmh000-xcpng", "eval");
	const night = get("--night"), model = get("--model"), entries = get("--entries"), drafts = get("--drafts"), until = get("--until") ?? "07:20";
	let ok = !!night && isNight(night) && !!model && !!entries && !!drafts;
	try { untilDeadline(new Date(), until); } catch { ok = false; }
	if (!ok) { say("loo: usage: loo.ts --eval-dir <dir> --night <YYYY-MM-DD> --model <id> --until HH:MM --entries <copy> --drafts <copy> [--pv <v>] [--world <dir>] [--seed-dir <dir>]"); process.exit(64); }
	const o: Opts = { evalDir, night: night!, model: model!, until, entries: entries!, drafts: drafts!, pv: get("--pv") || undefined,
		worldDir: get("--world") ?? path.join(evalDir, "world"), seedDir: get("--seed-dir") ?? SEED_DIR };
	let code = 1;
	try {
		const r = await run(o);
		writeResult(evalDir, r.result);
		const x = r.result;
		const judged = x.pairs.filter((p) => p.interacting !== null).length;
		console.log(JSON.stringify({ status: x.status, cases: x.cases, lessons: Object.keys(x.lessons).length, pairs: x.pairs.length, judged, interacting: x.interacting.length }));
		say(x.status === "off" ? "loo: done: off (e5 off)"
			: `loo: done: ${x.status === "ok" ? "" : `${x.status}${x.why ? ` (${x.why})` : ""}; `}${x.cases} case(s), ${Object.keys(x.lessons).length} lesson(s), ${judged} pair(s) judged; interacting: ${x.interacting.length ? x.interacting.join(", ") : "none"}`);
		code = r.code;
	} catch (e: any) {
		// stderr reaches the job log (outside the eval folder) and a module's message could quote a case or a lesson: a FIXED line,
		// the detail in <eval>/loo/last-error.txt (mode 600, folder 700), and a result that says failed.
		try {
			dir700(looDir(evalDir));
			writeAtomic600(path.join(looDir(evalDir), "last-error.txt"), `${new Date().toISOString()} ${oneLineText(e?.message ?? e).slice(0, 2000)}\n`);
			writeResult(evalDir, { version: 1, night: o.night, at: new Date().toISOString(), status: "failed", why: "see last-error.txt", cases: 0, lessons: {}, pairs: [], interacting: [] });
		} catch { /* the fixed line still goes out */ }
		say("loo: failed");
		code = 1;
	}
	process.exit(code);
}
