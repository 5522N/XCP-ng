// gate.ts: the eval gate that set-model.sh consults before it switches the agent's model (Wave 1.4, Task 5).
//
// Usage: node agent/eval/gate.ts <results dir> <current model> <candidate model> <prompt version>
//   exit 0  the candidate may replace the current model (prints one "gate passed" line);
//   exit 3  refused: the candidate's reviewed score is lower, or it has more ungrounded claims (one line);
//   exit 4  no usable eval for one of the two models at this prompt version (one line);
//   exit 2  wrong arguments.
//
// Input is the runner's summary files: <dir>/<modelFileKey(model)>__<promptVersion>.summary.json, each
//   { model, promptVersion, total, complete, cases, passed, reviewedCases, reviewedPassed, ungroundedTotal, caseSet,
//     labelSet, settings: { context, maxTokens, reserve, background, keepRecent }, scorer, at, ... }.
// Rules:
//  - Only REVIEWED cases count (reviewedPassed / reviewedCases): the reference answers were wrong more than once,
//    so an unreviewed label never gates a model change. A summary with no reviewed case is no evidence (exit 4).
//  - Only a summary for the CURRENT prompt version counts: scores from an older prompt say nothing about today's.
//    The version is checked in the file's own content as well as in its name; a name alone is not trusted.
//  - The files are found by scanning the folder and reading each one's content (not by building a name), so a
//    stray or hand-copied file is judged by what it says; among several for one model the newest `at` wins, and is
//    THEN checked: a newer incomplete run is never masked by an older complete one.
//  - Only a COMPLETE run counts (complete === true and a whole-number total): an --only or --max run is no evidence.
//  - Both runs must cover the same cases (caseSet: ids and case contents), under the same labels (labelSet), the same
//    scorer version (scorer: score.ts and replay.ts) and the same context and compaction settings; otherwise the scores are not comparable (exit 4, "rerun both").
//  - Scores compare as ratios (cross-multiplied, so no rounding), because the two runs may have reviewed a
//    different number of cases. Ungrounded claims compare as totals, as the runner reports them.
//  - A candidate equal to the current model (a context-only change through set-model.sh) is compared with itself:
//    it passes once a complete eval of that model exists at this prompt version. Accepted as conservative (an eval
//    is still required); it does not prove the new context, which the summary's settings do not cover.
// Limits: this reads results only; it never runs a model. The files hold data from the owner's host and live outside
// the repository (see README), so nothing here prints more than the one line.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The run settings that change behaviour besides the model and prompts: context window, longest reply, compaction. */
export type RunSettings = { context: number; maxTokens: number; reserve: number; background: number; keepRecent: number };
export type Summary = { model: string; promptVersion: string; total: number; complete: boolean; cases: number; passed: number; reviewedCases: number; reviewedPassed: number; ungroundedTotal: number; caseSet: string; labelSet: string; settings: RunSettings; scorer: string; at: string };
export type Verdict = { code: 0 | 3 | 4; line: string };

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

/** Shape check: what the gate needs to find and rank a summary. Completeness and the case set are checked by decide()
 *  AFTER the newest summary is chosen, so they are not part of this filter. */
const isSummary = (s: any): s is Summary => !!s && typeof s.model === "string" && typeof s.promptVersion === "string"
  && isCount(s.reviewedCases) && isCount(s.reviewedPassed) && s.reviewedPassed <= s.reviewedCases && isCount(s.ungroundedTotal) && typeof s.at === "string";

/** The newest readable summary for `model` at `version`, or null. Unreadable or malformed files are skipped. */
export function findSummary(dir: string, model: string, version: string): Summary | null {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return null; }
  let best: Summary | null = null;
  for (const n of names) {
    if (!n.endsWith(".summary.json")) continue;
    let s: unknown;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
    if (!isSummary(s) || s.model !== model || s.promptVersion !== version) continue;
    if (!best || Date.parse(s.at) > Date.parse(best.at) || (Number.isNaN(Date.parse(best.at)) && !Number.isNaN(Date.parse(s.at)))) best = s;
  }
  return best;
}

/** Decide whether `candidate` may replace `current`. Pure apart from reading the results folder. */
export function decide(dir: string, current: string, candidate: string, version: string): Verdict {
  const cur = findSummary(dir, current, version), cand = findSummary(dir, candidate, version);
  const missing = (m: string, why = "") => ({ code: 4 as const, line: `no eval for ${m} at prompt ${version}${why}: run agent/eval/run.sh first` });
  if (!cand) return missing(candidate);
  if (!cur) return missing(current);
  // Only a complete run is evidence: every case of the run's case set scored (an --only or --max run is not).
  for (const [m, s] of [[candidate, cand], [current, cur]] as const) {
    if (s.complete !== true || !isCount(s.total) || !isCount(s.cases) || s.cases !== s.total) return missing(m, " (incomplete run)");
    if (typeof s.caseSet !== "string" || !s.caseSet || typeof s.labelSet !== "string" || !s.labelSet || settingsKey(s.settings) === ""
      || typeof s.scorer !== "string" || !s.scorer)
      return missing(m, " (summary from an older runner: no case set, scorer or settings)");
  }
  // Comparable only over the same cases, labels and settings.
  if (cand.caseSet !== cur.caseSet) return { code: 4, line: `case sets differ between ${candidate} and ${current} (${cand.caseSet} against ${cur.caseSet}): rerun both on the same cases` };
  if (cand.labelSet !== cur.labelSet) return { code: 4, line: `labels differ between the two runs (${cand.labelSet} against ${cur.labelSet}): rerun both with the current labels` };
  if (cand.scorer !== cur.scorer) return { code: 4, line: `the runs were scored by different scorer versions (${cand.scorer} against ${cur.scorer}): rerun both with --resume` };
  if (!sameSettings(cand.settings, cur.settings)) return { code: 4, line: `context or compaction settings differ between the two runs (${settingsKey(cand.settings)} against ${settingsKey(cur.settings)}): rerun both with the same model.conf values` };
  // Nothing reviewed means nothing the gate may rely on.
  if (cand.reviewedCases === 0) return missing(candidate, " (no reviewed case)");
  if (cur.reviewedCases === 0) return missing(current, " (no reviewed case)");
  const scoreLine = `candidate scores ${cand.reviewedPassed}/${cand.reviewedCases}, current ${cur.reviewedPassed}/${cur.reviewedCases}`;
  // cand.p / cand.n >= cur.p / cur.n, cross-multiplied.
  if (cand.reviewedPassed * cur.reviewedCases < cur.reviewedPassed * cand.reviewedCases) return { code: 3, line: `${scoreLine}: refused` };
  if (cand.ungroundedTotal > cur.ungroundedTotal) return { code: 3, line: `candidate has ${cand.ungroundedTotal} ungrounded claims, current ${cur.ungroundedTotal}: refused` };
  return { code: 0, line: `eval gate passed: ${scoreLine}, ungrounded ${cand.ungroundedTotal} against ${cur.ungroundedTotal}` };
}

// Command line (only when run directly, so the runner can import modelFileKey without side effects). Both paths go
// through realpath: a folder reached by a symlink (macOS /var -> /private/var) must still count as "run directly".
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const a = process.argv.slice(2);
  if (a.length !== 4) { console.error("usage: node agent/eval/gate.ts <results dir> <current model> <candidate model> <prompt version>"); process.exit(2); }
  const v = decide(a[0], a[1], a[2], a[3]);
  // One line, control characters replaced (model ids come from the caller).
  console.log(v.line.replace(/[\u0000-\u001f\u007f]/g, " "));
  process.exit(v.code);
}
