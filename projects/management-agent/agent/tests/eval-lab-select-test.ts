// eval-lab-select-test.ts: offline tests for the lab model's selection (agent/eval/lab-select.ts; RSI R1 Task 11, E1 part 1,
// owner decision d4: the lab model is chosen by the yardstick's score, never by name).
// Run: node projects/management-agent/agent/tests/eval-lab-select-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// The selection rule over fake Summary v2 objects, the run.sh argument list, and the CLI end to end with a STUB runner that
// writes summary files into a scratch eval folder: run.sh, Ollama, the agent and the live eval folder are never touched, and
// the pin file is never written (that is the owner's deploy step with model-digest.py record). Generic model names only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { modelFileKey } from "../eval/gate.ts";
import { selectLab, runArgs, newestSummaryFor, main, LAB_PIN_HINT, type LabDeps } from "../eval/lab-select.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-lab-select-test-"));
const EPOCH = "2026-12-14", PV = "0123456789ab", SCORER = "eeeeeeeeeeee";
const SETTINGS = { context: 131072, maxTokens: 8192, reserve: 12288, background: 46694, keepRecent: 20000 };
const IDS = ["c1", "c2", "c3", "c4"];
const LIVE = "live-model:27b", A = "cand-a:70b", B = "cand-b:32b";
/** A Summary v2 whose open mean is `mean` (every open reviewed case at that rate), complete, this epoch and prompt version. */
const sum = (model: string, mean: number, o: Record<string, unknown> = {}): any => ({
	version: 2, model, promptVersion: PV, epoch: EPOCH, block: 1, runs: 5, complete: true, total: 6, unreviewed: 0,
	settings: SETTINGS, scorer: SCORER, caseSet: "aaaaaaaaaaaa", labelSet: "bbbbbbbbbbbb",
	open: { n: IDS.length, mean, lo: mean, hi: mean }, sealed: { tooFew: true, n: 0 }, byClass: {}, sources: {}, floors: {},
	delegated: { agreement: null, counted: false }, sealedIncluded: false, sealedReviewed: 0, noise: null,
	cases: Object.fromEntries(IDS.map((id) => [id, mean])), at: "2026-12-15T10:00:00.000Z", ...o,
});

// ---- the selection rule (d4) ----
{
	const r = selectLab(sum(LIVE, 0.6), [{ model: A, summary: sum(A, 0.8) }, { model: B, summary: sum(B, 0.7) }]);
	check("both candidates better than live: the higher open mean wins", r.chosen === A && r.live === false, JSON.stringify(r));
}
{
	const r = selectLab(sum(LIVE, 0.6), [{ model: A, summary: sum(A, 0.5) }, { model: B, summary: sum(B, 0.7) }]);
	check("one better, one worse: the better candidate wins", r.chosen === B && r.live === false, JSON.stringify(r));
}
{
	const r = selectLab(sum(LIVE, 0.75), [{ model: A, summary: sum(A, 0.5) }, { model: B, summary: sum(B, 0.7) }]);
	check("both below the live model: the live model is chosen", r.chosen === LIVE && r.live === true, JSON.stringify(r));
	check("both below: the reason says so", /below the live model/.test(r.reason ?? ""), r.reason ?? "");
}
{
	const r = selectLab(sum(LIVE, 0.6), [{ model: A, summary: sum(A, 0.7) }, { model: B, summary: sum(B, 0.7) }]);
	check("a tie between candidates: the first listed wins, and the reason says it was a tie", r.chosen === A && /tie/.test(r.reason ?? ""), JSON.stringify(r));
}
{
	const r = selectLab(sum(LIVE, 0.7), [{ model: A, summary: sum(A, 0.7) }, { model: B, summary: sum(B, 0.5) }]);
	check("the best candidate EQUAL to live is not below it: the candidate wins", r.chosen === A && r.live === false, JSON.stringify(r));
}
{
	const r = selectLab(sum(LIVE, 0.6), [{ model: A, summary: sum(A, 0.9, { complete: false }) }, { model: B, summary: sum(B, 0.7) }]);
	const ra = r.rows.find((x) => x.model === A);
	check("an incomplete candidate block is excluded (not counted as 0, not as its mean) and named", r.chosen === B && ra?.usable === false && /complete/.test(ra?.why ?? ""), JSON.stringify(r));
}
for (const [what, o] of [["prompt version", { promptVersion: "ffffffffffff" }], ["scorer", { scorer: "dddddddddddd" }], ["epoch", { epoch: "2026-12-07" }],
	["settings", { settings: { ...SETTINGS, context: 65536 } }], ["open case set", { cases: { c1: 1, c2: 1, c3: 1, c9: 1 } }], ["runs", { runs: 1 }],
	["model name", { model: "someone-else:1b" }]] as const) {
	const r = selectLab(sum(LIVE, 0.6), [{ model: A, summary: sum(A, 0.9, o) }, { model: B, summary: sum(B, 0.7) }]);
	const ra = r.rows.find((x) => x.model === A);
	check(`a candidate with another ${what} than the live block is excluded`, r.chosen === B && ra?.usable === false, JSON.stringify(ra));
}
{
	const r = selectLab(sum(LIVE, 0.6), [{ model: A, summary: null }, { model: B, summary: sum(B, 0.7, { open: { n: 0, mean: 0, lo: 0, hi: 0 } }) }]);
	check("no usable candidate: no choice at all (never the live model by default), with the reason", r.chosen === null && /no candidate/.test(r.reason ?? ""), JSON.stringify(r));
}
{
	const r = selectLab(null, [{ model: A, summary: sum(A, 0.8) }]);
	check("no live block in this epoch: no choice", r.chosen === null && /live model/.test(r.reason ?? ""), JSON.stringify(r));
	const r2 = selectLab(sum(LIVE, 0.6, { complete: false }), [{ model: A, summary: sum(A, 0.8) }]);
	check("an incomplete live block: no choice", r2.chosen === null, JSON.stringify(r2));
}

// ---- run.sh's arguments ----
{
	const ev = path.join(tmp, "args-eval"); fs.mkdirSync(path.join(ev, "cases", "open"), { recursive: true, mode: 0o700 });
	const a1 = runArgs(ev, A, path.join(ev, "lab-select"));
	check("run.sh arguments: open cases, the candidate, 5 runs, its own --out, cut at 00:30, the eval folder", JSON.stringify(a1) === JSON.stringify(["--cases", path.join(ev, "cases", "open"), "--model", A, "--runs", "5", "--out", path.join(ev, "lab-select"), "--until", "00:30", "--eval-dir", ev]), JSON.stringify(a1));
	fs.writeFileSync(path.join(ev, "labels.json"), "[]");
	const a2 = runArgs(ev, A, path.join(ev, "lab-select"));
	check("run.sh arguments: the eval folder's labels.json when present (the same reviewed cases as the baseline)", a2.join(" ").includes(`--labels ${path.join(ev, "labels.json")}`), JSON.stringify(a2));
	check("run.sh arguments: never --sealed, --resume or the baseline's results folder", !a2.includes("--sealed") && !a2.includes("--resume") && !a2.some((x) => x.endsWith(`${path.sep}results`)), JSON.stringify(a2));
}

// ---- the newest summary of a model in a folder ----
{
	const d = path.join(tmp, "newest"); fs.mkdirSync(d);
	const put = (s: any, name = `${modelFileKey(s.model)}__${s.promptVersion}__e${s.epoch}.summary.json`) => fs.writeFileSync(path.join(d, name), JSON.stringify(s));
	put(sum(A, 0.5, { at: "2026-12-15T09:00:00.000Z" }));
	put(sum(A, 0.8, { promptVersion: "aaaaaaaaaaaa", at: "2026-12-15T11:00:00.000Z" }));
	put(sum(A, 0.9, { epoch: "2026-12-07", at: "2026-12-15T12:00:00.000Z" }));
	fs.writeFileSync(path.join(d, `${modelFileKey(A)}__x__e${EPOCH}.summary.json`), "not json");
	const f = newestSummaryFor(d, A, EPOCH);
	check("newest summary: of this epoch only, the newest by its time, unreadable files skipped", f?.open.mean === 0.8, JSON.stringify(f?.open));
	check("newest summary: none for an unknown model or a missing folder", newestSummaryFor(d, B, EPOCH) === null && newestSummaryFor(path.join(tmp, "nope"), A, EPOCH) === null);
}

// ---- the CLI end to end with a stub runner ----
/** A scratch eval folder (mode 700) holding the live model's complete nightly block in results/, and an epoch manifest. */
function evalDir(name: string, liveMean = 0.6): string {
	const ev = path.join(tmp, name);
	fs.mkdirSync(path.join(ev, "cases", "open"), { recursive: true, mode: 0o700 });
	fs.mkdirSync(path.join(ev, "results"), { recursive: true, mode: 0o700 });
	fs.mkdirSync(path.join(ev, "epochs"), { recursive: true, mode: 0o700 });
	fs.chmodSync(ev, 0o700);
	fs.writeFileSync(path.join(ev, "epochs", `${EPOCH}.json`), JSON.stringify({ epoch: EPOCH, cases: [], labels: "" }));
	fs.writeFileSync(path.join(ev, "results", `${modelFileKey(LIVE)}__${PV}__e${EPOCH}.summary.json`), JSON.stringify(sum(LIVE, liveMean, { sealedIncluded: true })));
	return ev;
}
const NOW = new Date(2026, 11, 15, 14, 0, 0).getTime(); // 14:00 local: daytime
function run(argv: string[], means: Record<string, number>, o: { now?: number; afterRun?: number; exits?: Record<string, number> } = {}) {
	const calls: string[][] = [], out: string[] = [];
	const deps: LabDeps = {
		// `afterRun`: the clock once a block has run (a block takes hours: it can end in the night).
		now: () => (o.afterRun !== undefined && calls.length > 0 ? o.afterRun : o.now ?? NOW),
		say: (m) => out.push(m),
		runner: (args) => {
			calls.push(args);
			const model = args[args.indexOf("--model") + 1], dir = args[args.indexOf("--out") + 1];
			if (o.exits && model in o.exits) return o.exits[model]; // e.g. 6: cut by --until, no summary written
			if (!(model in means)) return 2; // the stub "fails" a model it has no figure for: no summary written
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, `${modelFileKey(model)}__${PV}__e${EPOCH}.summary.json`), JSON.stringify(sum(model, means[model])));
			return 0;
		},
	};
	const rc = main(argv, deps);
	return { rc, calls, out, text: out.join("\n") };
}
const liveFile = (ev: string) => path.join(ev, "results", `${modelFileKey(LIVE)}__${PV}__e${EPOCH}.summary.json`);
{
	const ev = evalDir("cli-1");
	const before = fs.readFileSync(liveFile(ev), "utf8");
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B], { [A]: 0.8, [B]: 0.7 });
	check("CLI: exit 0 with a choice", r.rc === 0, `rc ${r.rc}: ${r.text}`);
	check("CLI: run.sh called once per candidate with the lab-select --out", r.calls.length === 2 && r.calls.every((c) => c[c.indexOf("--out") + 1] === path.join(ev, "lab-select")), JSON.stringify(r.calls));
	check("CLI: says the chosen model and the owner's record command for the lab pin", r.text.includes(`chosen: ${A}`) && r.text.includes(`model-digest.py record`) && r.text.includes(`${A} `) && r.text.includes(LAB_PIN_HINT), r.text);
	check("CLI: the baseline's results are untouched", fs.readFileSync(liveFile(ev), "utf8") === before && fs.readdirSync(path.join(ev, "results")).length === 1);
	check("CLI: never writes the lab pin (the owner's step)", !fs.existsSync(path.join(ev, "agent-llm-lab.json")) && !r.text.includes("wrote the pin"));
	const choice = path.join(ev, "lab-select", "choice.json");
	check("CLI: the choice and its table kept in lab-select/choice.json, mode 600", fs.existsSync(choice) && (fs.statSync(choice).mode & 0o777) === 0o600 && JSON.parse(fs.readFileSync(choice, "utf8")).chosen === A);
	check("CLI: the lab-select folder is mode 700", (fs.statSync(path.join(ev, "lab-select")).mode & 0o777) === 0o700);
	check("CLI: every printed line is one line", r.out.every((m) => !/[\n\r]/.test(m)));
	// A second run reuses the complete blocks already there (no second block of 5 runs).
	const r2 = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B], { [A]: 0.8, [B]: 0.7 });
	check("CLI rerun: a candidate with a complete comparable block is not run again", r2.rc === 0 && r2.calls.length === 0 && r2.text.includes(`chosen: ${A}`), r2.text);
}
{
	const ev = evalDir("cli-live", 0.9);
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B], { [A]: 0.8, [B]: 0.7 });
	check("CLI: both below the live model: the live model chosen, said, and its record command", r.rc === 0 && r.text.includes(`chosen: ${LIVE}`) && /below the live model/.test(r.text) && r.text.includes(`record`), r.text);
}
{
	const ev = evalDir("cli-fail");
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B], {});
	check("CLI: no candidate block (both runs failed): exit 1, no choice, no record command", r.rc === 1 && !r.text.includes("record") && /no candidate/.test(r.text), r.text);
}
{
	const ev = evalDir("cli-select-only");
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--select-only"], { [A]: 0.8 });
	check("CLI --select-only: run.sh never called", r.calls.length === 0 && r.rc === 1, r.text);
}
{
	const ev = evalDir("cli-bad");
	for (const [what, argv] of [
		["a candidate that is not a model name", ["--eval-dir", ev, "--live", LIVE, "--candidate", "bad name;x"]],
		["the live model as a candidate", ["--eval-dir", ev, "--live", LIVE, "--candidate", LIVE]],
		["no candidate", ["--eval-dir", ev, "--live", LIVE]],
		["three candidates", ["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B, "--candidate", "cand-c:8b"]],
		["no --live", ["--eval-dir", ev, "--candidate", A]],
		["an unknown argument", ["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--pull"]],
	] as const) {
		const r = run([...argv], { [A]: 0.8 });
		check(`CLI refuses ${what} (exit 64, run.sh never called)`, r.rc === 64 && r.calls.length === 0, `rc ${r.rc}: ${r.text}`);
	}
}
{
	const ev = evalDir("cli-lock");
	fs.writeFileSync(path.join(ev, ".nightly.lock"), "123");
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A], { [A]: 0.8 });
	check("CLI: the nightly's lock held: refused, run.sh never called", r.rc === 75 && r.calls.length === 0 && /nightly/.test(r.text), r.text);
	fs.rmSync(path.join(ev, ".nightly.lock"));
	const night = new Date(2026, 11, 15, 3, 0, 0).getTime();
	const r2 = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A], { [A]: 0.8 }, { now: night });
	check("CLI: inside the nightly's window (03:00): refused, run.sh never called", r2.rc === 75 && r2.calls.length === 0, r2.text);
}
{
	// The clock moves into the night while candidate A's block runs: B is not started, nothing chosen.
	const ev = evalDir("cli-into-night");
	const night = new Date(2026, 11, 16, 0, 40, 0).getTime();
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B], { [A]: 0.8, [B]: 0.7 }, { afterRun: night });
	check("CLI: the night reached between candidates: the second block not started, exit 75, nothing chosen", r.rc === 75 && r.calls.length === 1 && /stopped before/.test(r.text) && !r.text.includes("chosen:"), `rc ${r.rc} calls ${r.calls.length}: ${r.text}`);
}
{
	const ev = evalDir("cli-cut");
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A, "--candidate", B], { [B]: 0.7 }, { exits: { [A]: 6 } });
	check("CLI: a block cut by --until (exit 6) is said as cut before the nightly, to be finished by a daytime rerun", /cand-a:70b: block cut before the nightly \(00:30\): run again in the daytime/.test(r.text) && r.text.includes(`chosen: ${B}`), r.text);
}
{
	const ev = evalDir("cli-nolive");
	fs.rmSync(liveFile(ev));
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A], { [A]: 0.8 });
	check("CLI: no complete live block: nothing run (a block costs hours), exit 1", r.rc === 1 && r.calls.length === 0 && /no complete block of the live model/.test(r.text), r.text);
}
{
	// A complete candidate block of the same prompt version but another open case set: not rerun, excluded and named.
	const ev = evalDir("cli-otherset");
	fs.mkdirSync(path.join(ev, "lab-select"), { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(ev, "lab-select", `${modelFileKey(A)}__${PV}__e${EPOCH}.summary.json`), JSON.stringify(sum(A, 0.9, { cases: { c1: 1, c9: 1 } })));
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A], { [A]: 0.8 });
	check("CLI: a complete block with another open case set is not rerun; excluded, nothing chosen", r.rc === 1 && r.calls.length === 0 && /another set of open reviewed cases/.test(r.text), r.text);
	// A complete block of an OLDER prompt version is run again (a new block under the current one).
	fs.rmSync(path.join(ev, "lab-select", `${modelFileKey(A)}__${PV}__e${EPOCH}.summary.json`));
	fs.writeFileSync(path.join(ev, "lab-select", `${modelFileKey(A)}__ffffffffffff__e${EPOCH}.summary.json`), JSON.stringify(sum(A, 0.9, { promptVersion: "ffffffffffff" })));
	const r2 = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A], { [A]: 0.8 });
	check("CLI: a complete block of another prompt version is run again", r2.rc === 0 && r2.calls.length === 1 && r2.text.includes(`chosen: ${A}`), r2.text);
}
{
	const ev = evalDir("cli-mode");
	fs.chmodSync(ev, 0o755);
	const r = run(["--eval-dir", ev, "--live", LIVE, "--candidate", A], { [A]: 0.8 });
	check("CLI: an eval folder not mode 700 is refused", r.rc === 1 && r.calls.length === 0, r.text);
}
{
	// Nothing here may download: the source names no pull and no download route.
	const src = fs.readFileSync(new URL("../eval/lab-select.ts", import.meta.url), "utf8");
	check("lab-select.ts holds no download path (no pull, no /api/)", !/\bpull\b|\/api\//i.test(src.replace(/--pull/g, "")));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails === 0 ? "ALL PASS" : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
