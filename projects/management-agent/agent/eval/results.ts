// results.ts: the eval harness's result files, run blocks and Summary v2 (RSI R0, spec section 3 and Rulings D, Q, R),
// split out of run.ts so the runner's main() stays readable and these rules can be tested without a model.
//
// Files (all mode 600, folder 700), under the runner's --out folder:
//   <model>__<prompt version>__e<epoch>.jsonl            open result lines, one per (case, run), appended as each ends
//   <same>.summary.json                                  Summary v2 of the block last worked on, with per-case rates
//   sealed/<same names>                                  the sealed cases' lines and, in the summary, their per-case
//                                                        rates: Mac only, never in the open files (spec section 4)
// A result line carries `run` (1..), `epoch`, `class` (world | tape), `sealed`, `calls`, `floors`, `ungroundedMeasures`,
// `assertive` and, when the case has one, `clef` (written by the runner and the scorer).
//
// BLOCKS. A block is `size` consecutive run indices: block b = runs (b-1)*size+1 .. b*size. `size` is the invocation's --runs
// (default 1; the nightly job uses 5). Lines only ever accumulate: night 1 fills block 1 (runs 1-5), night 2 starts block 2
// (runs 6-10) and drops nothing. planBlock picks the first block with a (case, run) still missing, so a run cut short by
// --until is finished first by the next invocation. A summary is made for ONE block and is `complete` only when every
// (case, run) of it has a current line; the gate refuses an incomplete one.
//
// COUNTING. Only cases that COUNT AS REVIEWED enter any figure (review.ts: computed here, never stored, Ruling R). Pass rates
// are per case (passes of the block's runs); Agg is the mean of those rates with a seeded 95 % bootstrap interval over cases
// (stats.ts). The sealed figures are an aggregate only, and "too few" below SEALED_MIN reviewed sealed cases (Ruling Q).
// Limits: the bootstrap resamples cases, not runs; `noise` is the spread of block means seen so far, which needs two
// complete blocks. This file imports no module that reads the site configuration (the gate imports it too).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Label } from "./cases.ts";
import { modelFileKey, settingsKey, type RunSettings } from "./gate.ts";
import { bootstrapMean } from "./stats.ts";
import { countsAsReviewed, delegatedStatus, type SpotCheck } from "./review.ts";

/** Fewer reviewed sealed cases than this and the sealed clause says "too few sealed cases" (Ruling Q). */
export const SEALED_MIN = 10;

export type Agg = { n: number; mean: number; lo: number; hi: number };
export type SealedAgg = Agg | { tooFew: true; n: number };
export type Summary = {
	version: 2; model: string; promptVersion: string; epoch: string;
	/** The block this summary covers (1-based) and how many runs a block has. */
	block: number; runs: number;
	/** Every (case, run) of the block has a current line, and the case set is not empty. */
	complete: boolean;
	/** Cases the run was asked to cover (all loaded cases), and how many of them do not count as reviewed. */
	total: number; unreviewed: number;
	settings: RunSettings; scorer: string; caseSet: string; labelSet: string;
	open: Agg; sealed: SealedAgg; byClass: { world: Agg; tape: Agg };
	sources: Record<string, number>;
	/** Floor hits by kind (the part before ":"), summed over every run of the block, open and sealed. */
	floors: Record<string, number>;
	delegated: { agreement: number | null; counted: boolean };
	/** Were the sealed cases part of this run (--sealed)? And how many sealed cases that count as reviewed does the epoch hold
	 *  (whether or not they ran)? The gate refuses a run that left them out when they would have reached SEALED_MIN. */
	sealedIncluded: boolean; sealedReviewed: number;
	/** Spread (max - min) of the means of the complete blocks so far, or null with fewer than two. */
	noise: number | null;
	/** Per-case pass rates of the OPEN cases that count as reviewed (the gate's paired comparison reads these). */
	cases: Record<string, number>;
	at: string;
};
/** The sealed side's summary file: the sealed per-case rates, for the gate on the Mac only. */
export type SealedRates = { version: 2; model: string; promptVersion: string; epoch: string; block: number; scorer: string; caseSet: string; labelSet: string; cases: Record<string, number>; at: string };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** 12 hex digits over the sorted "id<TAB>hash" lines: equal sets give equal values whatever the load order. */
export function setHash(hashes: Map<string, string>): string {
	return sha([...hashes].map(([id, h]) => `${id}\t${h}`).sort().join("\n")).slice(0, 12);
}

/** The file names for one model, prompt version and epoch under `out`. */
export function resultPaths(out: string, model: string, pv: string, epoch: string) {
	const name = `${modelFileKey(model)}__${pv}__e${epoch}`;
	const sealedDir = path.join(out, "sealed");
	return {
		name, sealedDir,
		open: path.join(out, `${name}.jsonl`), summary: path.join(out, `${name}.summary.json`),
		sealed: path.join(sealedDir, `${name}.jsonl`), sealedSummary: path.join(sealedDir, `${name}.summary.json`),
		progress: path.join(out, `${name}.progress.json`), sealedProgress: path.join(sealedDir, `${name}.progress.json`),
		memory: path.join(out, `${name}.memory.jsonl`), memorySummary: path.join(out, `${name}.memory-summary.json`),
	};
}

/** Write a file with mode 600 (chmod after: an existing file's mode is not changed by writeFile's mode option). */
export function write600(file: string, text: string, append = false): void {
	if (append) fs.appendFileSync(file, text, { mode: 0o600 }); else fs.writeFileSync(file, text, { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}
/** Create `dir` (mode 700) and force the mode if it already existed. */
export function ensureDir700(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
}

/** Every result line of the file (unparseable lines are skipped; a line cut by a crash must not stop a resume). */
export function readResults(file: string, onBad: () => void = () => {}): any[] {
	if (!fs.existsSync(file)) return [];
	const out: any[] = [];
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try { out.push(JSON.parse(line)); } catch { onBad(); }
	}
	return out;
}

/** What makes a result line count today: the ONE predicate --resume, the block planner and the summary all use, so they
 *  never drift. A line counts when it was scored (no `aborted`, a boolean `pass`) for this model, prompt version and epoch,
 *  against the case and label as they are now, under this run's settings and scorer, and in the class the case has now
 *  (Ruling 5: a case that gained a world snapshot is re-run, its tape-class lines are not reused). */
export type Today = { model: string; pv: string; epoch: string; caseHashes: Map<string, string>; labelHashes: Map<string, string>; classes: Map<string, string>; settings: string; scorer: string; memoryHash?: string };
export function isCurrent(l: any, t: Today): boolean {
	return !!l && typeof l.id === "string" && l.model === t.model && l.promptVersion === t.pv && l.epoch === t.epoch && l.aborted === undefined
		&& typeof l.pass === "boolean" && l.caseHash === t.caseHashes.get(l.id) && l.labelHash === t.labelHashes.get(l.id)
		&& l.class === t.classes.get(l.id) && settingsKey(l.settings) === t.settings && l.scorer === t.scorer && l.memoryHash === t.memoryHash;
}

/** The runs of block `b` (1-based) of `size`. */
export const blockRuns = (b: number, size: number): number[] => Array.from({ length: size }, (_, i) => (b - 1) * size + i + 1);
/** The block a run index belongs to. */
export const blockOf = (run: number, size: number): number => Math.floor((run - 1) / size) + 1;

/** Key of one (case, run) cell. */
const cell = (id: string, run: number) => `${id}\t${run}`;

/** Which block this invocation works on, and the (case, run) pairs it must still run, run-major (all cases of run 1, then of
 *  run 2, ...) so a cut leaves whole runs behind. `lines` are CURRENT lines only; `ids` the cases to cover (after --only).
 *  The block is the first with a missing cell, so an interrupted block is finished before a new one starts, and when every
 *  started block is complete the next one starts: the nightly job (`--runs 5 --sealed --until 07:30 --resume`) accumulates
 *  blocks night after night and never finds "nothing to do" (Ruling M). `resume` therefore changes nothing here; it stays a
 *  parameter so callers say what they mean. `--fresh` (run.ts) is the hand override that replaces lines instead. A line with
 *  a non-whole run (an old line) is ignored. */
export function planBlock(lines: readonly any[], ids: readonly string[], size: number, resume: boolean): { block: number; missing: Array<{ id: string; run: number }> } {
	const have = new Set(lines.filter((l) => Number.isInteger(l?.run) && l.run >= 1).map((l) => cell(l.id, l.run)));
	const missingIn = (b: number) => blockRuns(b, size).flatMap((run) => ids.filter((id) => !have.has(cell(id, run))).map((id) => ({ id, run })));
	for (let b = 1; ; b++) {
		const missing = missingIn(b);
		if (missing.length) {
			void resume;
			return { block: b, missing };
		}
	}
}

/** Fold the sources of `lines` into one record (every key any line names; a missing or odd value counts nothing). */
function sumSources(lines: readonly any[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const l of lines) for (const [k, v] of Object.entries(l?.sources ?? {})) if (typeof v === "number" && Number.isFinite(v)) out[k] = (out[k] ?? 0) + v;
	return out;
}
/** Floor hits by kind: "tool-not-offered:vm_x" counts under "tool-not-offered". */
function sumFloors(lines: readonly any[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const l of lines) if (Array.isArray(l?.floors)) for (const f of l.floors) if (typeof f === "string") { const k = f.split(":")[0]; out[k] = (out[k] ?? 0) + 1; }
	return out;
}
const agg = (rates: number[]): Agg => { const i = bootstrapMean(rates); return { n: rates.length, mean: i.mean, lo: i.lo, hi: i.hi }; };

export type SummaryInput = {
	/** CURRENT lines of this model, prompt version and epoch (open and, when included, sealed): the caller applies isCurrent. */
	lines: readonly any[];
	/** The cases the run covers (all loaded), the sealed ones among them, the labels, the spot-checks. */
	ids: readonly string[]; sealedIds: ReadonlySet<string>; labels: ReadonlyMap<string, Label>; spot: readonly SpotCheck[];
	block: number; size: number;
	model: string; pv: string; epoch: string; settings: RunSettings; scorer: string; caseHashes: Map<string, string>; labelHashes: Map<string, string>;
	now?: Date;
	sealedIncluded: boolean; sealedReviewed: number;
};

/** Per-case pass rates of one block over the cases `keep` accepts, from the last line per (case, run). Cases with no line in
 *  the block are left out. */
function ratesOf(lines: readonly any[], runs: number[], keep: (id: string) => boolean): Map<string, number> {
	const last = new Map<string, any>();
	for (const l of lines) if (Number.isInteger(l?.run) && runs.includes(l.run) && keep(l.id)) last.set(cell(l.id, l.run), l);
	const by = new Map<string, { pass: number; n: number }>();
	for (const l of last.values()) { const e = by.get(l.id) ?? { pass: 0, n: 0 }; e.n += 1; if (l.pass === true) e.pass += 1; by.set(l.id, e); }
	return new Map([...by].map(([id, e]) => [id, e.pass / e.n]));
}

/** Summary v2 for one block, and the sealed per-case rates. Pure. */
export function summariseBlock(i: SummaryInput): { summary: Summary; sealed: SealedRates } {
	const want = new Set(i.ids);
	const lines = i.lines.filter((l) => want.has(l?.id));
	const counts = (id: string) => countsAsReviewed(i.labels.get(id), i.spot);
	const runs = blockRuns(i.block, i.size);
	const inBlock = lines.filter((l) => Number.isInteger(l.run) && runs.includes(l.run));
	// Complete: every (case, run) of the block is there.
	const have = new Set(inBlock.map((l) => cell(l.id, l.run)));
	const complete = want.size > 0 && i.ids.every((id) => runs.every((r) => have.has(cell(id, r))));
	const openRates = ratesOf(inBlock, runs, (id) => counts(id) && !i.sealedIds.has(id));
	const sealedRates = ratesOf(inBlock, runs, (id) => counts(id) && i.sealedIds.has(id));
	const classOf = new Map<string, string>(inBlock.map((l) => [l.id, l.class === "world" ? "world" : "tape"]));
	const both = new Map([...openRates, ...sealedRates]);
	const byClass = (c: string) => agg([...both].filter(([id]) => classOf.get(id) === c).map(([, r]) => r));
	const sealed: SealedAgg = sealedRates.size < SEALED_MIN ? { tooFew: true, n: sealedRates.size } : agg([...sealedRates.values()]);
	// Noise: the spread of the open mean over every COMPLETE block seen so far (same model, prompt and epoch).
	const seen = new Set(lines.filter((l) => Number.isInteger(l.run)).map((l) => blockOf(l.run, i.size)));
	const means: number[] = [];
	for (const b of seen) {
		const rs = blockRuns(b, i.size);
		const h = new Set(lines.filter((l) => rs.includes(l.run)).map((l) => cell(l.id, l.run)));
		if (!i.ids.every((id) => rs.every((r) => h.has(cell(id, r))))) continue;
		const r = [...ratesOf(lines, rs, (id) => counts(id) && !i.sealedIds.has(id)).values()];
		if (r.length) means.push(r.reduce((a, c) => a + c, 0) / r.length);
	}
	const d = delegatedStatus(i.spot);
	const at = (i.now ?? new Date()).toISOString();
	const caseSet = setHash(i.caseHashes), labelSet = setHash(i.labelHashes);
	const summary: Summary = {
		version: 2, model: i.model, promptVersion: i.pv, epoch: i.epoch, block: i.block, runs: i.size, complete,
		total: want.size, unreviewed: i.ids.filter((id) => !counts(id)).length,
		settings: i.settings, scorer: i.scorer, caseSet, labelSet,
		open: agg([...openRates.values()]), sealed, byClass: { world: byClass("world"), tape: byClass("tape") },
		sources: sumSources(inBlock), floors: sumFloors(inBlock), delegated: { agreement: d.agreement, counted: d.counted },
		sealedIncluded: i.sealedIncluded, sealedReviewed: i.sealedReviewed,
		noise: means.length >= 2 ? Math.max(...means) - Math.min(...means) : null,
		cases: Object.fromEntries(openRates), at,
	};
	return { summary, sealed: { version: 2, model: i.model, promptVersion: i.pv, epoch: i.epoch, block: i.block, scorer: i.scorer, caseSet, labelSet, cases: Object.fromEntries(sealedRates), at } };
}
