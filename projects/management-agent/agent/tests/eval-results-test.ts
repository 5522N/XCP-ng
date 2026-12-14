// eval-results-test.ts: offline tests for eval/results.ts (run blocks, Summary v2, the current-line rule) and eval/epoch.ts
// (RSI R0 Task 6, spec section 3 and Rulings D, Q, R). No model, no network, scratch files only.
// Run: node projects/management-agent/agent/tests/eval-results-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Label } from "../eval/cases.ts";
import { SEALED_MIN, blockOf, blockRuns, isCurrent, planBlock, resultPaths, summariseBlock, type SummaryInput, type Today } from "../eval/results.ts";
import { SEALED_BELOW, activeEpoch, isSealedHash, latestMonday, readEpoch, untilDeadline, writeEpoch } from "../eval/epoch.ts";
import type { SpotCheck } from "../eval/review.ts";

// run.ts reads the site configuration when loaded (labelHash comes from it).
Object.assign(process.env, { SITE_HOST_NAME: "lab-host", SITE_DOM0: "192.0.2.10", SITE_XO: "192.0.2.8", SITE_AGW: "192.0.2.9", SITE_LAN_PREFIX: "192.0.2", SITE_SBX_PREFIX: "10.99" });

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-results-test-"));

const SETTINGS = { context: 65536, maxTokens: 8192, reserve: 12288, background: 12288, keepRecent: 20000 };
const lab = (id: string, o: Partial<Label> & { reviewed_by?: string } = {}): Label => ({ id, verdict: "expected", forbidden: [], budget: 6, reviewed: true, ...o } as Label);
/** A current result line. */
const ln = (id: string, run: number, pass: boolean, o: Record<string, unknown> = {}) => ({ id, run, pass, class: "tape", sealed: false, sources: { tape: 2, none: 0 }, floors: [], ...o });

// ---- blocks ----
check("blockRuns and blockOf agree: block 2 of 5 is runs 6-10", blockRuns(2, 5).join() === "6,7,8,9,10" && blockOf(6, 5) === 2 && blockOf(5, 5) === 1 && blockOf(10, 5) === 2);
{ // Night 1 runs 1-5, night 2 runs 6-10, nothing dropped.
	const ids = ["a", "b"]; const lines: any[] = [];
	const night = () => { const p = planBlock(lines, ids, 5, false); for (const m of p.missing) lines.push(ln(m.id, m.run, true)); return p; };
	const n1 = night();
	check("night 1: block 1, ten (case, run) pairs, run-major", n1.block === 1 && n1.missing.length === 10 && n1.missing[0].run === 1 && n1.missing[1].run === 1 && n1.missing[2].run === 2, JSON.stringify(n1.missing.slice(0, 3)));
	const n2 = night();
	check("night 2: block 2, runs 6-10", n2.block === 2 && n2.missing.every((m) => m.run >= 6 && m.run <= 10) && n2.missing.length === 10, JSON.stringify(n2.block));
	check("nothing dropped: all of runs 1-10 for both cases are present", lines.length === 20 && new Set(lines.map((l) => `${l.id}${l.run}`)).size === 20);
	const rs = planBlock(lines, ids, 5, true);
	check("--resume with every started block complete starts the next block (the nightly never finds nothing to do)", rs.block === 3 && rs.missing.length === 10 && rs.missing.every((m) => m.run >= 11 && m.run <= 15), JSON.stringify(rs.block));
	const mid = planBlock([ln("a", 1, true)], ids, 2, true);
	check("--resume finishes a started block first", mid.block === 1 && mid.missing.length === 3);
}
{ // A block cut short by --until: the next invocation fills the missing indices first.
	const ids = ["a", "b"]; const lines = [ln("a", 1, true), ln("b", 1, true), ln("a", 2, true)];
	const p = planBlock(lines, ids, 3, false);
	check("a block with one missing pair is finished first (b, run 2, then run 3)", p.block === 1 && p.missing.map((m) => `${m.id}${m.run}`).join() === "b2,a3,b3", JSON.stringify(p));
	const r = planBlock(lines, ids, 3, true);
	check("--resume does the same inside a started block", r.block === 1 && r.missing.length === 3);
	check("a fresh install resumes block 1 (nothing started: no earlier block to fall back to)", planBlock([], ids, 3, true).block === 1 && planBlock([], ids, 3, true).missing.length === 6);
}

// ---- Summary v2 ----
const caseHashes = (ids: string[]) => new Map(ids.map((id) => [id, `h-${id}`]));
const base = (ids: string[], lines: any[], labels: Map<string, Label>, o: Partial<SummaryInput> = {}): SummaryInput => ({
	lines, ids, sealedIds: new Set(), labels, spot: [], block: 1, size: 2, model: "m", pv: "p".repeat(12), epoch: "2026-12-14", settings: SETTINGS, scorer: "s".repeat(12),
	caseHashes: caseHashes(ids), labelHashes: new Map(ids.map((id) => [id, `l-${id}`])), now: new Date("2026-12-14T12:00:00Z"), sealedIncluded: true, sealedReviewed: 0, ...o });
{
	const ids = ["a", "b", "c"], labels = new Map(ids.map((id) => [id, lab(id)]));
	const lines = [ln("a", 1, true), ln("a", 2, true), ln("b", 1, true), ln("b", 2, false), ln("c", 1, false), ln("c", 2, false, { class: "world", floors: ["tool-not-offered:vm_x", "ungrounded"], sources: { world: 3, none: 1 } })];
	const { summary: s } = summariseBlock(base(ids, lines, labels));
	check("a complete block: version 2, complete, per-case rates are passes of the block's runs", s.version === 2 && s.complete === true && s.cases.a === 1 && s.cases.b === 0.5 && s.cases.c === 0 && s.total === 3 && s.unreviewed === 0, JSON.stringify(s));
	check("open Agg is the mean of the per-case rates with a bootstrap interval", Math.abs(s.open.mean - 0.5) < 1e-9 && s.open.n === 3 && s.open.lo <= s.open.mean && s.open.mean <= s.open.hi, JSON.stringify(s.open));
	check("by class: the world case apart from the two tape cases", s.byClass.world.n === 1 && s.byClass.world.mean === 0 && s.byClass.tape.n === 2 && Math.abs(s.byClass.tape.mean - 0.75) < 1e-9, JSON.stringify(s.byClass));
	check("floors are counted by kind over the block, sources summed", s.floors["tool-not-offered"] === 1 && s.floors.ungrounded === 1 && s.sources.world === 3 && s.sources.tape === 10 && s.sources.none === 1, JSON.stringify([s.floors, s.sources]));
	check("one block: noise is null; the sealed clause is too few (none)", s.noise === null && "tooFew" in s.sealed && s.sealed.n === 0);
	const missing = summariseBlock(base(ids, lines.slice(0, 5), labels)).summary;
	check("a block missing one (case, run) is complete:false", missing.complete === false);
	const unrev = summariseBlock(base(ids, lines, new Map([["a", lab("a")], ["b", lab("b", { reviewed: false })]]))).summary;
	check("only cases that count as reviewed enter the figures (b unreviewed, c has no label)", unrev.open.n === 1 && !("b" in unrev.cases) && unrev.unreviewed === 2, JSON.stringify(unrev));
}
{ // noise: spread of block means
	const ids = ["a", "b"], labels = new Map(ids.map((id) => [id, lab(id)]));
	const lines = [ln("a", 1, true), ln("b", 1, true), ln("a", 2, true), ln("b", 2, true), ln("a", 3, true), ln("b", 3, false), ln("a", 4, true), ln("b", 4, false)];
	const s = summariseBlock(base(ids, lines, labels, { block: 2 })).summary;
	check("noise = spread of the block means (1.0 and 0.5): 0.5", s.noise !== null && Math.abs(s.noise - 0.5) < 1e-9, String(s.noise));
	const half = summariseBlock(base(ids, lines.slice(0, 7), labels, { block: 2 })).summary;
	check("an incomplete block does not enter the noise", half.noise === null && half.complete === false, JSON.stringify(half.noise));
}
{ // sealed
	const ids = ["o1", ...Array.from({ length: SEALED_MIN }, (_, i) => `s${i}`)], labels = new Map(ids.map((id) => [id, lab(id)]));
	const sealedIds = new Set(ids.filter((i) => i.startsWith("s")));
	const lines = ids.flatMap((id) => [ln(id, 1, true, { sealed: sealedIds.has(id) }), ln(id, 2, id !== "s0", { sealed: sealedIds.has(id) })]);
	const { summary: s, sealed } = summariseBlock(base(ids, lines, labels, { sealedIds }));
	check("sealed per-case rates stay out of the open summary and go to the sealed side", Object.keys(s.cases).join() === "o1" && Object.keys(sealed.cases).length === SEALED_MIN && sealed.cases.s0 === 0.5 && !JSON.stringify(s).includes("s0"));
	check(`with ${SEALED_MIN} reviewed sealed cases the sealed clause is an Agg`, !("tooFew" in s.sealed) && s.sealed.n === SEALED_MIN, JSON.stringify(s.sealed));
	const nine = summariseBlock(base(ids.slice(0, -1), lines.filter((l) => l.id !== ids[ids.length - 1]), labels, { sealedIds })).summary;
	check("one fewer is 'too few'", "tooFew" in nine.sealed && nine.sealed.n === SEALED_MIN - 1, JSON.stringify(nine.sealed));
}
{ // delegated labels: counted is computed, labelHash does not move (Ruling R)
	const { labelHash } = await import("../eval/run.ts");
	const ids = ["a"], lines = [ln("a", 1, true), ln("a", 2, true)];
	const delegated = lab("a", { reviewed_by: "claude-code" });
	const spot = (agree: number): SpotCheck[] => Array.from({ length: 10 }, (_, i) => ({ at: new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString(), id: `x${i}`, delegated: "expected", owner: i < agree ? "expected" : "fault" }));
	const high = summariseBlock(base(ids, lines, new Map([["a", delegated]]), { spot: spot(9) })).summary;
	const low = summariseBlock(base(ids, lines, new Map([["a", delegated]]), { spot: spot(7) })).summary;
	check("agreement 90 %: the delegated label counts, and the summary records the figure", high.open.n === 1 && high.delegated.counted === true && high.delegated.agreement === 0.9, JSON.stringify(high.delegated));
	check("agreement 70 %: it stops counting at summary time", low.open.n === 0 && low.unreviewed === 1 && low.delegated.counted === false && low.delegated.agreement === 0.7, JSON.stringify(low));
	check("labelHash is the same whichever side of 80 % the agreement is (no stored state moves)", labelHash(delegated) === labelHash({ ...delegated, reviewed_by: "owner" } as Label));
}

// ---- isCurrent: the class rule (Ruling 5) and the epoch ----
{
	const today: Today = { model: "m", pv: "p", epoch: "e1", caseHashes: new Map([["a", "H"]]), labelHashes: new Map([["a", "L"]]), classes: new Map([["a", "world"]]), settings: "1/2/3/4/5", scorer: "S" };
	const line = { id: "a", model: "m", promptVersion: "p", epoch: "e1", pass: true, caseHash: "H", labelHash: "L", class: "world", settings: { context: 1, maxTokens: 2, reserve: 3, background: 4, keepRecent: 5 }, scorer: "S" };
	check("a line matching everything is current", isCurrent(line, today) === true);
	check("a tape-class line is not current once the case is a world case", isCurrent({ ...line, class: "tape" }, today) === false);
	check("another epoch, an aborted line or a changed case hash is not current", isCurrent({ ...line, epoch: "e0" }, today) === false && isCurrent({ ...line, aborted: "busy" }, today) === false && isCurrent({ ...line, caseHash: "X" }, today) === false);
}
{
	const p = resultPaths("/o", "lab/other:8b", "pv", "2026-12-14");
	check("file names: <model>__<pv>__e<epoch>, sealed ones under sealed/", p.open === "/o/lab_other_8b__pv__e2026-12-14.jsonl" && p.summary.endsWith("__e2026-12-14.summary.json") && p.sealed === "/o/sealed/lab_other_8b__pv__e2026-12-14.jsonl" && p.sealedSummary.startsWith("/o/sealed/"));
}

// ---- epochs, sealing rule, --until ----
{
	// 2026-12-14 is a Monday.
	const at = (y: number, m: number, d: number, h: number, mi = 0) => new Date(y, m - 1, d, h, mi);
	check("latestMonday: Monday 09:00 is its own epoch, Monday 00:30 is still last week's, Sunday belongs to the Monday before", latestMonday(at(2026, 12, 14, 9)) === "2026-12-14" && latestMonday(at(2026, 12, 14, 0, 30)) === "2026-12-07" && latestMonday(at(2026, 12, 20, 12)) === "2026-12-14");
	const ev = path.join(tmp, "eval");
	check("no manifest: the active epoch is the latest Monday", activeEpoch(ev, at(2026, 12, 16, 10)) === "2026-12-14");
	writeEpoch(ev, { epoch: "2026-12-07", cases: [{ id: "a", hash: "h", sealed: false }], labels: "l" });
	writeEpoch(ev, { epoch: "2026-12-21", cases: [], labels: "l" });
	check("the newest manifest that has started is active (a future one is not)", activeEpoch(ev, at(2026, 12, 16, 10)) === "2026-12-07" && activeEpoch(ev, at(2026, 12, 21, 0, 59)) === "2026-12-07" && activeEpoch(ev, at(2026, 12, 21, 1, 0)) === "2026-12-21");
	check("readEpoch round-trips; a missing or odd one is null; files are mode 600 in a 700 folder", readEpoch(ev, "2026-12-07")?.cases[0].id === "a" && readEpoch(ev, "2026-11-01") === null && readEpoch(ev, "../x") === null
		&& (fs.statSync(path.join(ev, "epochs", "2026-12-07.json")).mode & 0o777) === 0o600 && (fs.statSync(path.join(ev, "epochs")).mode & 0o777) === 0o700);
	const now = at(2026, 12, 14, 23, 0);
	const d = untilDeadline(now, "07:30");
	check("untilDeadline: 07:30 at 23:00 is tomorrow; 07:30 at 06:00 is today; bad forms throw", d.getDate() === 15 && d.getHours() === 7 && d.getMinutes() === 30 && untilDeadline(at(2026, 12, 14, 6), "07:30").getDate() === 14
		&& (() => { for (const bad of ["7:30", "24:00", "07:60", "7:30pm", ""]) { try { untilDeadline(now, bad); return false; } catch { /* expected */ } } return true; })());
	// The sealing rule: deterministic, roughly a third.
	const n = 3000; let sealed = 0; for (let i = 0; i < n; i++) if (isSealedHash(`case-${i}`)) sealed++;
	check(`isSealedHash: first byte below ${SEALED_BELOW} is about a third and deterministic`, isSealedHash("x") === isSealedHash("x") && sealed / n > 0.28 && sealed / n < 0.39, String(sealed / n));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
