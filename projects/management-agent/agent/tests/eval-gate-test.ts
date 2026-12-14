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

// Summary v2 (results.ts): per-case rates of the OPEN reviewed cases in `cases`; the sealed rates sit in <dir>/sealed/<same file>.
type S = { version?: number; runs?: number; sealedIncluded?: boolean; sealedReviewed?: number; model: string; promptVersion: string; epoch?: string; block?: number; complete?: unknown; open: any; sealed: any; floors: Record<string, number>; cases: Record<string, number>; caseSet?: unknown; labelSet?: unknown; settings?: unknown; scorer?: unknown; at: string };
const SETTINGS = { context: 65536, maxTokens: 8192, reserve: 12288, background: 12288, keepRecent: 20000 };
const EPOCH = "2026-12-14";
const IDS = Array.from({ length: 40 }, (_, i) => `c${i}`);
/** Per-case rates: every case at `rate`, the first `drop` cases at 0 instead. */
const rates = (rate: number, drop = 0) => Object.fromEntries(IDS.map((id, i) => [id, i < drop ? 0 : rate]));
const mean = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0) / Object.values(c).length;
const sum = (model: string, o: Partial<S> = {}): S => { const cases = o.cases ?? rates(1, 3);
  return { version: 2, runs: 5, sealedIncluded: true, sealedReviewed: 4, model, promptVersion: V, epoch: EPOCH, block: 1, complete: true, open: { n: 40, mean: mean(cases), lo: 0.8, hi: 0.95 }, sealed: { tooFew: true, n: 4 }, floors: {}, cases, caseSet: "aaaaaaaaaaaa", labelSet: "bbbbbbbbbbbb", settings: SETTINGS, scorer: "eeeeeeeeeeee", at: "2026-12-10T10:00:00Z", ...o }; };
/** A sealed-side file for a summary: sealed per-case rates for ten sealed cases. */
const sealedFile = (s: S, cases: Record<string, number>, o: Record<string, unknown> = {}) => ({ version: 2, model: s.model, promptVersion: s.promptVersion, epoch: s.epoch, block: s.block, scorer: s.scorer, caseSet: s.caseSet, labelSet: s.labelSet, cases, at: s.at, ...o });
const SEALED_IDS = Array.from({ length: 10 }, (_, i) => `s${i}`);
const sRates = (rate: number, drop = 0) => Object.fromEntries(SEALED_IDS.map((id, i) => [id, i < drop ? 0 : rate]));
// A fresh results folder per scenario; `sealed` adds the sealed side for the models named.
const dirFor = (name: string, list: S[], sealed: Record<string, Record<string, number>> = {}) => {
  const d = path.join(tmp, name); fs.mkdirSync(d);
  for (const s of list) {
    const f = `${modelFileKey(s.model)}__${s.promptVersion}__e${s.epoch ?? EPOCH}.summary.json`;
    fs.writeFileSync(path.join(d, f), JSON.stringify(s));
    if (sealed[s.model]) { fs.mkdirSync(path.join(d, "sealed"), { recursive: true }); fs.writeFileSync(path.join(d, "sealed", f), JSON.stringify(sealedFile(s, sealed[s.model]))); }
  }
  return d;
};
const run = (d: string, cur: string, cand: string, v = V, epoch?: string) => {
  const r = spawnSync("node", [gate, d, cur, cand, v, ...(epoch ? [epoch] : [])], { encoding: "utf8" });
  return { code: r.status, out: (r.stdout + r.stderr).trim() };
};

const CUR = "qwen3.8:27b-mlx", CAND = "lab/other-model:8b";

check("modelFileKey keeps safe characters", modelFileKey("a-B_c.1") === "a-B_c.1");
check("modelFileKey replaces ':' and '/'", modelFileKey(CAND) === "lab_other-model_8b" && modelFileKey(CUR) === "qwen3.8_27b-mlx");

// ---- Ruling D and Q: paired comparison on the open set ----
{ const d = dirFor("better", [sum(CUR, { cases: rates(1, 12) }), sum(CAND, { cases: rates(1, 0) })]); const r = run(d, CUR, CAND);
  check("a candidate better on the open set passes (exit 0) and says so", r.code === 0 && /better on the open set/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("equal", [sum(CUR), sum(CAND)]); const r = run(d, CUR, CAND);
  check("an equal candidate is not worse: passes (exit 0), one line", r.code === 0 && r.out.split("\n").length === 1 && /eval gate passed/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("worse", [sum(CUR), sum(CAND, { cases: rates(1, 12) })]); const r = run(d, CUR, CAND);
  check("a clearly worse candidate is refused (exit 3) in one line", r.code === 3 && /not shown to be as good on the open set/.test(r.out) && /refused/.test(r.out) && r.out.split("\n").length === 1, `${r.code} ${r.out}`); }
{ // The margin on a bigger set: one case lost of 100 is inside it, five lost of 100 is not. (On forty cases a single lost case
  // already widens the bootstrap interval past -0.05: the interval measures the case set, Ruling D.)
  const big = (drop: number) => Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i < drop ? 0 : 1]));
  const lost1 = dirFor("lost1", [sum(CUR, { cases: big(0) }), sum(CAND, { cases: big(1) })]);
  const lost5 = dirFor("lost5", [sum(CUR, { cases: big(0) }), sum(CAND, { cases: big(5) })]);
  check("a loss of one case in a hundred is inside the margin (not worse)", run(lost1, CUR, CAND).code === 0, run(lost1, CUR, CAND).out);
  check("a loss of five cases in a hundred is refused", run(lost5, CUR, CAND).code === 3, run(lost5, CUR, CAND).out); }
{ // Paired: a candidate that trades cases is judged per case, not by the totals.
  const d = dirFor("trade", [sum(CUR, { cases: rates(1, 0) }), sum(CAND, { cases: { ...rates(1, 0), c0: 0.2, c1: 0.2, c2: 0.2, c3: 0.2, c4: 0.2, c5: 0.2, c6: 0.2, c7: 0.2 } })]);
  check("per-case differences decide (eight cases down 0.8 each is refused)", run(d, CUR, CAND).code === 3, run(d, CUR, CAND).out); }
// ---- floors ----
{ const d = dirFor("floors", [sum(CUR, { floors: { ungrounded: 1 } }), sum(CAND, { cases: rates(1, 0), floors: { ungrounded: 1, "action-claim": 1 } })]); const r = run(d, CUR, CAND);
  check("a candidate with more floor hits is refused whatever its pass rate (exit 3, one line)", r.code === 3 && /floor/.test(r.out) && /refused/.test(r.out) && r.out.split("\n").length === 1, `${r.code} ${r.out}`); }
{ const d = dirFor("floors-eq", [sum(CUR, { floors: { ungrounded: 2 } }), sum(CAND, { floors: { "tool-not-offered": 2 } })]); const r = run(d, CUR, CAND);
  check("equal floor totals do not refuse", r.code === 0 && /floors 2 against 2/.test(r.out), `${r.code} ${r.out}`); }
// ---- sealed set ----
{ const d = dirFor("sealed-few", [sum(CUR), sum(CAND)]); const r = run(d, CUR, CAND);
  check("a sealed set with too few reviewed cases: open alone, and the line says 'too few sealed cases'", r.code === 0 && /too few sealed cases/.test(r.out), `${r.code} ${r.out}`); }
{ const mk = (name: string, cand: Record<string, number>, cur = sRates(1)) => dirFor(name, [sum(CUR, { sealed: { n: 10, mean: 1, lo: 1, hi: 1 } }), sum(CAND, { sealed: { n: 10, mean: 0.5, lo: 0, hi: 1 } })], { [CUR]: cur, [CAND]: cand });
  const ok = run(mk("sealed-ok", sRates(1)), CUR, CAND);
  check("enough sealed cases and not worse: passes, the line names the sealed figures", ok.code === 0 && /sealed [+-]/.test(ok.out) && !/too few/.test(ok.out), `${ok.code} ${ok.out}`);
  const bad = run(mk("sealed-bad", sRates(1, 6)), CUR, CAND);
  check("worse on the sealed set is refused though the open set is equal", bad.code === 3 && /sealed set/.test(bad.out), `${bad.code} ${bad.out}`);
  const d = dirFor("sealed-gone", [sum(CUR, { sealed: { n: 10, mean: 1, lo: 1, hi: 1 } }), sum(CAND, { sealed: { n: 10, mean: 1, lo: 1, hi: 1 } })], { [CUR]: sRates(1) });
  const gone = run(d, CUR, CAND);
  check("sealed rates missing for a model with a full sealed clause: exit 4", gone.code === 4 && /sealed rates missing/.test(gone.out), `${gone.code} ${gone.out}`); }
// ---- fix round 1: block size and the sealed accounting ----
{ const d = dirFor("runs1", [sum(CUR), sum(CAND, { runs: 1 })]); const r = run(d, CUR, CAND);
  check("a candidate block of 1 run is refused (exit 4): the gate needs a complete block of 5", r.code === 4 && /1 run\(s\)/.test(r.out) && /needs a complete block of 5/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("runs1-cur", [sum(CUR, { runs: 1, floors: {} }), sum(CAND, { floors: { ungrounded: 3 } })]); const r = run(d, CUR, CAND);
  check("a current block of 1 run is refused too, so floor totals are never compared across block sizes", r.code === 4, `${r.code} ${r.out}`); }
{ const d = dirFor("sealed-left-out", [sum(CUR, { sealedIncluded: false, sealedReviewed: 30 }), sum(CAND, { sealedIncluded: false, sealedReviewed: 30 })]); const r = run(d, CUR, CAND);
  check("both run without --sealed while 30 reviewed sealed cases exist: refused (exit 4), 'rerun with --sealed'", r.code === 4 && /sealed set was left out/.test(r.out) && /--sealed/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("sealed-left-out-few", [sum(CUR, { sealedIncluded: false, sealedReviewed: 4, sealed: { tooFew: true, n: 0 } }), sum(CAND, { sealedIncluded: false, sealedReviewed: 4, sealed: { tooFew: true, n: 0 } })]); const r = run(d, CUR, CAND);
  check("left out with fewer than 10 reviewed sealed cases in the epoch: open alone, 'too few sealed cases'", r.code === 0 && /too few sealed cases/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("no-accounting", [sum(CUR), sum(CAND, { sealedIncluded: undefined })]); const r = run(d, CUR, CAND);
  check("a summary with no sealed accounting is refused (exit 4)", r.code === 4 && /older runner/.test(r.out), `${r.code} ${r.out}`); }
// ---- finding the summaries ----
{ const d = dirFor("nocand", [sum(CUR)]); const r = run(d, CUR, CAND);
  check("missing candidate summary exit 4", r.code === 4, `${r.code} ${r.out}`);
  check("exit 4 line names model, version and run.sh", r.out === `no eval for ${CAND} at prompt ${V}: run agent/eval/run.sh first`, r.out); }
{ const d = dirFor("nocur", [sum(CAND)]); const r = run(d, CUR, CAND);
  check("missing current summary exit 4", r.code === 4 && r.out.includes(CUR), `${r.code} ${r.out}`); }
{ const d = path.join(tmp, "absent"); const r = run(d, CUR, CAND);
  check("missing results folder exit 4", r.code === 4, `${r.code} ${r.out}`); }
{ const d = dirFor("norev", [sum(CUR), sum(CAND, { open: { n: 0, mean: 0, lo: 0, hi: 0 }, cases: {} })]); const r = run(d, CUR, CAND);
  check("no reviewed case exit 4", r.code === 4 && /no reviewed case/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("v1", [sum(CUR), sum(CAND, { version: 1 })]); const r = run(d, CUR, CAND);
  check("a Summary v1 file is not used (exit 4)", r.code === 4, `${r.code} ${r.out}`); }
{ const d = dirFor("oldver", [sum(CUR), sum(CAND, { promptVersion: OLD })]); const r = run(d, CUR, CAND);
  check("older prompt version not used (exit 4)", r.code === 4, `${r.code} ${r.out}`); }
{ const d = dirFor("newest", [sum(CUR), sum(CAND, { cases: rates(1, 12), at: "2026-12-09T10:00:00Z" })]);
  fs.writeFileSync(path.join(d, "extra.summary.json"), JSON.stringify(sum(CAND, { at: "2026-12-10T12:00:00Z" })));
  const r = run(d, CUR, CAND);
  check("the newest summary for the model wins", r.code === 0, `${r.code} ${r.out}`); }
{ const d = dirFor("badjson", [sum(CUR)]); fs.writeFileSync(path.join(d, `${modelFileKey(CAND)}__${V}__e${EPOCH}.summary.json`), "{not json");
  const r = run(d, CUR, CAND);
  check("unreadable summary counts as missing (exit 4)", r.code === 4, `${r.code} ${r.out}`); }
// ---- epochs ----
{ const d = dirFor("epoch", [sum(CUR), sum(CAND, { epoch: "2026-12-07" })]); const r = run(d, CUR, CAND);
  check("different epochs are refused with exit 4 (no epoch argument: the newest of each model)", r.code === 4 && /different epochs/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("epoch-arg", [sum(CUR), sum(CAND, { epoch: "2026-12-07" })]); const r = run(d, CUR, CAND, V, EPOCH);
  check("an epoch argument looks only at that epoch (the candidate has none there: exit 4)", r.code === 4 && /epoch 2026-12-14/.test(r.out) && r.out.includes(CAND), `${r.code} ${r.out}`); }
{ const d = dirFor("epoch-ok", [sum(CUR), sum(CUR, { epoch: "2026-12-07", at: "2026-12-11T10:00:00Z" }), sum(CAND), sum(CAND, { epoch: "2026-12-07", at: "2026-12-11T10:00:00Z" })]);
  const r = run(d, CUR, CAND, V, "2026-12-07");
  check("with an epoch argument the older epoch's pair is compared", r.code === 0, `${r.code} ${r.out}`); }
// ---- Completeness, case set, labels and settings ----
{ const d = dirFor("incomplete", [sum(CUR), sum(CAND, { complete: false })]); const r = run(d, CUR, CAND);
  check("an incomplete candidate block (complete:false) is refused with exit 4", r.code === 4 && /incomplete block/.test(r.out) && r.out.includes(CAND), `${r.code} ${r.out}`); }
{ const d = dirFor("incomplete-cur", [sum(CUR, { complete: false }), sum(CAND)]); const r = run(d, CUR, CAND);
  check("an incomplete current block is refused with exit 4", r.code === 4 && /incomplete block/.test(r.out) && r.out.includes(CUR), `${r.code} ${r.out}`); }
{ const d = dirFor("complete-string", [sum(CUR), sum(CAND, { complete: "true" })]); const r = run(d, CUR, CAND);
  check("complete must be the boolean true (a string is refused)", r.code === 4, `${r.code} ${r.out}`); }
{ const d = dirFor("newer-incomplete", [sum(CUR), sum(CAND, { at: "2026-12-09T10:00:00Z" })]);
  fs.writeFileSync(path.join(d, "newer.summary.json"), JSON.stringify(sum(CAND, { complete: false, at: "2026-12-10T12:00:00Z" })));
  const r = run(d, CUR, CAND);
  check("a newer incomplete block is not masked by an older complete one (exit 4)", r.code === 4 && /incomplete/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("caseset", [sum(CUR), sum(CAND, { caseSet: "cccccccccccc" })]); const r = run(d, CUR, CAND);
  check("different case sets are refused with exit 4 and say so", r.code === 4 && /case sets differ/.test(r.out) && /rerun both/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("labelset", [sum(CUR), sum(CAND, { labelSet: "dddddddddddd" })]); const r = run(d, CUR, CAND);
  check("different label sets are refused with exit 4", r.code === 4 && /labels differ/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("scorer", [sum(CUR), sum(CAND, { scorer: "ffffffffffff" })]); const r = run(d, CUR, CAND);
  check("runs scored by different scorer versions are refused with exit 4", r.code === 4 && /scorer versions/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("noscorer", [sum(CUR), sum(CAND, { scorer: undefined })]); const r = run(d, CUR, CAND);
  check("a summary without a scorer version is refused with exit 4", r.code === 4 && /older runner/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("settings", [sum(CUR), sum(CAND, { settings: { ...SETTINGS, background: 0 } })]); const r = run(d, CUR, CAND);
  check("different context or compaction settings are refused with exit 4", r.code === 4 && /settings differ/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("oldrunner", [sum(CUR, { caseSet: undefined, labelSet: undefined, settings: undefined }), sum(CAND)]); const r = run(d, CUR, CAND);
  check("a summary with no case set or settings is refused with exit 4", r.code === 4 && /older runner/.test(r.out), `${r.code} ${r.out}`); }
{ const d = dirFor("self", [sum(CUR)]); const r = run(d, CUR, CUR);
  check("a context-only change (candidate = current) passes once a complete eval exists", r.code === 0, `${r.code} ${r.out}`); }
{ const d = dirFor("self-none", []); const r = run(d, CUR, CUR);
  check("a context-only change with no eval is refused (exit 4)", r.code === 4, `${r.code} ${r.out}`); }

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
// Outside the block (the stub cannot run it): set-model.sh loads site.sh and exports the six SITE_* values before the gate.
{ const src = setModel.indexOf("source $here/../../xcpng-migration/scripts/site.sh || exit 1");
  const exp = setModel.indexOf("export SITE_HOST_NAME SITE_DOM0 SITE_XO SITE_AGW SITE_LAN_PREFIX SITE_SBX_PREFIX");
  check("set-model.sh sources site.sh and exports the six SITE_* values before the gate", src > 0 && exp > src && exp < idxGate); }
{ // The admin token is kept as a plain shell variable right after it is loaded, so no child process inherits it.
  const load = setModel.indexOf("secret_load AGENT_LLM_ADMIN_TOKEN"), unx = setModel.indexOf("typeset +x AGENT_LLM_ADMIN_TOKEN");
  check("set-model.sh unexports the admin token straight after loading it, before any child runs", load > 0 && unx > load && unx < setModel.indexOf("llm -fsS")); }
{ // The pattern it relies on: an unexported variable reaches a process substitution (llm's curl -K) but no child's environment.
  const r = spawnSync("zsh", ["-c", 'T=dummy-value; typeset -x T; typeset +x T; print -r -- "$(cat <(print -r -- ${#T}))"; env | grep -c "^T=" || true'], { encoding: "utf8" });
  check("an unexported variable is seen by a process substitution and not by a child's environment", r.stdout.trim().split("\n").join(",") === "11,0", r.stdout); }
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
  // The node children must not see the proxy's admin token: both stubs refuse (exit 9) when it is in their environment.
  const NOTOKEN = `if (process.env.AGENT_LLM_ADMIN_TOKEN !== undefined) { console.error("admin token leaked"); process.exit(9); }\n`;
  const mk = (name: string, withPv: boolean, list: S[]) => {
    const root = path.join(tmp, name); const agent = path.join(root, "agent"); fs.mkdirSync(path.join(agent, "eval"), { recursive: true });
    fs.writeFileSync(path.join(agent, "eval", "gate.ts"), NOTOKEN + fs.readFileSync(gate, "utf8"));
    // gate.ts imports the statistics beside it (results.ts only as a type, erased).
    fs.copyFileSync(path.join(here, "..", "eval", "stats.ts"), path.join(agent, "eval", "stats.ts"));
    if (withPv) fs.writeFileSync(path.join(agent, "eval", "prompt-version.ts"), NOTOKEN + `console.log("${V}");\n`);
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
  { const r = hook("h-token", true, [sum(CUR), sum(CAND)], { AGENT_LLM_ADMIN_TOKEN: "dummy-admin-token" });
    check("hook: with the admin token exported, neither node child sees it (the gate still passes)", r.code === 0 && !/leaked/.test(r.out), `${r.code} ${r.out}`);
    check("hook: the admin token never appears in the hook's output", !r.out.includes("dummy-admin-token")); }
  { // The stub check is real: a node child run WITHOUT env -u does see the exported token (so the check above can fail).
    const { agent } = mk("h-control", true, []);
    const r = spawnSync("node", [path.join(agent, "eval", "prompt-version.ts")], { encoding: "utf8", env: { ...process.env, AGENT_LLM_ADMIN_TOKEN: "dummy-admin-token" } });
    check("control: the token stub refuses when the token is present", r.status === 9, String(r.status)); }
  { const r = hook("h-worse", true, [sum(CUR), sum(CAND, { cases: rates(1, 30) })]);
    check("hook: refusal exits non-zero and prints the gate's line", r.code !== 0 && /not shown to be as good on the open set/.test(r.out) && /refused/.test(r.out), `${r.code} ${r.out}`); }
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
