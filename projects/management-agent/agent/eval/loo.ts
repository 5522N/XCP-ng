// loo.ts: experiment E5, the weekly leave-one-out over all confirmed lessons (RSI R1 Task 13; design
// docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md section 10 E5; plan Global Constraints, the E5 line: "Saturday
// nights only, replacing the trial step; report only"; coordinator's rulings T13b and T13c).
//
// The question: do two confirmed lessons interact? When two lessons sit in the same CONFIRMED MEMORY section they may cover the
// same ground (redundant: removing either alone costs nothing, removing both costs a lot) or pull against each other. On Saturday
// nights (experiment e5 on) the nightly runs this instead of the trial step.
//
//   node agent/eval/loo.ts --eval-dir <dir> --night <YYYY-MM-DD> --model <id> --until 07:20 --entries <copy> --drafts <copy>
//        [--pv <prompt version>] [--world <dir>] [--seed-dir <dir>]
//
// What it does, in order:
//   1. The case set as the trials see it (the tracked seed cases and <eval>/cases/open, restricted to the epoch manifest), OPEN cases
//      only: E5 is report only, and sealed cases are not used at all (so none is ever listed or named, not even in an aggregate).
//   2. The participants (looCases): only CURRENT confirmed entries (lessonsFrom kind "entry", ids m<n>; no draft, no suspended
//      entry). Entry L takes part on case c when it is SHOWN in c's full as-of memory and removing it changes the prompt, and c is
//      not one L came from (loo-arms.ts takesPart). A case is selected when at least two entries take part; at most LOO_CASE_MAX
//      cases, the newest (replay.ts caseAt). The case must count as reviewed (R0's rule, through trials.ts trialCases).
//   3. ONE runner (run.ts --loo, through run.sh; ruling T13c) runs every ARM of every selected case (loo-arms.ts): the full as-of
//      memory ONCE per case, each single removal, and each pair removed together (ruling T13b), 5 runs each; newest cases first, and
//      per case the single removals before the pair arms. Output goes to <eval>/loo/runs/<night>/ (loo.jsonl, loo.complete.json; the
//      runner's stderr in loo.err; the spec in specs/loo.json), never to <eval>/trials/: the broker reads trials/latest.json and acts
//      on it, and E5 must never act.
//   4. Per case and arm, the pass rate over the arm's whole block (exactly 5 scored runs; anything less is unfinished). Per lesson,
//      its removal effect in company: full minus removed, paired per case, seeded interval (stats.ts pairedDiff,
//      seedOf("<id>|loo|<night>")). Per pair (a, b) that takes part together on at least one case, over its shared cases:
//         x = [full - (full-a-b)] - ([full - (full-a)] + [full - (full-b)])      (= (full-a) + (full-b) - full - (full-a-b))
//      the joint effect of removing both minus the sum of the single effects. Its interval is a TWO-LEVEL seeded bootstrap (ruling
//      T13f, twoLevelInterval): resample the shared cases, then, within each resampled case, resample each of its four arms' runs
//      (full, -a, -b, -a-b) independently, LOO_RESAMPLES times, 95 % percentile band; seedOf("loo|<night>") mixed with the pair's
//      ids. A case-only bootstrap ignores run-to-run noise, and each x adds four 5-run rates (the review measured 18-40 % false
//      "interacting" at 2-3 cases under the null). INTERACTING when the band lies wholly above or wholly below 0. NOT JUDGED
//      (interacting null, `why`) when any arm of any shared case is unfinished (the 07:20 deadline, a failed run: never a partial
//      verdict), or when fewer than LOO_PAIR_MIN (3, ruling T13f) cases are shared. eval-loo-test.ts pins the false-interacting rate
//      of additive pairs with run noise at 3 cases at no more than 10 % in a seeded simulation.
//   5. The result <eval>/loo/<night>.json (folder 700, file 600, atomic, written LAST, after the runner: the done file, as
//      eval/lab/'s done.json): status (ok | partial | none | off | cut | stopped | failed), the night's combination, the count of
//      cases, per lesson its case count and in-company figures, the pairs and the interacting ids ("m3+m7"). It names no case and
//      holds no case, alert, lesson or model text. The nightly's LOG line takes the clause from it (nightly.ts looClause); the
//      digest does not (controller's ruling T13a: the container cannot read the Mac's eval folder).
//
// Report only: nothing here files a draft, suspends, retracts, writes the memory, calls the broker or writes the trials' files. The
// only network traffic is the runner's own (the model, through the LLM proxy, and the agent's busy flag).
//
// stdout: ONE JSON line of counts. stderr: lines that start with "loo:" (fixed words, counts, entry ids; never a case id, model
// text or the runner's own lines, which go to loo.err in the eval folder). The last line is "loo: done: ..." on a normal end.
// Exit: 0 (ok, partial, none, off), 6 (cut at --until), 64 (bad arguments), 1 (failed: the detail in <eval>/loo/last-error.txt),
// 143 (TERM, HUP or INT: passed on to the runner, the result says stopped).
//
// The runner: `zsh run.sh` (the nightly's tokens and SITE_* come with the environment; run.sh loads them again as for any trial).
// EVAL_LOO_RUN_CMD replaces it, and EVAL_UNTIL_NOW moves the clock the deadline counts from, ONLY when EVAL_DRYRUN=1 (the tests:
// run.ts itself against fake servers).
//
// Imports at load: node built-ins and light eval modules (no SITE_* values needed); the trial engine, loo-arms.ts, run.ts and
// replay.ts load the agent's prompt stack, which needs SITE_*, so they are loaded by loadEngine() (main, and the tests). This file
// imports neither nightly.ts nor lab.ts directly (RSI R1 Task 12's lesson: a child the nightly runs must not form an import cycle
// with nightly.ts).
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
import { isNight, readDraftsCopy, SEED_DIR, type Combo } from "./trials-night.ts";
import type { Lesson, TrialReview } from "./trials.ts";
import type { WorldSnapshot } from "../src/world.ts";

// ---- constants -------------------------------------------------------------------------------------------------------------

/** At most this many cases a night (the newest); the same number as loo-arms.ts LOO_CASE_MAX, which the runner enforces. */
export const LOO_CASE_MAX = 8;
/** A pair is judged only over at least this many shared cases (ruling T13f: at 2 the interval can only say "same sign twice"). */
export const LOO_PAIR_MIN = 3;
/** Resamples of the two-level bootstrap (as stats.ts DEFAULT_RESAMPLES). */
export const LOO_RESAMPLES = 2000;
/** Runs per arm per case (one R0 block, as the trials). */
export const LOO_RUNS = 5;
/** The runner is not STARTED within this long of the deadline: run.ts turns --until into a deadline when it starts, and one
 *  computed after 07:20 would be TOMORROW's 07:20 (epoch.ts untilDeadline rolls over). The nightly's trial_window keeps the same. */
export const LOO_START_MARGIN_MS = 5 * 60_000;

/** One stderr line, control characters replaced. */
const say = (m: string) => process.stderr.write(oneLineText(m) + "\n");
const ENTRY_RE = /^m[1-9]\d{0,8}$/;
const idNum = (id: string) => Number(id.slice(1));
const byNum = (a: string, b: string) => idNum(a) - idNum(b);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export const looDir = (evalDir: string) => path.join(evalDir, "loo");
export const looResultFile = (evalDir: string, night: string) => path.join(looDir(evalDir), `${night}.json`);
/** The runner writes <out>/runs/<night>/ (run.ts --loo with --out <eval>/loo). */
export const looRunsDir = (evalDir: string, night: string) => path.join(looDir(evalDir), "runs", night);
/** An arm's key, as loo-arms.ts armKey: "full", "-m3", "-m3-m7" (ids in number order). Kept here so the pure analysis needs no engine. */
export const armKey = (removed: readonly string[]): string => (removed.length ? [...removed].sort(byNum).map((id) => `-${id}`).join("") : "full");

// ---- the trial engine and the arms, loaded on demand ------------------------------------------------------------------------

type Engine = {
	lessonsFrom: typeof import("./trials.ts").lessonsFrom; trialCases: typeof import("./trials.ts").trialCases;
	takesPart: typeof import("./loo-arms.ts").takesPart; armPrompt: typeof import("./loo-arms.ts").armPrompt;
	memoryLinesOfCase: typeof import("./replay.ts").memoryLinesOfCase; promptFor: typeof import("./replay.ts").promptFor;
	caseAt: typeof import("./replay.ts").caseAt; promptVersion: typeof import("./replay.ts").promptVersion; loadCaseWorld: typeof import("./world-replay.ts").loadCaseWorld; SCORER_VERSION: string;
};
let engine: Engine | null = null;
/** Load the trial engine and the arms (they need the SITE_* environment). Idempotent. */
export async function loadEngine(): Promise<Engine> {
	if (engine) return engine;
	const T = await import("./trials.ts"), A = await import("./loo-arms.ts"), R = await import("./replay.ts"), W = await import("./world-replay.ts"), { SCORER_VERSION } = await import("./run.ts");
	engine = { lessonsFrom: T.lessonsFrom, trialCases: T.trialCases, takesPart: A.takesPart, armPrompt: A.armPrompt, memoryLinesOfCase: R.memoryLinesOfCase,
		promptFor: R.promptFor, caseAt: R.caseAt, promptVersion: R.promptVersion, loadCaseWorld: W.loadCaseWorld, SCORER_VERSION };
	return engine;
}
const eng = (): Engine => { if (!engine) throw new Error("the trial engine is not loaded (call loadEngine first)"); return engine; };

// ---- selection (pure once the engine is loaded) ------------------------------------------------------------------------------

/** The full and the single-removal prompt of `l` on `c` (loo-arms.ts), or null when `l` does not take part on `c` (takesPart). */
export function removalPrompts(l: Lesson, c: Case, entries: readonly MemoryEntry[], world: WorldSnapshot | null): { full: string; removed: string } | null {
	const E = eng();
	if (!E.takesPart(l, c, entries, world)) return null;
	return { full: E.armPrompt(c, entries, world, []).text, removed: E.armPrompt(c, entries, world, [l.id]).text };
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
			if (!c || !E.takesPart(l, c, entries, worldOf(c))) continue;
			parts.set(c.id, [...(parts.get(c.id) ?? []), l.id]);
		}
	}
	const t = (id: string) => { const at = E.caseAt(byId.get(id)!, worldOf(byId.get(id)!)); return at ? Date.parse(at) : -Infinity; };
	const picked = [...parts].filter(([, ls]) => ls.length >= 2).map(([id, ls]) => ({ id, lessons: ls, t: t(id) }))
		.sort((a, b) => b.t - a.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, LOO_CASE_MAX).map(({ id, lessons: ls }) => ({ id, lessons: ls }));
	const used = new Set(picked.flatMap((c) => c.lessons));
	return { cases: picked, lessons: current.filter((l) => used.has(l.id)) };
}

// ---- results (pure) ------------------------------------------------------------------------------------------------------------

/** Per case, per arm key: the arm's whole block as passes `k` of `n` runs (an arm with fewer scored runs is absent: unfinished).
 *  The counts, not only the rate, so the bootstrap can resample the runs (ruling T13f). */
export type Cell = { k: number; n: number };
export type LooCells = Record<string, Record<string, Cell>>;
const rateOf = (c: Cell) => c.k / c.n;
export type Band = { mean: number; lo: number; hi: number };
export type Pair = { a: string; b: string; n: number; interaction: Band | null; interacting: boolean | null; why?: "unfinished" | "too few cases" };

/**
 * The runner's lines as cells: only lines of the leave-one-out (`loo: true`) of this night and combination, scored (never an aborted
 * one), and only arms with exactly `runs` scored lines (a cut arm is left out).
 */
export function cellsFromLines(lines: readonly any[], want: { night: string } & Combo, runs = LOO_RUNS): LooCells {
	const by = new Map<string, Map<string, boolean[]>>();
	for (const l of lines) {
		if (!l || l.loo !== true || l.night !== want.night || l.model !== want.model || l.promptVersion !== want.promptVersion || l.scorer !== want.scorer || l.epoch !== want.epoch) continue;
		if (l.aborted !== undefined || typeof l.pass !== "boolean" || typeof l.id !== "string" || typeof l.arm !== "string") continue;
		const c = by.get(l.id) ?? new Map<string, boolean[]>();
		c.set(l.arm, [...(c.get(l.arm) ?? []), l.pass]);
		by.set(l.id, c);
	}
	const out: LooCells = {};
	for (const [id, arms] of [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		const row: Record<string, Cell> = {};
		for (const [k, xs] of arms) if (xs.length === runs) row[k] = { k: xs.filter(Boolean).length, n: xs.length };
		if (Object.keys(row).length) out[id] = row;
	}
	return out;
}

/** A lesson's removal effect in company: full minus removed over the cases where both arms finished; null with none. */
export function inCompany(cases: readonly LooCase[], cells: LooCells, id: string, seed: number): (Band & { n: number }) | null {
	const done = cases.filter((c) => c.lessons.includes(id) && cells[c.id]?.full !== undefined && cells[c.id]?.[armKey([id])] !== undefined).map((c) => c.id);
	if (!done.length) return null;
	const d = pairedDiff(new Map(done.map((c) => [c, rateOf(cells[c].full)])), new Map(done.map((c) => [c, rateOf(cells[c][armKey([id])])])), seed);
	return { n: done.length, mean: r3(d.mean), lo: r3(d.lo), hi: r3(d.hi) };
}

/** mulberry32, as stats.ts uses it (stats.ts is part of SCORER_VERSION and is not edited): uniform in [0, 1), seeded. */
function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** One case's four arms of a pair: full, -a, -b, -a-b. */
export type PairCase = { F: Cell; A: Cell; B: Cell; AB: Cell };
const xOf = (F: number, A: number, B: number, AB: number) => (F - AB) - ((F - A) + (F - B));

/**
 * Ruling T13f: the two-level seeded bootstrap of mean x over `cases`. Each resample draws the cases with replacement; for each drawn
 * case each arm's n runs are drawn with replacement from its own runs (k passes of n: each draw passes with probability k/n), the
 * four arms independently, and the full arm's resampled rate is used for all three of its places in x. `mean` is the observed mean
 * x; lo and hi the 2.5 % and 97.5 % points. Equal, certain cells (every rate 0 or 1, every case alike) give lo = hi = mean. PURE.
 */
export function twoLevelInterval(cases: readonly PairCase[], seed: number, resamples = LOO_RESAMPLES): Band {
	const m = cases.length;
	if (!m) return { mean: 0, lo: 0, hi: 0 };
	const mean = cases.reduce((s, c) => s + xOf(rateOf(c.F), rateOf(c.A), rateOf(c.B), rateOf(c.AB)), 0) / m;
	const rand = rng(seed);
	const draw = (c: Cell) => { const p = c.k / c.n; let s = 0; for (let i = 0; i < c.n; i++) if (rand() < p) s++; return s / c.n; };
	const means: number[] = [];
	for (let r = 0; r < Math.max(1, resamples); r++) {
		let sum = 0;
		for (let j = 0; j < m; j++) { const c = cases[Math.floor(rand() * m)]; sum += xOf(draw(c.F), draw(c.A), draw(c.B), draw(c.AB)); }
		means.push(sum / m);
	}
	means.sort((a, b) => a - b);
	const at = (q: number) => means[Math.min(means.length - 1, Math.max(0, Math.floor(q * means.length)))];
	return { mean, lo: at(0.025), hi: at(0.975) };
}

/**
 * The pairs (see the header, step 4): every pair of participants that takes part together on at least one case, by id number.
 * `n` counts the shared cases. Not judged ("unfinished") when any of the four arms of any shared case is missing from `cells`, or
 * ("too few cases") with fewer than LOO_PAIR_MIN shared cases; else `interaction` is the two-level seeded interval of x
 * (twoLevelInterval) and `interacting` says whether it lies wholly above or below 0. PURE. `seed` is mixed with the pair's ids, so each pair has its own resampling.
 */
export function interactions(cases: readonly LooCase[], cells: LooCells, seed: number): Pair[] {
	const ids = [...new Set(cases.flatMap((c) => c.lessons))].filter((id) => ENTRY_RE.test(id)).sort(byNum);
	const out: Pair[] = [];
	for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
		const a = ids[i], b = ids[j];
		const shared = cases.filter((c) => c.lessons.includes(a) && c.lessons.includes(b)).map((c) => c.id);
		if (!shared.length) continue;
		const keys = ["full", armKey([a]), armKey([b]), armKey([a, b])];
		if (!shared.every((c) => keys.every((k) => cells[c]?.[k] !== undefined))) { out.push({ a, b, n: shared.length, interaction: null, interacting: null, why: "unfinished" }); continue; }
		if (shared.length < LOO_PAIR_MIN) { out.push({ a, b, n: shared.length, interaction: null, interacting: null, why: "too few cases" }); continue; }
		const [F, A, B, AB] = keys;
		const d = twoLevelInterval(shared.map((c) => ({ F: cells[c][F], A: cells[c][A], B: cells[c][B], AB: cells[c][AB] })), (seed ^ seedOf(`${a}+${b}`)) >>> 0);
		out.push({ a, b, n: shared.length, interaction: { mean: r3(d.mean), lo: r3(d.lo), hi: r3(d.hi) }, interacting: d.lo > 0 || d.hi < 0 });
	}
	return out;
}

/** The interacting pairs as entry ids joined with "+" (the LOG line's words). */
export const interactingIds = (pairs: readonly Pair[]): string[] => pairs.filter((p) => p.interacting === true).map((p) => `${p.a}+${p.b}`);

// ---- the result file ---------------------------------------------------------------------------------------------------------

export type LooStatus = "ok" | "partial" | "none" | "off" | "cut" | "stopped" | "failed";
export type LooResult = {
	version: 1; night: string; at: string; status: LooStatus; why?: string; cases: number; exit?: number;
	lessons: Record<string, { cases: number; inCompany: (Band & { n: number }) | null }>;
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
/** Ends a stop-aware wait at once when a signal arrives (the planning pause below). */
let wake: (() => void) | null = null;

/** Run the runner to its end; its stderr goes to `errFile` (mode 600), never to ours (it names cases). Resolves to the exit code. */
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
	// I1 (fix round 1): a stop signal is honoured at every await before the runner starts, never only after it returns.
	if (stopping) return { code: 143, result: { ...base, at: at(), status: "stopped", why: `stopped by ${stopping} before the runner started` } };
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
	const arms = sel.cases.reduce((n, c) => n + 1 + c.lessons.length + (c.lessons.length * (c.lessons.length - 1)) / 2, 0);
	say(`loo: ${sel.cases.length} case(s), ${sel.lessons.length} lesson(s) (${sel.lessons.map((l) => l.id).join(", ")}), ${arms} arm(s) of ${LOO_RUNS} run(s)`);

	const runs = looRunsDir(o.evalDir, o.night), specs = path.join(runs, "specs");
	dir700(runs); dir700(specs);
	let status: LooStatus = "ok", why: string | undefined, exit: number | undefined;
	// The planning above is synchronous, so a signal that came during it is delivered only now: yield to the event loop once (and,
	// in a dry run, wait EVAL_LOO_PLAN_PAUSE_MS: the tests' window to send a signal in the planning phase), then look.
	await new Promise((r) => setImmediate(r));
	const pause = process.env.EVAL_DRYRUN === "1" ? Number(process.env.EVAL_LOO_PLAN_PAUSE_MS) : 0;
	if (pause > 0 && !stopping) {
		await new Promise<void>((r) => { const t = setTimeout(r, Math.min(pause, 60_000)); wake = () => { clearTimeout(t); r(); }; });
		wake = null;
	}
	if (stopping) { status = "stopped"; why = `stopped by ${stopping} before the runner started`; }
	else if (clock() >= deadline.getTime() - LOO_START_MARGIN_MS) { status = "cut"; why = `cut at ${o.until} before the runner started`; }
	else {
		const spec = path.join(specs, "loo.json");
		writeAtomic600(spec, JSON.stringify({ version: 1, kind: "loo", night: o.night, entries: path.resolve(o.entries), lessons: sel.lessons, cases: sel.cases }) + "\n");
		const labelsFile = path.join(o.evalDir, LABELS_FILE);
		const args = ["--loo", spec, "--cases", path.join(o.evalDir, "cases", "open"), ...(fs.existsSync(labelsFile) ? ["--labels", labelsFile] : []),
			"--model", o.model, "--until", o.until, "--out", looDir(o.evalDir), "--eval-dir", o.evalDir, "--world", o.worldDir];
		exit = await runOne(runnerCmd(), args, path.join(runs, "loo.err"));
		say(`loo: runner exit ${exit}`);
		if (stopping) { status = "stopped"; why = `stopped by ${stopping}`; }
		else if (exit === 6) { status = "cut"; why = `cut at ${o.until}`; }
		else if (exit === 3 || exit === 5) { status = "stopped"; why = "the agent was busy or unreadable"; }
		else if (exit === 2) { status = "partial"; why = "a run was not scored; the arms after it did not run"; }
		else if (exit !== 0) { status = "failed"; why = `the runner ended with exit ${exit}`; }
	}
	// Whatever finished counts, arm by arm; a pair with any unfinished arm is not judged (never a partial verdict).
	let lines: any[] = [];
	try { lines = fs.readFileSync(path.join(runs, "loo.jsonl"), "utf8").split("\n").filter(Boolean).map((x) => { try { return JSON.parse(x); } catch { return null; } }); } catch { lines = []; }
	// The runner empties loo.jsonl when it starts; when it never started tonight (a stop or the margin) any file there is an
	// earlier run's of the same night and is not read.
	if (exit === undefined) lines = [];
	const cells = cellsFromLines(lines, { night: o.night, ...combo });
	const lessonOut: LooResult["lessons"] = {};
	for (const l of sel.lessons) lessonOut[l.id] = { cases: sel.cases.filter((c) => c.lessons.includes(l.id)).length, inCompany: inCompany(sel.cases, cells, l.id, seedOf(`${l.id}|loo|${o.night}`)) };
	const pairs = interactions(sel.cases, cells, seedOf(`loo|${o.night}`));
	const result: LooResult = { ...head, at: at(), status, ...(why ? { why } : {}), ...(exit !== undefined ? { exit } : {}), lessons: lessonOut, pairs, interacting: interactingIds(pairs) };
	return { code: stopping ? 143 : status === "cut" ? 6 : 0, result };
}

if (import.meta.main) {
	for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
		// A signal is passed on to the runner in hand (it is killed), or ends a wait before the runner starts; the result says stopped.
		process.on(sig, () => { stopping = sig; wake?.(); try { child?.kill("SIGTERM"); } catch { /* gone */ } });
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
			: `loo: done: ${x.status === "ok" ? "" : `${x.status}${x.why ? ` (${x.why})` : ""}; `}${x.cases} case(s), ${Object.keys(x.lessons).length} lesson(s), ${judged} of ${x.pairs.length} pair(s) judged; interacting: ${x.interacting.length ? x.interacting.join(", ") : "none"}`);
		code = stopping ? 143 : r.code;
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
