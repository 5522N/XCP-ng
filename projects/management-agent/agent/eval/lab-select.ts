// lab-select.ts: choose the LAB model, the model that writes candidate lessons in E1 (RSI R1 Task 11; spec "E1. Lessons
// written from failures" -> "Lab model"; owner decision d4: chosen by the yardstick's score, never by name).
//
// Usage (the OWNER, at deploy, in the daytime, with the agent idle; never the nightly, never an agent):
//   node projects/management-agent/agent/eval/lab-select.ts --live <live model> --candidate <model> [--candidate <model>]
//        [--eval-dir <dir>] [--select-only]
//
// What it does:
//   1. Runs ONE R0 block (5 runs per case) of the OPEN cases for each candidate through run.sh:
//        run.sh --cases <eval>/cases/open [--labels <eval>/labels.json] --model <candidate> --runs 5 --out <eval>/lab-select
//               --until 00:30 --eval-dir <eval>
//      (run.sh adds the seed cases and labels as it does for the baseline). Never --sealed: the lab model is an improver, and
//      the improver never sees sealed cases or their results. Its own --out, so no baseline file in <eval>/results is touched.
//      A candidate whose complete block, comparable with the live one, is already in <eval>/lab-select is not run again (a
//      second run would start a second block); --select-only runs nothing and selects from what is there. A block never runs
//      into the night: --until 00:30 cuts it before the nightly (run.ts exit 6, no summary; a run the next day finishes the
//      same block), and the lock and the night are checked again before EACH candidate. No complete live block = nothing runs.
//      A complete candidate block whose open case set differs from the live block's is not rerun (that would only add a block
//      of the same cases): the live block is probably older; run again after the next nightly block.
//      Before the run: the candidates must already be in the agent's model store (the owner names them; nothing fetches one),
//      and the agent LLM proxy passes chat calls for any model name with the agent token, so no pin is needed to run them.
//      A candidate is a third model: loading it evicts the live model or the judge (eval/README), so the owner runs this
//      when that eviction is acceptable. --eval-dir is passed on to run.ts (epoch, spot-checks); run.sh itself always checks
//      the home eval folder's mode, so a non-default --eval-dir is for tests.
//   2. Compares each candidate's open pass mean with the live model's newest complete block of the same epoch (the nightly
//      baseline in <eval>/results) and picks per d4: the candidate with the higher open mean (a tie: the first listed), unless
//      every usable candidate scored BELOW the live model, in which case the live model itself is the lab model, and it says so.
//      A candidate block is used only when it is complete, of the same epoch, prompt version, scorer, settings and block size,
//      and covers the same open reviewed cases as the live block: anything else is excluded and named (never counted as 0).
//      With no usable candidate (or no complete live block) nothing is chosen (exit 1): the choice is by score or not at all.
//   3. Prints the choice, the table, and the owner's command that pins it:
//        python3 -I projects/management-agent/llm/model-digest.py record ~/.ollama-agent/models <model> ~/.local/share/vmh000-xcpng/agent-llm-lab.json
//      It NEVER writes the pin itself and never fetches a model: both candidates must already be in the agent's model store
//      (the owner names them), and the pin is the owner's reviewed step. The choice and its table are kept in
//      <eval>/lab-select/choice.json (mode 600, folder 700).
//
// Refuses: an eval folder that is missing or not mode 700 (exit 1), the nightly's lock held or a start inside 00:30-07:45
// local (exit 75: the night belongs to the nightly), bad arguments (exit 64).
// Exit codes: 0 a model chosen, 1 no choice (or the folder refused), 64 bad arguments, 75 the nightly's time.
// Limits: run.ts waits while the agent is busy, so a block can take hours; the comparison is one block each (5 runs per case),
// so a small difference in the open mean is within the noise the nightly line reports. The live block is the nightly's
// baseline with --sealed, whose OPEN mean covers the same open cases as a candidate's open-only run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { activeEpoch } from "./epoch.ts";
import { modelFileKey, settingsKey } from "./gate.ts";
import { ensureDir700, write600, type Summary } from "./results.ts";

/** Blocks of this many runs per case: the nightly's block size, so the candidates' blocks compare with the live one. */
export const LAB_RUNS = 5;
/** Where the owner pins the chosen model (read by ollama-guarded.sh and nightly.zsh). */
export const LAB_PIN_HINT = "~/.local/share/vmh000-xcpng/agent-llm-lab.json";
/** A block is cut here (run.ts --until: the next 00:30 after its start), before the nightly's window opens. */
export const LAB_UNTIL = "00:30";
/** At most this many candidates (the spec names two; each costs one block). */
export const MAX_CANDIDATES = 2;
/** A model name as Ollama's store and llm/model-digest.py accept it (no "..", no spaces or shell characters). */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
export const isModelName = (m: string) => MODEL_RE.test(m) && !m.includes("..");

const DEFAULT_EVAL_DIR = path.join(os.homedir(), ".local/share/vmh000-xcpng/eval");
const RUN_SH = path.join(path.dirname(new URL(import.meta.url).pathname), "run.sh");

/** One line, control characters replaced (model names and errors may carry anything). */
const oneLine = (m: string) => m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");

export type Row = { model: string; role: "live" | "candidate"; mean: number | null; n: number | null; usable: boolean; why?: string };
export type Selection = { chosen: string | null; live: boolean; reason: string; rows: Row[] };

const isAgg = (a: any) => !!a && [a.n, a.mean].every((x) => typeof x === "number" && Number.isFinite(x));
const sameKeys = (a: Record<string, number>, b: Record<string, number>) => {
	const ka = Object.keys(a ?? {}).sort(), kb = Object.keys(b ?? {}).sort();
	return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
};

/** Why `s` (a candidate block for `model`) cannot be compared with the live block, or null when it can. */
export function unusableWhy(s: Summary | null, model: string, live: Summary): string | null {
	if (!s) return "no block";
	if (s.version !== 2 || !isAgg(s.open)) return "not a Summary v2";
	if (s.model !== model) return `the block is of ${s.model}`;
	if (s.complete !== true) return "block not complete";
	if (s.open.n <= 0) return "no open reviewed case scored";
	if (s.epoch !== live.epoch) return `epoch ${s.epoch}, live ${live.epoch}`;
	if (s.promptVersion !== live.promptVersion) return `prompt version ${s.promptVersion}, live ${live.promptVersion}`;
	if (s.scorer !== live.scorer) return `scorer ${s.scorer}, live ${live.scorer}`;
	if (settingsKey(s.settings) === "" || settingsKey(s.settings) !== settingsKey(live.settings)) return "other model settings than the live block";
	if (s.runs !== live.runs) return `blocks of ${s.runs} runs, live ${live.runs}`;
	if (!sameKeys(s.cases, live.cases)) return "another set of open reviewed cases than the live block";
	return null;
}

/** Why a candidate's block must (still) be run, or null when the one there will do. A complete block of the live block's epoch,
 *  prompt version, scorer, settings and block size is not rerun even when its open case set differs (a rerun would only add a
 *  second block of the same cases; the comparison then names the difference). Anything else is run (block 1 of a new prompt
 *  version, or the rest of a cut block). */
export function needsRun(s: Summary | null, live: Summary): string | null {
	if (!s || s.version !== 2) return "no block yet";
	if (s.complete !== true) return "block not complete";
	if (s.epoch !== live.epoch || s.promptVersion !== live.promptVersion || s.scorer !== live.scorer || s.runs !== live.runs
		|| settingsKey(s.settings) === "" || settingsKey(s.settings) !== settingsKey(live.settings)) return "the block there is of another prompt version, scorer or settings";
	return null;
}

/** The d4 rule. Pure. `candidates` in the order the owner listed them (a tie goes to the first). */
export function selectLab(live: Summary | null, candidates: Array<{ model: string; summary: Summary | null }>): Selection {
	const liveRow: Row = { model: live?.model ?? "?", role: "live", mean: isAgg(live?.open) ? live!.open.mean : null, n: isAgg(live?.open) ? live!.open.n : null, usable: false };
	if (!live || live.version !== 2 || !isAgg(live.open) || live.complete !== true || live.open.n <= 0) {
		liveRow.why = !live ? "no block" : "block not complete";
		const rows = [liveRow, ...candidates.map((c) => ({ model: c.model, role: "candidate" as const, mean: c.summary && isAgg(c.summary.open) ? c.summary.open.mean : null, n: c.summary && isAgg(c.summary.open) ? c.summary.open.n : null, usable: false, why: "no live block to compare with" }))];
		return { chosen: null, live: false, reason: "no complete block of the live model in this epoch: run after a complete nightly block", rows };
	}
	liveRow.usable = true;
	const rows: Row[] = [liveRow];
	const usable: Array<{ model: string; mean: number }> = [];
	for (const c of candidates) {
		const why = unusableWhy(c.summary, c.model, live);
		const mean = c.summary && isAgg(c.summary.open) ? c.summary.open.mean : null;
		rows.push({ model: c.model, role: "candidate", mean, n: c.summary && isAgg(c.summary.open) ? c.summary.open.n : null, usable: why === null, ...(why ? { why } : {}) });
		if (why === null) usable.push({ model: c.model, mean: mean! });
	}
	if (!usable.length) return { chosen: null, live: false, reason: "no candidate block is usable: nothing chosen (the choice is by score only)", rows };
	// The highest open mean; on a tie the first listed (strictly greater replaces).
	let best = usable[0];
	for (const u of usable.slice(1)) if (u.mean > best.mean) best = u;
	const tie = usable.filter((u) => u.mean === best.mean).length > 1;
	const f = (x: number) => x.toFixed(3);
	if (best.mean < live.open.mean) {
		return { chosen: live.model, live: true, reason: `every usable candidate scored below the live model (best ${best.model} ${f(best.mean)} vs live ${f(live.open.mean)}): E1 uses the live model`, rows };
	}
	return { chosen: best.model, live: false, reason: `${best.model} has the higher open pass mean (${f(best.mean)}; live ${f(live.open.mean)})${tie ? ", a tie with another candidate: the first listed wins" : ""}`, rows };
}

/** run.sh's arguments for one candidate's block: the open cases (plus the eval folder's labels, as the baseline is given them),
 *  the candidate, LAB_RUNS runs, the lab-select --out. Never --sealed or --resume, never the baseline's results folder. */
export function runArgs(evalDir: string, model: string, out: string): string[] {
	const a = ["--cases", path.join(evalDir, "cases", "open")];
	const labels = path.join(evalDir, "labels.json");
	if (fs.existsSync(labels)) a.push("--labels", labels);
	a.push("--model", model, "--runs", String(LAB_RUNS), "--out", out, "--until", LAB_UNTIL, "--eval-dir", evalDir);
	return a;
}

/** The newest Summary v2 of `model` and `epoch` in `dir` (any prompt version; by its `at`), or null. Unreadable files are skipped. */
export function newestSummaryFor(dir: string, model: string, epoch: string): Summary | null {
	let names: string[] = [];
	try { names = fs.readdirSync(dir); } catch { return null; }
	const prefix = `${modelFileKey(model)}__`, suffix = `__e${epoch}.summary.json`;
	let best: Summary | null = null;
	for (const n of names) {
		if (!n.startsWith(prefix) || !n.endsWith(suffix)) continue;
		let s: any;
		try { s = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
		if (s?.version !== 2 || s.model !== model || s.epoch !== epoch || typeof s.at !== "string" || Number.isNaN(Date.parse(s.at))) continue;
		if (!best || Date.parse(s.at) > Date.parse(best.at)) best = s;
	}
	return best;
}

export type LabDeps = {
	/** Runs run.sh with these arguments; returns its exit code. Tests give a stub (run.sh is never run by a test). */
	runner: (args: string[]) => number;
	say: (m: string) => void;
	now: () => number;
};
const defaultDeps: LabDeps = {
	runner: (args) => spawnSync("zsh", [RUN_SH, ...args], { stdio: "inherit" }).status ?? 1,
	say: (m) => process.stderr.write(m + "\n"),
	now: () => Date.now(),
};

/** The night is the nightly's (01:00-07:30 local, with margins): no block starts 00:30-07:45. */
const inNight = (ms: number) => { const d = new Date(ms); const hm = d.getHours() * 60 + d.getMinutes(); return hm >= 30 && hm < 7 * 60 + 45; };

export function main(argv: string[], deps: LabDeps = defaultDeps): number {
	const say = (m: string) => deps.say(oneLine(m));
	let evalDir = DEFAULT_EVAL_DIR, live = "", selectOnly = false;
	const cands: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i], v = argv[i + 1];
		if (k === "--eval-dir" && v) { evalDir = v; i++; }
		else if (k === "--live" && v) { live = v; i++; }
		else if (k === "--candidate" && v) { cands.push(v); i++; }
		else if (k === "--select-only") selectOnly = true;
		else { say(`lab-select: unknown or incomplete argument ${k.slice(0, 40)}`); return 64; }
	}
	if (!isModelName(live)) { say("lab-select: --live <model> is required (the model in model.conf)"); return 64; }
	if (cands.length < 1 || cands.length > MAX_CANDIDATES) { say(`lab-select: give 1 to ${MAX_CANDIDATES} --candidate models (models already in the agent's store)`); return 64; }
	for (const c of cands) {
		if (!isModelName(c)) { say(`lab-select: not a model name: ${c.slice(0, 80)}`); return 64; }
		if (c === live) { say(`lab-select: ${c} is the live model, which is compared anyway: name other candidates`); return 64; }
	}
	if (new Set(cands).size !== cands.length) { say("lab-select: a candidate is named twice"); return 64; }
	// The eval folder holds site data: it must exist with mode 700 (run.sh refuses otherwise too).
	let mode = -1;
	try { mode = fs.statSync(evalDir).mode & 0o777; } catch { /* missing */ }
	if (mode !== 0o700) { say(`lab-select: the eval folder is ${mode < 0 ? "missing" : `mode ${mode.toString(8)}, not 700`}: refusing`); return 1; }
	// The night belongs to the nightly: checked now and again before each candidate's block (a block can take hours).
	const nightRefusal = (): string | null => fs.existsSync(path.join(evalDir, ".nightly.lock")) ? "the nightly eval job holds its lock: try again in the daytime"
		: inNight(deps.now()) ? "00:30-07:45 belongs to the nightly eval job: run it in the daytime" : null;
	const r0 = nightRefusal();
	if (r0) { say(`lab-select: ${r0}`); return 75; }

	const epoch = activeEpoch(evalDir, new Date(deps.now()));
	const out = path.join(evalDir, "lab-select");
	ensureDir700(out);
	const liveSum = newestSummaryFor(path.join(evalDir, "results"), live, epoch);
	say(`lab-select: epoch ${epoch}; live ${live}: ${liveSum?.complete === true ? `open mean ${liveSum.open.mean.toFixed(3)} (n=${liveSum.open.n})` : "no complete block"}`);
	// Without a complete live block nothing can be compared: run nothing (a block costs hours).
	if (!selectOnly && liveSum?.complete !== true) { say("lab-select: no complete block of the live model in this epoch: run after a complete nightly block (nothing run)"); return 1; }
	for (const c of cands) {
		const have = newestSummaryFor(out, c, epoch);
		const why = liveSum ? needsRun(have, liveSum) : "no live block";
		if (why === null) { say(`lab-select: ${c}: a complete block of this epoch, prompt version and scorer is already there; not run again`); continue; }
		if (selectOnly) { say(`lab-select: ${c}: ${why} (--select-only: not run)`); continue; }
		const r = nightRefusal();
		if (r) { say(`lab-select: stopped before ${c}: ${r}; nothing chosen`); return 75; }
		say(`lab-select: ${c}: running one block of ${LAB_RUNS} runs over the open cases (run.sh; it waits while the agent is busy; cut at ${LAB_UNTIL})`);
		const rc = deps.runner(runArgs(evalDir, c, out));
		say(rc === 6 ? `lab-select: ${c}: block cut before the nightly (${LAB_UNTIL}): run again in the daytime to finish it` : `lab-select: ${c}: run.sh exit ${rc}`);
	}
	const sel = selectLab(liveSum, cands.map((c) => ({ model: c, summary: newestSummaryFor(out, c, epoch) })));
	for (const r of sel.rows) say(`lab-select: ${r.role} ${r.model}: ${r.mean === null ? "no mean" : `open mean ${r.mean.toFixed(3)} (n=${r.n})`}${r.usable ? "" : ` (not used: ${r.why})`}`);
	write600(path.join(out, "choice.json"), JSON.stringify({ at: new Date(deps.now()).toISOString(), epoch, live, chosen: sel.chosen, live_chosen: sel.live, reason: sel.reason, rows: sel.rows }, null, 2) + "\n");
	if (!sel.chosen) { say(`lab-select: nothing chosen: ${sel.reason}`); return 1; }
	say(`lab-select: chosen: ${sel.chosen} (${sel.reason})`);
	say(`lab-select: to pin it (the owner): python3 -I projects/management-agent/llm/model-digest.py record ~/.ollama-agent/models ${sel.chosen} ${LAB_PIN_HINT}`);
	return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
