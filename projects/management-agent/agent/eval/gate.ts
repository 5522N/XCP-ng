// gate.ts: the eval gate that set-model.sh consults before it switches the agent's model (Wave 1.4 Task 5; rewritten for
// RSI R0 Task 6 on Summary v2 and Rulings D and Q).
//
// Usage: node agent/eval/gate.ts <results dir> <current model> <candidate model> <prompt version> [<epoch>]
//   exit 0  the candidate may replace the current model (prints one "gate passed" line);
//   exit 3  refused: the candidate is worse on the open or sealed set, or has more floor hits (one line);
//   exit 4  no usable eval for one of the two models at this prompt version and epoch (one line);
//   exit 2  wrong arguments.
//
// Input is the runner's Summary v2 files (results.ts): <dir>/<modelFileKey(model)>__<prompt version>__e<epoch>.summary.json,
// and beside them <dir>/sealed/<same name> (the sealed cases' per-case rates, Mac only). Rules:
//  - Only a summary for the CURRENT prompt version and, when an epoch is given, that epoch counts. Without an epoch argument
//    the newest summary of each model is taken and the two must be of the SAME epoch (set-model.sh passes none, so a run
//    from another epoch is refused with exit 4, "rerun both"). The version and epoch are read from the file's content too.
//  - The files are found by scanning the folder and reading each one's content (not by building a name); among several
//    for one model the newest `at` wins, and is THEN checked: a newer incomplete block is never masked by an older one.
//  - Only a COMPLETE block counts (every case run every time: complete === true). A summary with no case that counts as
//    reviewed is no evidence (exit 4).
//  - Both runs must cover the same cases (caseSet), under the same labels (labelSet), the same scorer version and the same
//    context and compaction settings; otherwise the scores are not comparable (exit 4, "rerun both").
//  - Ruling Q / spec section 3: per case the candidate's pass rate minus the current's, over the cases both summaries hold;
//    "not worse" = the seeded bootstrap interval's lower bound is above -0.05 (stats.ts pairedDiff; "better" = above 0 is
//    only reported). That is checked on the open set and on the sealed set. While the sealed set has fewer than 10 reviewed
//    cases ("tooFew") the gate decides on the open set alone and the line says "too few sealed cases".
//  - Floors: the hits are counted per run over the block; a candidate with MORE floor hits than the current model is refused
//    whatever its pass rate.
// Limits: this reads results only; it never runs a model. The files hold data from the owner's host and live outside the
// repository (see README), so nothing here prints more than the one line.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pairedDiff } from "./stats.ts";
import type { Summary, SealedRates } from "./results.ts";

/** The run settings that change behaviour besides the model and prompts: context window, longest reply, compaction. */
export type RunSettings = { context: number; maxTokens: number; reserve: number; background: number; keepRecent: number };
export type Verdict = { code: 0 | 3 | 4; line: string };
/** The margin of "not worse" (Ruling D): the paired interval's lower bound must be above this. */
export const NOT_WORSE_MARGIN = -0.05;
/** Ruling Q: the gate wants a complete block of exactly this many runs of every active case, from BOTH models (floor totals
 *  are raw sums over the block, so blocks of other sizes are not comparable). */
export const GATE_RUNS = 5;
/** The sealed clause needs this many reviewed sealed cases (results.ts SEALED_MIN; repeated here, results is type-only). */
export const SEALED_MIN_CASES = 10;

/** File-name part for a model id: every character outside [A-Za-z0-9._-] becomes "_" ("qwen3.8:27b" -> "qwen3.8_27b"). */
export function modelFileKey(model: string): string { return model.replace(/[^A-Za-z0-9._-]/g, "_"); }

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** The settings as one comparable string ("" when any field is missing or not a whole number: never equal to a real
 *  one, and never equal to another broken one either, see sameSettings). The runner uses it to match result lines. */
export function settingsKey(s: any): string {
  const f = ["context", "maxTokens", "reserve", "background", "keepRecent"];
  return s && f.every((k) => isCount(s[k])) ? f.map((k) => s[k]).join("/") : "";
}
const sameSettings = (a: unknown, b: unknown) => { const ka = settingsKey(a); return ka !== "" && ka === settingsKey(b); };

const isAgg = (a: any) => !!a && [a.n, a.mean, a.lo, a.hi].every((x) => typeof x === "number" && Number.isFinite(x));
const isRates = (c: any) => !!c && typeof c === "object" && !Array.isArray(c) && Object.values(c).every((x) => typeof x === "number" && Number.isFinite(x));
/** Shape check: what the gate needs to find and rank a Summary v2. Completeness and the case set are checked by decide()
 *  AFTER the newest summary is chosen, so they are not part of this filter. */
const isSummary = (s: any): s is Summary => !!s && s.version === 2 && typeof s.model === "string" && typeof s.promptVersion === "string" && typeof s.epoch === "string"
  && typeof s.at === "string" && isAgg(s.open) && isRates(s.cases) && !!s.floors && typeof s.floors === "object" && !!s.sealed && typeof s.sealed === "object";

type Found = { s: Summary; file: string };
/** The newest readable Summary v2 for `model` at `version` (and `epoch` when given), or null. Unreadable or malformed files
 *  are skipped. Files under sealed/ are not summaries of this kind (the folder is not scanned). */
export function findSummary(dir: string, model: string, version: string, epoch?: string): Found | null {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return null; }
  let best: Found | null = null;
  for (const n of names) {
    if (!n.endsWith(".summary.json")) continue;
    let s: unknown;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
    if (!isSummary(s) || s.model !== model || s.promptVersion !== version || (epoch !== undefined && s.epoch !== epoch)) continue;
    if (!best || Date.parse(s.at) > Date.parse(best.s.at) || (Number.isNaN(Date.parse(best.s.at)) && !Number.isNaN(Date.parse(s.at)))) best = { s, file: n };
  }
  return best;
}

/** The sealed per-case rates stored beside a summary (results/sealed/<same name>), or null when unreadable or not the same
 *  block and case set. */
function sealedRatesOf(dir: string, f: Found): Map<string, number> | null {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, "sealed", f.file), "utf8")) as SealedRates;
    if (r?.version !== 2 || r.block !== f.s.block || r.caseSet !== f.s.caseSet || r.scorer !== f.s.scorer || !isRates(r.cases)) return null;
    return new Map(Object.entries(r.cases));
  } catch { return null; }
}

const sumFloors = (s: Summary) => Object.values(s.floors).reduce((n, v) => n + (typeof v === "number" ? v : 0), 0);
const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;

/** Decide whether `candidate` may replace `current` (Ruling Q). Pure apart from reading the results folder. */
export function decide(dir: string, current: string, candidate: string, version: string, epoch?: string): Verdict {
  const fc = findSummary(dir, candidate, version, epoch), fu = findSummary(dir, current, version, epoch);
  const at = epoch ? ` and epoch ${epoch}` : "";
  const missing = (m: string, why = "") => ({ code: 4 as const, line: `no eval for ${m} at prompt ${version}${at}${why}: run agent/eval/run.sh first` });
  if (!fc) return missing(candidate);
  if (!fu) return missing(current);
  const cand = fc.s, cur = fu.s;
  // Only a complete block is evidence: every case of the run's case set scored for every run of the block.
  for (const [m, s] of [[candidate, cand], [current, cur]] as const) {
    if (s.complete !== true) return missing(m, " (incomplete block)");
    if (typeof s.caseSet !== "string" || !s.caseSet || typeof s.labelSet !== "string" || !s.labelSet || settingsKey(s.settings) === ""
      || typeof s.scorer !== "string" || !s.scorer)
      return missing(m, " (summary from an older runner: no case set, scorer or settings)");
  }
  for (const [m, s] of [[candidate, cand], [current, cur]] as const) {
    if (typeof s.sealedIncluded !== "boolean" || !isCount(s.sealedReviewed)) return missing(m, " (summary from an older runner: no sealed accounting)");
    if (s.runs !== GATE_RUNS) return missing(m, ` (a block of ${String(s.runs)} run(s); the gate needs a complete block of ${GATE_RUNS})`);
    // A run that left the sealed cases out although the epoch holds enough reviewed ones is not allowed to decide on the open set alone.
    if (!s.sealedIncluded && s.sealedReviewed >= SEALED_MIN_CASES) return missing(m, ` (the sealed set was left out: ${s.sealedReviewed} reviewed sealed cases exist, rerun with --sealed)`);
  }
  if (cand.epoch !== cur.epoch) return { code: 4, line: `the runs are from different epochs (${cand.epoch} against ${cur.epoch}): rerun both in the same epoch` };
  // Comparable only over the same cases, labels, scorer and settings.
  if (cand.caseSet !== cur.caseSet) return { code: 4, line: `case sets differ between ${candidate} and ${current} (${cand.caseSet} against ${cur.caseSet}): rerun both on the same cases` };
  if (cand.labelSet !== cur.labelSet) return { code: 4, line: `labels differ between the two runs (${cand.labelSet} against ${cur.labelSet}): rerun both with the current labels` };
  if (cand.scorer !== cur.scorer) return { code: 4, line: `the runs were scored by different scorer versions (${cand.scorer} against ${cur.scorer}): rerun both` };
  if (!sameSettings(cand.settings, cur.settings)) return { code: 4, line: `context or compaction settings differ between the two runs (${settingsKey(cand.settings)} against ${settingsKey(cur.settings)}): rerun both with the same model.conf values` };
  // Nothing reviewed means nothing the gate may rely on.
  if (!(cand.open.n > 0)) return missing(candidate, " (no reviewed case)");
  if (!(cur.open.n > 0)) return missing(current, " (no reviewed case)");
  // Floors first: more hits than the current model is a refusal whatever the pass rate (Ruling Q).
  const fCand = sumFloors(cand), fCur = sumFloors(cur);
  if (fCand > fCur) return { code: 3, line: `candidate hit ${fCand} floor(s) over the block, current ${fCur}: refused` };
  // Open set: paired per-case difference.
  const open = pairedDiff(new Map(Object.entries(cand.cases)), new Map(Object.entries(cur.cases)));
  const openTxt = `open ${pct(open.mean)} points [${pct(open.lo)}, ${pct(open.hi)}] over ${open.signTest.plus + open.signTest.minus} differing case(s), sign test +${open.signTest.plus}/-${open.signTest.minus}`;
  if (open.empty || !(open.lo > NOT_WORSE_MARGIN)) return { code: 3, line: `candidate is not shown to be as good on the open set (${openTxt}): refused` };
  // Sealed set: the same rule when both have enough reviewed cases, otherwise the open set alone, said in the line.
  const tooFew = (a: Summary["sealed"]) => "tooFew" in a;
  let sealedTxt: string;
  if (tooFew(cand.sealed) || tooFew(cur.sealed)) {
    const n = Math.min(tooFew(cand.sealed) ? cand.sealed.n : Infinity, tooFew(cur.sealed) ? cur.sealed.n : Infinity);
    sealedTxt = `too few sealed cases (${n}, 10 needed): decided on the open set alone`;
  } else {
    const rc = sealedRatesOf(dir, fc), ru = sealedRatesOf(dir, fu);
    if (!rc || !ru) return missing(!rc ? candidate : current, " (sealed rates missing or not for this block)");
    const sealed = pairedDiff(rc, ru);
    const t = `sealed ${pct(sealed.mean)} points [${pct(sealed.lo)}, ${pct(sealed.hi)}]`;
    if (sealed.empty || !(sealed.lo > NOT_WORSE_MARGIN)) return { code: 3, line: `candidate is not shown to be as good on the sealed set (${t}): refused` };
    sealedTxt = t;
  }
  return { code: 0, line: `eval gate passed: ${openTxt}; ${sealedTxt}; floors ${fCand} against ${fCur}${open.lo > 0 ? "; better on the open set" : ""}` };
}

// Command line (only when run directly, so the runner can import modelFileKey without side effects). Both paths go
// through realpath: a folder reached by a symlink (macOS /var -> /private/var) must still count as "run directly".
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const a = process.argv.slice(2);
  if (a.length !== 4 && a.length !== 5) { console.error("usage: node agent/eval/gate.ts <results dir> <current model> <candidate model> <prompt version> [<epoch>]"); process.exit(2); }
  const v = decide(a[0], a[1], a[2], a[3], a[4]);
  // One line, control characters replaced (model ids come from the caller).
  console.log(v.line.replace(/[\u0000-\u001f\u007f]/g, " "));
  process.exit(v.code);
}
