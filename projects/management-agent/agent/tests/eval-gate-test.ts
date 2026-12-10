// eval-gate-test.ts: offline tests for the set-model.sh eval gate (agent/eval/gate.ts) and its shell hook.
// Run: node projects/management-agent/agent/tests/eval-gate-test.ts   (PASS/FAIL per check; exit 1 on a failure)
//
// Summary files are written into a temporary folder in the contract Task 3's runner keeps:
// <dir>/<modelFileKey(model)>__<promptVersion>.summary.json. The shell hook is exercised by extracting the gate
// function from set-model.sh into a stub script: set-model.sh itself is never run (it would change the live agent).
// Nothing here touches the live agent, broker or results folder. Fixtures use generic model names only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { modelFileKey } from "../eval/gate.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

const here = path.dirname(new URL(import.meta.url).pathname);
const gate = path.join(here, "..", "eval", "gate.ts");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-gate-test-"));
const V = "0123456789ab", OLD = "ffffffffffff";

type S = { model: string; promptVersion: string; cases: number; passed: number; reviewedCases: number; reviewedPassed: number; ungroundedTotal: number; at: string };
const sum = (model: string, o: Partial<S> = {}): S => ({ model, promptVersion: V, cases: 40, passed: 35, reviewedCases: 40, reviewedPassed: 35, ungroundedTotal: 2, at: "2026-12-10T10:00:00Z", ...o });
// A fresh results folder per scenario; `file` lets a scenario choose the version part of the name.
const dirFor = (name: string, list: S[]) => {
  const d = path.join(tmp, name); fs.mkdirSync(d);
  for (const s of list) fs.writeFileSync(path.join(d, `${modelFileKey(s.model)}__${s.promptVersion}.summary.json`), JSON.stringify(s));
  return d;
};
const run = (d: string, cur: string, cand: string, v = V) => {
  const r = spawnSync("node", [gate, d, cur, cand, v], { encoding: "utf8" });
  return { code: r.status, out: (r.stdout + r.stderr).trim() };
};

const CUR = "qwen3.8:27b-mlx", CAND = "lab/other-model:8b";

check("modelFileKey keeps safe characters", modelFileKey("a-B_c.1") === "a-B_c.1");
check("modelFileKey replaces ':' and '/'", modelFileKey(CAND) === "lab_other-model_8b" && modelFileKey(CUR) === "qwen3.8_27b-mlx");

{ const d = dirFor("better", [sum(CUR), sum(CAND, { reviewedPassed: 38 })]); const r = run(d, CUR, CAND);
  check("better candidate passes (exit 0)", r.code === 0, `${r.code} ${r.out}`); }
{ const d = dirFor("equal", [sum(CUR), sum(CAND)]); const r = run(d, CUR, CAND);
  check("equal candidate passes (exit 0)", r.code === 0, `${r.code} ${r.out}`); }
{ const d = dirFor("worse", [sum(CUR), sum(CAND, { reviewedPassed: 31 })]); const r = run(d, CUR, CAND);
  check("worse candidate refused (exit 3)", r.code === 3, `${r.code} ${r.out}`);
  check("refusal is one line naming both scores", r.out === "candidate scores 31/40, current 35/40: refused", r.out); }
{ const d = dirFor("ungr", [sum(CUR), sum(CAND, { reviewedPassed: 40, ungroundedTotal: 3 })]); const r = run(d, CUR, CAND);
  check("more ungrounded refused (exit 3)", r.code === 3, `${r.code} ${r.out}`);
  check("ungrounded refusal is one line", r.out.split("\n").length === 1 && /ungrounded/.test(r.out) && /refused/.test(r.out), r.out); }
{ const d = dirFor("nocand", [sum(CUR)]); const r = run(d, CUR, CAND);
  check("missing candidate summary exit 4", r.code === 4, `${r.code} ${r.out}`);
  check("exit 4 line names model, version and run.sh", r.out === `no eval for ${CAND} at prompt ${V}: run agent/eval/run.sh first`, r.out); }
{ const d = dirFor("nocur", [sum(CAND)]); const r = run(d, CUR, CAND);
  check("missing current summary exit 4", r.code === 4 && r.out.includes(CUR), `${r.code} ${r.out}`); }
{ const d = path.join(tmp, "absent"); const r = run(d, CUR, CAND);
  check("missing results folder exit 4", r.code === 4, `${r.code} ${r.out}`); }
{ // Unreviewed cases are ignored: the candidate wins on all cases but only 30/40 reviewed ones.
  const d = dirFor("unrev", [sum(CUR), sum(CAND, { cases: 80, passed: 80, reviewedCases: 40, reviewedPassed: 30 })]); const r = run(d, CUR, CAND);
  check("unreviewed cases ignored (refused on reviewed score)", r.code === 3 && r.out === "candidate scores 30/40, current 35/40: refused", `${r.code} ${r.out}`); }
{ // The reverse: the candidate is worse overall but equal on reviewed cases.
  const d = dirFor("unrev2", [sum(CUR), sum(CAND, { cases: 90, passed: 10, reviewedCases: 40, reviewedPassed: 35 })]); const r = run(d, CUR, CAND);
  check("unreviewed failures do not refuse", r.code === 0, `${r.code} ${r.out}`); }
{ // Different reviewed denominators compare as ratios (36/40 = 0.9 beats 17/20 = 0.85).
  const d = dirFor("ratio", [sum(CUR, { reviewedCases: 20, reviewedPassed: 17 }), sum(CAND, { reviewedCases: 40, reviewedPassed: 36 })]); const r = run(d, CUR, CAND);
  check("scores compare as ratios", r.code === 0, `${r.code} ${r.out}`); }
{ // No reviewed case at all means no evidence: never a pass.
  const d = dirFor("norev", [sum(CUR), sum(CAND, { reviewedCases: 0, reviewedPassed: 0 })]); const r = run(d, CUR, CAND);
  check("no reviewed cases exit 4", r.code === 4, `${r.code} ${r.out}`); }
{ // A summary for an older prompt version is not used (the candidate only has one for OLD).
  const d = dirFor("oldver", [sum(CUR), sum(CAND, { promptVersion: OLD, reviewedPassed: 40 })]); const r = run(d, CUR, CAND);
  check("older prompt version not used (exit 4)", r.code === 4, `${r.code} ${r.out}`); }
{ // A file name that claims the current version but whose content says another is not trusted either.
  const d = dirFor("lying", []);
  fs.writeFileSync(path.join(d, `${modelFileKey(CUR)}__${V}.summary.json`), JSON.stringify(sum(CUR)));
  fs.writeFileSync(path.join(d, `${modelFileKey(CAND)}__${V}.summary.json`), JSON.stringify(sum(CAND, { promptVersion: OLD })));
  const r = run(d, CUR, CAND);
  check("content's prompt version must match too", r.code === 4, `${r.code} ${r.out}`); }
{ // The newest summary (by `at`) wins when two files carry the same model and version.
  const d = dirFor("newest", [sum(CUR), sum(CAND, { reviewedPassed: 20, at: "2026-12-09T10:00:00Z" })]);
  fs.writeFileSync(path.join(d, "extra.summary.json"), JSON.stringify(sum(CAND, { reviewedPassed: 39, at: "2026-12-10T12:00:00Z" })));
  const r = run(d, CUR, CAND);
  check("newest summary for the model wins", r.code === 0, `${r.code} ${r.out}`); }
{ const d = dirFor("badjson", [sum(CUR)]); fs.writeFileSync(path.join(d, `${modelFileKey(CAND)}__${V}.summary.json`), "{not json");
  const r = run(d, CUR, CAND);
  check("unreadable summary counts as missing (exit 4)", r.code === 4, `${r.code} ${r.out}`); }
{ const r = spawnSync("node", [gate, tmp], { encoding: "utf8" });
  check("wrong argument count exits 2 with a usage line", r.status === 2 && /usage/i.test(r.stderr), `${r.status} ${r.stderr}`); }

// ---- The shell hook: the gate function is cut out of set-model.sh between marker lines and run with stubs. ----
const setModel = fs.readFileSync(path.join(here, "..", "set-model.sh"), "utf8");
const m = setModel.match(/^# BEGIN eval gate\n([\s\S]*?)^# END eval gate$/m);
check("set-model.sh carries the marked eval gate block", !!m);
const idxGate = setModel.indexOf("# BEGIN eval gate");
const idxMove = setModel.indexOf("\\mv -f -- $tmp $conf");
check("the gate block sits before model.conf is moved into place", idxGate > 0 && idxMove > idxGate);
check("the gate block's call also sits before the model load", setModel.indexOf("eval_gate ", idxGate) > 0);
if (m) {
  const logFile = path.join(tmp, "LOG.md");
  fs.writeFileSync(logFile, "# Log\n");
  const stubDir = path.join(tmp, "stub"); fs.mkdirSync(stubDir);
  const driver = path.join(stubDir, "driver.zsh");
  // The block is sourced with `here` pointing at a stub tree, so the node/log paths resolve to stubs; the stub
  // prompt-version.ts is optional per scenario (present: prints V; absent: the "no eval available" path).
  fs.writeFileSync(driver, `set -eu
here=$1; model=$2; cur=$3; resdir=$4
${m[1]}
eval_gate $cur $model
`);
  const mk = (name: string, withPv: boolean, list: S[]) => {
    const root = path.join(tmp, name); const agent = path.join(root, "agent"); fs.mkdirSync(path.join(agent, "eval"), { recursive: true });
    fs.copyFileSync(gate, path.join(agent, "eval", "gate.ts"));
    if (withPv) fs.writeFileSync(path.join(agent, "eval", "prompt-version.ts"), `console.log("${V}");\n`);
    // log-append.py is the real one; LOG.md is the temp file (SETMODEL_LOG overrides the default path for tests).
    const scripts = path.join(root, "..", "xcpng-migration", "scripts"); fs.mkdirSync(scripts, { recursive: true });
    const real = path.join(here, "..", "..", "..", "xcpng-migration", "scripts", "log-append.py");
    fs.copyFileSync(real, path.join(scripts, "log-append.py"));
    const res = dirFor(name + "-res", list);
    return { agent, res };
  };
  const hook = (name: string, withPv: boolean, list: S[], env: Record<string, string> = {}) => {
    const { agent, res } = mk(name, withPv, list);
    const r = spawnSync("zsh", [driver, agent, CAND, CUR, res], { encoding: "utf8", env: { ...process.env, SETMODEL_RESULTS_DIR: res, SETMODEL_LOG: logFile, ...env } });
    return { code: r.status, out: (r.stdout + r.stderr).trim() };
  };
  { const r = hook("h-ok", true, [sum(CUR), sum(CAND)]); check("hook: passing gate continues (exit 0)", r.code === 0, `${r.code} ${r.out}`); }
  { const r = hook("h-worse", true, [sum(CUR), sum(CAND, { reviewedPassed: 1 })]);
    check("hook: refusal exits non-zero and prints the gate's line", r.code !== 0 && r.out.includes("candidate scores 1/40, current 35/40: refused"), `${r.code} ${r.out}`); }
  { const r = hook("h-nopv", false, [sum(CUR), sum(CAND)]);
    check("hook: no prompt-version.ts means no eval (refused)", r.code !== 0 && /no eval/.test(r.out) && /SETMODEL_SKIP_EVAL=1/.test(r.out), `${r.code} ${r.out}`); }
  { const before = fs.readFileSync(logFile, "utf8");
    const r = hook("h-skip", true, [], { SETMODEL_SKIP_EVAL: "1" });
    const after = fs.readFileSync(logFile, "utf8");
    check("hook: SETMODEL_SKIP_EVAL=1 passes and says so", r.code === 0 && r.out.includes("eval gate skipped by SETMODEL_SKIP_EVAL=1"), `${r.code} ${r.out}`);
    check("hook: the skip is appended to the log", after.length > before.length && after.includes("eval gate skipped by SETMODEL_SKIP_EVAL=1") && after.includes(CAND), after); }
  { const r = hook("h-skip0", true, [], { SETMODEL_SKIP_EVAL: "0" });
    check("hook: SETMODEL_SKIP_EVAL other than 1 does not skip", r.code !== 0, `${r.code} ${r.out}`); }
}

if (process.env.KEEP) console.log(tmp); else fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
