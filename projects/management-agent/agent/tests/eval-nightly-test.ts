// eval-nightly-test.ts: offline tests for eval/nightly.ts (RSI R0 Task 9): the morning LOG line's wording, the unanswered share
// per class, the newest-summary pick, the agent busy read, and the lazy clef warm-up (Ruling 11) with a FAKE fetch only (never the
// live agent, Ollama or the LLM proxy). The driver (nightly.zsh) has its own dry-run test: tests/eval-nightly-test.zsh.
// Run: node projects/management-agent/agent/tests/eval-nightly-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentBusy, bootstrap, formatLine, gatherLine, lazyClef, looClause, newestSummary, runNote, speedOf, trialsFromFile, unansweredByClass, type LineInput,
	labLaneCheck, labStart, labEnd, p90Baseline, memPctFromPressure, memArg, LAB_P90_RISE, LAB_MEM_LIMIT,
	labNightClause, labWeekClause, labCountsFromFile, baselineRunsBetween } from "../eval/nightly.ts";
import { createMemory } from "../../broker/memory.ts";
import { readE3, nightsBetween, stepBackE3, markE3DecisionDue, readExperiments, switchOffE2, E3_WEEK_NIGHTS } from "../eval/experiments.ts";
import type { ClefClient } from "../eval/clef-types.ts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };
const scratch = fs.mkdtempSync(path.join(process.env.EVAL_NIGHTLY_TMP ?? os.tmpdir(), "eval-nightly-test-"));

// ---- formatLine --------------------------------------------------------------------------------------------------------
const summary: any = { version: 2, block: 2, runs: 5, complete: true, at: "2026-12-21T05:10:00.000Z",
	open: { n: 24, mean: 0.7234, lo: 0.6111, hi: 0.8, }, sealed: { tooFew: true, n: 4 }, delegated: { agreement: null, counted: true } };
const base: LineInput = { epoch: "2026-12-21", summary, fresh: true, maxRun: 10, run: 0, unanswered: { world: 0.034, tape: 0.25 }, intake: { added: 3 },
	queue: 7, spotDue: 2, delegated: { agreement: null, counted: true }, speed: { owner: 12.5, triage: 40 } };
const l1 = formatLine(base);
check("the brief's format, complete block", l1 === "epoch 2026-12-21, block 2 complete; open 0.72 [0.61–0.80] n=24; sealed too few (n=4); unanswered world 3.4 %, tape 25.0 %; new cases 3, queue 7, spot-checks due 2; delegated labels counted; live p90 owner 12.5 s, triage 40 s.", l1);
const l2 = formatLine({ ...base, summary: { ...summary, sealed: { n: 12, mean: 0.5, lo: 0.25, hi: 0.75 } }, delegated: { agreement: 0.75, counted: false } });
check("sealed figures and delegated labels not counted", /; sealed 0\.50 \[0\.25–0\.75\] n=12;/.test(l2) && /delegated labels not counted \(agreement 75 %\)/.test(l2), l2);
const l3 = formatLine({ ...base, run: 6, maxRun: 13, fresh: false });
check("a night cut at 07:30: the block on disk is in progress, the figures are named as the summary's block and its time",
	l3.startsWith("epoch 2026-12-21, block 3 in progress (run cut at 07:30; figures of block 2; figures from 2026-12-21 05:10Z); open 0.72"), l3);
const l4 = formatLine({ ...base, run: "skipped-late", intake: { failed: "exit 3" }, speed: null });
check("late start and failed intake are named", /\(run skipped: started after 07:30\)/.test(l4) && /new cases: intake failed \(exit 3\), queue 7/.test(l4) && /live p90 unavailable\.$/.test(l4), l4);
const l5 = formatLine({ ...base, summary: null, maxRun: 0, unanswered: { world: null, tape: null }, speed: { owner: null, triage: 3 } });
check("no results yet", l5.startsWith("epoch 2026-12-21, block none yet; open no figures yet; sealed no figures yet; unanswered world n/a, tape n/a;") && /owner no calls, triage 3 s\.$/.test(l5), l5);
check("one line, no control characters", [l1, l2, l3, l4, l5].every((l) => !/[\u0000-\u001f]/.test(l)));
// RSI R1 Task 4: the trials clause (spec section 9), before the live speed figures; none when the step did not run.
{
	const t1 = formatLine({ ...base, trials: { lessons: 6, helps: 2, hurts: 1, untested: 3, suspended: 1 } });
	check("trials clause: 'trials: N lessons (H helps, X hurts, U untested), S suspended' before the speed figures",
		t1 === l1.replace("; live p90", "; trials: 6 lessons (2 helps, 1 hurts, 3 untested), 1 suspended; live p90"), t1);
	const t2 = formatLine({ ...base, trials: { failed: "queue exit 1\nsecond line" } });
	check("trials clause: a failed step is named, on one line", t2 === l1.replace("; live p90", "; trials failed (queue exit 1 second line); live p90"), t2);
	check("trials clause: none when the step did not run (null or absent): the R0 line is unchanged", formatLine({ ...base, trials: null }) === l1 && formatLine(base) === l1);
	// RSI R1 Task 8 (E4): the Monday clause sits after the trials clause and before the speed figures; absent or empty adds nothing.
	const cl = "Clef verdict prediction: Brier 0.17 over 3 trials; ";
	check("E4 clause: 'Clef verdict prediction: Brier B over N trials' after the trials clause, before the speed figures; empty or absent changes nothing",
		formatLine({ ...base, trials: { lessons: 1, helps: 1, hurts: 0, untested: 0, suspended: 0 }, clefClause: cl }).includes(`0 suspended; ${cl}live p90`)
		&& formatLine({ ...base, clefClause: "" }) === l1 && formatLine({ ...base, clefClause: cl }) === l1.replace("; live p90", `; ${cl}live p90`));
	const f = path.join(scratch, "trials-counts.json");
	fs.writeFileSync(f, 'a note\n{"lessons":4,"helps":1,"hurts":0,"untested":2,"suspended":0,"pending":1}\n');
	check("trialsFromFile: the counts from the record step's last line", JSON.stringify(trialsFromFile(f)) === JSON.stringify({ lessons: 4, helps: 1, hurts: 0, untested: 2, suspended: 0 }));
	fs.writeFileSync(f, '{"lessons":"four"}\n');
	check("trialsFromFile: an unreadable result is a failure, never made-up counts", JSON.stringify(trialsFromFile(f)) === JSON.stringify({ failed: "unreadable result" })
		&& JSON.stringify(trialsFromFile(path.join(scratch, "none.json"))) === JSON.stringify({ failed: "unreadable result" }));
}
check("run notes", runNote(0) === "" && runNote(2) === "run ended with cases unscored" && runNote(3).includes("unreadable") && runNote(5).includes("busy") && runNote(9) === "run failed (exit 9)");
check("speed from the status body", JSON.stringify(speedOf({ speed: { owner: { p90_s: 1.5 }, triage: { p90_s: null } } })) === '{"owner":1.5,"triage":null}' && speedOf({ busy: false }) === null);

// ---- unansweredByClass ---------------------------------------------------------------------------------------------------
{
	const lines = [
		{ id: "a", run: 6, class: "world", sources: { tape: 3, world: 5, none: 2 } },
		{ id: "a", run: 6, class: "world", sources: { tape: 3, world: 6, none: 1 } }, // the later line for (a, 6) wins
		{ id: "b", run: 7, class: "tape", sources: { tape: 2, none: 2 } },
		{ id: "b", run: 1, class: "tape", sources: { none: 50 } }, // another block: left out
		{ id: "c", run: 8, class: "tape", sources: { tape: 1 }, aborted: "busy" }, // aborted: left out
	];
	const u = unansweredByClass(lines, [6, 7, 8, 9, 10]);
	check("unanswered share per class over the block (last line per case and run)", u.world === 0.1 && u.tape === 0.5, JSON.stringify(u));
	check("no calls gives null", unansweredByClass([], [1]).world === null);
}

// ---- gatherLine: lines on disk without any summary file (a first block that spans nights, a cut night) ----
{
	const evalDir = path.join(scratch, "eval-gather"), res = path.join(evalDir, "results");
	fs.mkdirSync(res, { recursive: true });
	const now = new Date(2026, 11, 22, 7, 31);
	const ep = "2026-12-21";
	fs.writeFileSync(path.join(res, `m__abcdefabcdef__e${ep}.jsonl`), [
		{ id: "a", run: 6, class: "world", sources: { world: 3, none: 1 } },
		{ id: "a", run: 2, class: "world", sources: { none: 9 } }, // block 1: not tonight's
	].map((l) => JSON.stringify(l)).join("\n") + "\n");
	const g = gatherLine({ evalDir, resultsDir: res, model: "m", pv: "abcdefabcdef", startedMs: now.getTime() - 3600_000, now, run: 6, intake: { added: 0 }, status: null });
	const line = formatLine(g);
	check("no summary file: the block on disk is in progress and the unanswered share is that block's", g.summary === null && g.maxRun === 6 && g.unanswered.world === 0.25
		&& line.startsWith("epoch 2026-12-21, block 2 in progress (run cut at 07:30); open no figures yet") && /unanswered world 25\.0 %, tape n\/a/.test(line), line);
	const g2 = gatherLine({ evalDir, resultsDir: res, model: "m", startedMs: 0, now, run: 0, intake: { added: 0 }, status: null });
	check("without a prompt version the newest results file of the model and epoch is read", g2.maxRun === 6, JSON.stringify(g2));
	check("run note for under 10 minutes", runNote("skipped-short") === "run skipped: under 10 minutes before 07:30");
}

// ---- newestSummary ----------------------------------------------------------------------------------------------------
{
	const dir = path.join(scratch, "results");
	fs.mkdirSync(dir, { recursive: true });
	const w = (n: string, v: unknown) => fs.writeFileSync(path.join(dir, n), JSON.stringify(v));
	w("m_1__abcdefabcdef__e2026-12-21.summary.json", { version: 2, block: 1, at: "2026-12-21T05:00:00Z" });
	w("m_1__abcdefabcdef__e2026-12-21.progress.json", { version: 2, block: 2, at: "2026-12-22T05:00:00Z" });
	w("m_1__abcdefabcdef__e2026-12-14.summary.json", { version: 2, block: 9, at: "2026-12-23T05:00:00Z" }); // another epoch
	w("other__abcdefabcdef__e2026-12-21.summary.json", { version: 2, block: 9, at: "2026-12-23T05:00:00Z" }); // another model
	const n = newestSummary(dir, "m:1", "2026-12-21");
	check("newest summary of the model and epoch, by time", n?.s.block === 2 && n.base === "m_1__abcdefabcdef__e2026-12-21", JSON.stringify(n));
	check("a prompt version filters", newestSummary(dir, "m:1", "2026-12-21", "000000000000") === null);
}

// ---- agentBusy -----------------------------------------------------------------------------------------------------------
{
	const ans = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
	check("busy false only on HTTP 200 with busy false", (await agentBusy("http://agent.invalid", "t", ans(200, { busy: false }))) === false);
	check("busy true is busy", (await agentBusy("http://agent.invalid", "t", ans(200, { busy: true }))) === true);
	check("no busy flag counts as busy", (await agentBusy("http://agent.invalid", "t", ans(200, {}))) === true);
	check("HTTP 500 counts as busy", (await agentBusy("http://agent.invalid", "t", ans(500, { busy: false }))) === true);
	check("a transport failure counts as busy", (await agentBusy("http://agent.invalid", "t", (async () => { throw new Error("down"); }) as any)) === true);
}

// ---- lazyClef (Ruling 11) -------------------------------------------------------------------------------------------------
{
	type Call = { url: string; body: any };
	const mk = (opts: { busy?: boolean; warmStatus?: number; warmThrows?: boolean }) => {
		const calls: Call[] = [];
		const asked: string[] = [];
		const fetchFn = (async (url: string, init: any) => {
			const body = JSON.parse(init.body);
			calls.push({ url, body });
			if (opts.warmThrows && body.messages) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
			return new Response(JSON.stringify({ done_reason: "load" }), { status: body.messages ? (opts.warmStatus ?? 200) : 200 });
		}) as unknown as typeof fetch;
		const inner: ClefClient = {
			async verdict(items) { asked.push("verdict"); return new Map(items.map((i) => [i.id, { choice: "expected" as const, p: 0.9, probs: { expected: 0.9, fault: 0.05, unclear: 0.05 } }])); },
			async injection(items) { asked.push("injection"); return new Map(items.map((i) => [i.id, 0.1])); },
			async unload() { asked.push("inner-unload"); },
			async probe() { return { maxQuestions: 12, inputTokens: 14000 }; },
		};
		const logs: string[] = [];
		const c = lazyClef({ ollamaUrl: "http://llm.invalid/v1", model: "clef-test", token: "tok", isBusy: async () => opts.busy === true, fetchFn, inner, log: (m) => logs.push(m) });
		return { c, calls, asked, logs };
	};
	{
		const t = mk({});
		check("no question: nothing is loaded and nothing is unloaded", (await t.c.unload(), t.calls.length === 0), JSON.stringify(t.calls));
		const v = await t.c.verdict([{ id: "x", state: "s" }]);
		await t.c.injection([{ id: "x#0", text: "t" }]);
		check("the first question is preceded by ONE load-only call to /api/chat (no messages, own limit) and its time is logged",
			t.calls.length === 1 && t.calls[0].url === "http://llm.invalid/api/chat" && Array.isArray(t.calls[0].body.messages) && t.calls[0].body.messages.length === 0 && t.calls[0].body.model === "clef-test"
			&& t.logs.some((l) => /^clef: loaded in \d+\.\d s$/.test(l)), JSON.stringify({ calls: t.calls, logs: t.logs }));
		check("questions then go to the inner client", v.get("x")?.choice === "expected" && t.asked.filter((a) => a !== "inner-unload").join(",") === "verdict,injection");
		await t.c.unload();
		check("unload: the inner unload and a keep_alive 0 after a warm-up", t.asked.includes("inner-unload") && t.calls.length === 2 && t.calls[1].body.keep_alive === 0, JSON.stringify(t.calls));
	}
	{
		const t = mk({ busy: true });
		const v = await t.c.verdict([{ id: "x", state: "s" }]);
		check("busy at the warm-up: nothing loaded, null answers, the inner client never asked", t.calls.length === 0 && v.get("x") === null && !t.asked.includes("verdict") && t.logs.some((l) => /busy/.test(l)));
	}
	{
		const t = mk({ warmThrows: true });
		const v = await t.c.verdict([{ id: "x", state: "s" }]);
		const v2 = await t.c.injection([{ id: "x#0", text: "t" }]);
		await t.c.unload();
		check("a warm-up timeout switches clef off for the burst and the unload still goes out", v.get("x") === null && v2.get("x#0") === null && !t.asked.includes("verdict")
			&& t.calls.length === 2 && t.calls[1].body.keep_alive === 0 && t.logs.some((l) => /warm-up failed .*timeout/.test(l)), JSON.stringify({ calls: t.calls, logs: t.logs }));
	}
	{
		const t = mk({ warmStatus: 403 });
		const v = await t.c.verdict([{ id: "x", state: "s" }]);
		await t.c.unload();
		check("a refused warm-up: no questions, unload still sent", v.get("x") === null && t.calls.length === 2 && t.calls[1].body.keep_alive === 0 && t.logs.some((l) => /HTTP 403/.test(l)));
	}
}


// ---- RSI R1 Task 10 (E3): the lab lane, measured -------------------------------------------------------------------------
{
	check("E3 constants: 25 % p90 rise, 75 % memory, 7 nights", LAB_P90_RISE === 0.25 && LAB_MEM_LIMIT === 75 && E3_WEEK_NIGHTS === 7);
	// labLaneCheck: the pure rule.
	const bl = { owner: 10, triage: 40 };
	const a = labLaneCheck({ owner: 12.6, triage: 40 }, bl, 60);
	check("labLaneCheck: p90 +26 % -> serial, tripped by p90, the owner class named", a.mode === "serial" && a.trip === "p90" && a.p90?.cls === "owner" && a.reason === "p90 +26 % over the pre-deploy median", JSON.stringify(a));
	const b = labLaneCheck({ owner: 12.5, triage: 40 }, bl, 60);
	check("labLaneCheck: exactly +25 % is not 'more than 25 %' -> concurrent", b.mode === "concurrent" && b.trip === null, JSON.stringify(b));
	const c = labLaneCheck({ owner: 10, triage: 40 }, bl, 76);
	check("labLaneCheck: memory 76 % -> serial, tripped by memory", c.mode === "serial" && c.trip === "memory" && /memory 76 % of RAM, over 75 %/.test(c.reason), JSON.stringify(c));
	check("labLaneCheck: memory exactly 75 % does not pass 75 %", labLaneCheck({ owner: 10, triage: 40 }, bl, 75).mode === "concurrent");
	const d = labLaneCheck(null, bl, 60);
	check("labLaneCheck: p90 unavailable (agent down) -> serial, nothing tripped, 'unknown' named (Review Focus 5)", d.mode === "serial" && d.trip === null && /^p90 unknown \(agent status unreadable\)$/.test(d.reason), JSON.stringify(d));
	const e = labLaneCheck({ owner: null, triage: 52 }, bl, 60);
	check("labLaneCheck: owner 'no calls' tonight: the triage class alone is compared (+30 % trips)", e.trip === "p90" && e.p90?.cls === "triage", JSON.stringify(e));
	const f = labLaneCheck({ owner: null, triage: null }, bl, 60);
	check("labLaneCheck: no class with figures -> unknown, serial", f.mode === "serial" && f.trip === null && /p90 unknown/.test(f.reason));
	const g = labLaneCheck({ owner: 10, triage: 40 }, bl, null);
	check("labLaneCheck: memory unknown -> serial, nothing tripped", g.mode === "serial" && g.trip === null && g.reason === "memory unknown");
	check("labLaneCheck: no baseline -> unknown", /no pre-deploy baseline/.test(labLaneCheck({ owner: 10, triage: 40 }, null, 60).reason));

	// p90Baseline: the median of the last 7 nightly lines before the start night, anchored on "live p90 owner".
	const nl = (day: string, o: string, t: string, extra = "") => `## ${day}\n\n**07:30 Eval nightly** (eval job): epoch x, block 1 complete; ${extra}live p90 owner ${o}, triage ${t}.\n`;
	const log = [
		nl("2026-12-10", "100 s", "100 s"), // older than the last 7: ignored
		nl("2026-12-12", "8 s", "30 s"), nl("2026-12-13", "9 s", "no calls"), nl("2026-12-14", "10 s", "40 s"),
		"## 2026-12-15\n\n**07:31 Eval nightly** (eval job): epoch x; live p90 unavailable.\n**09:00 Other** (x): live p90 owner 500 s, triage 500 s.\n",
		nl("2026-12-16", "11 s", "50 s"), nl("2026-12-17", "12 s", "no calls"), nl("2026-12-18", "no calls", "no calls"), nl("2026-12-19", "13 s", "60 s"), nl("2026-12-20", "14 s", "70 s"),
		// on or after the start night: never part of the baseline, even with the lab clause's own "p90 owner X s vs Y s"
		nl("2026-12-21", "99 s", "99 s", "lab lane: concurrent (E3 night 1 of 7), p90 owner 99 s vs 10 s, memory 50 %; "),
	].join("\n");
	const pb = p90Baseline(log, "2026-12-21");
	// last 7 nights with a figure: 12-13 .. 12-20 minus the unavailable one and the all-"no calls" one = 13,14,16,17,19,20 (+12-12 makes 7)
	check("p90Baseline: owner median of the last 7 nights before the start (no-calls, unavailable and other entries skipped)", pb?.owner === 11 && pb?.nights === 7, JSON.stringify(pb));
	check("p90Baseline: triage median over its own figures (30, 40, 50, 60, 70)", pb?.triage === 50, JSON.stringify(pb));
	check("p90Baseline: lines on or after the start night are never read", p90Baseline(log, "2026-12-13")?.owner === null || p90Baseline(log, "2026-12-13") === null);
	check("p90Baseline: fewer than 3 nights -> no baseline", p90Baseline(nl("2026-12-12", "8 s", "30 s") + nl("2026-12-13", "9 s", "31 s"), "2026-12-21") === null);
	check("p90Baseline: a day heading with text after the date counts; another '## ' heading ends the day",
		p90Baseline(["## 2026-12-12 (Saturday)", nl("x", "1", "1"), "## 2026-12-13 notes", "**07:30 Eval nightly** (eval job): live p90 owner 9 s, triage 9 s.", "## 2026-12-14", "**07:30 Eval nightly** (eval job): live p90 owner 9 s, triage 9 s.",
			"## Appendix", "**07:30 Eval nightly** (eval job): live p90 owner 500 s, triage 500 s.", "## 2026-12-15", "**07:30 Eval nightly** (eval job): live p90 owner 9 s, triage 9 s."].join("\n"), "2026-12-21")?.owner === 9);
	check("p90Baseline: the lab clause's 'p90 owner X s vs Y s' alone is never parsed", p90Baseline("## 2026-12-12\n**07:30 Eval nightly** (eval job): lab lane: concurrent, p90 owner 9 s vs 9 s, memory 1 %; live p90 unavailable.\n".repeat(3), "2026-12-21") === null);

	// memory reader and argument
	check("memPctFromPressure: 100 - the free percentage", memPctFromPressure("The system has 1 (1 pages).\nSystem-wide memory free percentage: 87%\n") === 13 && memPctFromPressure("garbage") === null);
	check("memArg: a percentage or unknown", memArg("76") === 76 && memArg("75.5") === 75.5 && memArg("unknown") === null && memArg("101") === null && memArg(undefined) === null && memArg("1e3") === null);

	// experiments.ts: the week, the step back, the decision mark.
	const ed = path.join(scratch, "e3");
	fs.mkdirSync(ed, { mode: 0o700 });
	const exf = path.join(ed, "experiments.json");
	const write = (v: any) => fs.writeFileSync(exf, JSON.stringify(v));
	check("nightsBetween counts calendar dates (across the clock change and month end)", nightsBetween("2026-12-21", "2026-12-27") === 6 && nightsBetween("2026-03-28", "2026-03-30") === 2 && nightsBetween("2026-12-21", "2026-12-20") === -1 && nightsBetween("2026-02-30", "2026-03-01") === null);
	write({ e3_start: "2026-12-21", e2: false, note: "keep me" });
	check("readE3: nights 1 and 7 are in the week, night 8 after it, the night before 'before'", readE3(ed, "2026-12-21").phase === "week" && readE3(ed, "2026-12-21").index === 0
		&& readE3(ed, "2026-12-27").index === 6 && readE3(ed, "2026-12-28").phase === "after" && readE3(ed, "2026-12-20").phase === "before");
	write({ e3_start: "21 Dec" });
	let noted = 0;
	check("readE3: a malformed start night is no E3 week (said)", readE3(ed, "2026-12-21", () => noted++).phase === "none" && noted === 1);
	fs.rmSync(exf);
	check("readE3: no file -> no E3 week, e3 concurrent by default", readE3(ed, "2026-12-21").phase === "none" && readE3(ed, "2026-12-21").setting === "concurrent");

	// labStart: tonight's mode.
	const status = (o: number | null, t: number | null) => ({ busy: false, speed: { owner: { p90_s: o }, triage: { p90_s: t } } });
	const logBase = [nl("2026-12-16", "10 s", "40 s"), nl("2026-12-17", "10 s", "40 s"), nl("2026-12-18", "10 s", "40 s")].join("\n");
	write({ e3_start: "2026-12-21", e2: false, note: "keep me" });
	const s1 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 50 });
	check("labStart: inside the week with everything known -> concurrent, night 2 of 7, baseline from LOG.md", s1.mode === "concurrent" && s1.why === "E3 night 2 of 7" && s1.baseline?.owner === 10, JSON.stringify(s1));
	const s2 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: null, mem: 50 });
	check("labStart: p90 unavailable (agent down) -> serial tonight only, says unknown, writes nothing (Review Focus 5)",
		s2.mode === "serial" && /p90 unknown \(agent status unreadable\); serial tonight only/.test(s2.why) && JSON.parse(fs.readFileSync(exf, "utf8")).e3 === undefined, JSON.stringify(s2));
	const s3 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: null });
	check("labStart: memory unreadable -> serial tonight only", s3.mode === "serial" && /memory unknown; serial tonight only/.test(s3.why), JSON.stringify(s3));
	const s4 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 76 });
	check("labStart: memory 76 % at the start -> serial tonight, no write", s4.mode === "serial" && /memory 76 % of RAM, over 75 % at the start/.test(s4.why) && JSON.parse(fs.readFileSync(exf, "utf8")).e3 === undefined, JSON.stringify(s4));
	const s5 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(13, 40), mem: 50 });
	check("labStart: a p90 rise before tonight's lab work is not judged at the start -> concurrent", s5.mode === "concurrent", JSON.stringify(s5));
	const s6 = labStart({ evalDir: ed, night: "2026-12-22", logText: "", status: status(10, 40), mem: 50 });
	check("labStart: no pre-deploy baseline in LOG.md -> serial tonight", s6.mode === "serial" && /no pre-deploy baseline/.test(s6.why), JSON.stringify(s6));
	check("labStart: outside the week -> serial, no clause later", labStart({ evalDir: ed, night: "2026-12-20", logText: logBase, status: status(10, 40), mem: 50 }).mode === "serial");
	write({ e3_start: "2026-12-21", e1: false });
	check("labStart: E1 off -> off (no lab work)", labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 50 }).mode === "off");
	write({ e3_start: "2026-12-21", e3: "serial" });
	const s7 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 50 });
	check("labStart: the owner's own e3 serial is named as such", s7.mode === "serial" && s7.why === "e3 is serial in experiments.json", JSON.stringify(s7));

	// labEnd: the step back on a concurrent night that tripped, written to experiments.json, said once.
	write({ e3_start: "2026-12-21", e2: false, note: "keep me" });
	const st = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 50 });
	const clause = labEnd({ evalDir: ed, state: st, status: status(12.6, 40), mem: 60, now: new Date("2026-12-22T06:30:00Z") });
	const after = JSON.parse(fs.readFileSync(exf, "utf8"));
	check("labEnd: p90 +26 % on a concurrent night -> the clause says stepped back, with the figures",
		clause === "lab lane: concurrent, stepped back to serial for the rest of the week (p90 +26 % over the pre-deploy median), p90 owner 12.6 s vs 10 s, memory 60 %; ", clause);
	check("labEnd: the step back is written into experiments.json (e3 serial, reason, night), every other key kept",
		after.e3 === "serial" && after.e3_off?.night === "2026-12-22" && /p90 \+26 %/.test(after.e3_off?.reason) && after.e2 === false && after.note === "keep me" && after.e3_start === "2026-12-21"
		&& (fs.statSync(exf).mode & 0o777) === 0o600 && readExperiments(ed).e3 === "serial", JSON.stringify(after));
	const st2 = labStart({ evalDir: ed, night: "2026-12-23", logText: logBase, status: status(10, 40), mem: 50 });
	const c2 = labEnd({ evalDir: ed, state: st2, status: status(10, 40), mem: 50, now: new Date() });
	check("the rest of the week is serial, the step back named but not said again", st2.mode === "serial" && c2 === "lab lane: serial (stepped back on 2026-12-22: p90 +26 % over the pre-deploy median), p90 owner 10 s vs 10 s, memory 50 %; ", c2);
	write({ e3_start: "2026-12-21" });
	const st3 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 50 });
	const c3 = labEnd({ evalDir: ed, state: st3, status: status(10, 40), mem: 76, now: new Date() });
	check("labEnd: peak memory 76 % on a concurrent night -> serial for the rest of the week, written", /stepped back to serial for the rest of the week \(memory 76 % of RAM, over 75 %\)/.test(c3) && readExperiments(ed).e3 === "serial", c3);
	write({ e3_start: "2026-12-21" });
	const c4 = labEnd({ evalDir: ed, state: st3, status: null, mem: 50, now: new Date() });
	check("labEnd: p90 unavailable at the end judges nothing (no write), says unknown", c4 === "lab lane: concurrent (E3 night 2 of 7; p90 unknown (agent status unreadable) at the end, not judged), p90 unknown, memory 50 %; " && readExperiments(ed).e3 === "concurrent", c4);
	const c5 = labEnd({ evalDir: ed, state: s2, status: null, mem: 50, now: new Date() });
	check("labEnd: a night serial because p90 was unknown says why, no write", /^lab lane: serial \(p90 unknown \(agent status unreadable\); serial tonight only\), p90 unknown, memory 50 %; $/.test(c5) && readExperiments(ed).e3 === "concurrent", c5);
	const c6 = labEnd({ evalDir: ed, state: { ...st3, mode: "concurrent" }, status: status(10, 40), mem: 50, now: new Date() });
	check("labEnd: a concurrent night within the limits", c6 === "lab lane: concurrent (E3 night 2 of 7), p90 owner 10 s vs 10 s, memory 50 %; ", c6);
	write({ e3_start: "2026-12-21" });
	const c7 = labEnd({ evalDir: ed, state: { ...st3, mode: "concurrent" }, status: status(20, 40), mem: 90, now: new Date(), started: false });
	check("labEnd: a concurrent night whose lab child never started is not judged (no write)", c7 === "lab lane: concurrent (E3 night 2 of 7; not started tonight, not judged), p90 owner 20 s vs 10 s, memory 90 %; " && readExperiments(ed).e3 === "concurrent", c7);

	// After 7 nights: "decision due" once, with a cli.ts decision add suggestion; never a decision.
	write({ e3_start: "2026-12-21", keep: 1 });
	const s8 = labStart({ evalDir: ed, night: "2026-12-28", logText: logBase, status: status(10, 40), mem: 50 });
	const c8 = labEnd({ evalDir: ed, state: s8, status: status(10, 40), mem: 50, now: new Date() });
	check("after 7 nights: the clause says decision due and suggests cli.ts decision add (text only)",
		s8.mode === "serial" && c8 === 'lab lane: decision due (the E3 week from 2026-12-21 has ended: keep concurrent or serial? Suggested: cli.ts decision add 2026-12-28 "E3 lab lane: keep concurrent or serial"); ', c8);
	const ex8 = JSON.parse(fs.readFileSync(exf, "utf8"));
	check("after 7 nights: said once (e3_due_said), no decision made (e3 unchanged)", ex8.e3_due_said === "2026-12-28" && ex8.e3 === undefined && ex8.keep === 1);
	const s9 = labStart({ evalDir: ed, night: "2026-12-30", logText: logBase, status: status(10, 40), mem: 50 });
	check("after 7 nights: the next night says nothing", labEnd({ evalDir: ed, state: s9, status: status(10, 40), mem: 50, now: new Date() }) === "");
	check("no E3 week: no clause", labEnd({ evalDir: ed, state: { ...s9, phase: "none" }, status: null, mem: null, now: new Date() }) === "");

	// RSI R1 Task 12 (carried from the Task 10 review): the clause says what stepBackE3 WROTE. A concurrent night that trips while
	// experiments.json can no longer be written (here: turned into a bad file during the night) says the step back was not written.
	write({ e3_start: "2026-12-21" });
	const st10 = labStart({ evalDir: ed, night: "2026-12-22", logText: logBase, status: status(10, 40), mem: 50 });
	fs.writeFileSync(exf, "not json any more");
	const c10 = labEnd({ evalDir: ed, state: st10, status: status(10, 40), mem: 80, now: new Date() });
	check("labEnd (T12): a trip whose step back was NOT written says so (stepBackE3's own answer), never 'stepped back'",
		/^lab lane: concurrent, a step back was due \(memory 80 % of RAM, over 75 %\) but experiments\.json was not changed/.test(c10) && !/stepped back to serial/.test(c10) && fs.readFileSync(exf, "utf8") === "not json any more", c10);
	// The throughput clause (cases per hour per lane).
	write({ e3_start: "2026-12-21" });
	const c11 = labEnd({ evalDir: ed, state: { ...st10, mode: "concurrent" }, status: status(10, 40), mem: 50, now: new Date(), throughput: { base: 12, lab: 1.5 } });
	check("labEnd (T12): the throughput of both lanes, cases per hour", c11 === "lab lane: concurrent (E3 night 2 of 7), p90 owner 10 s vs 10 s, memory 50 %, throughput baseline 12.0 case runs/h, lab 1.5 cases/h; ", c11);
	const c12 = labEnd({ evalDir: ed, state: { ...st10, mode: "concurrent" }, status: status(10, 40), mem: null, now: new Date(), throughput: { base: null, lab: null } });
	check("labEnd (T12): unknown figures say unknown (memory with no reading after the lab child started included)", /memory unknown, throughput baseline unknown, lab unknown; $/.test(c12), c12);
	// "decision due" regardless of E1 (carried from the Task 10 review).
	write({ e3_start: "2026-12-21", e1: false });
	const s13 = labStart({ evalDir: ed, night: "2026-12-28", logText: logBase, status: status(10, 40), mem: 50 });
	const c13 = labEnd({ evalDir: ed, state: s13, status: status(10, 40), mem: 50, now: new Date() });
	check("labEnd (T12): with E1 off the 'decision due' clause is still said once after the week", s13.mode === "off" && /^lab lane: decision due \(the E3 week from 2026-12-21 has ended/.test(c13), c13);

	// The writers never touch a bad file; E2's writer still keeps E3's keys.
	fs.writeFileSync(exf, "not json");
	check("stepBackE3 and markE3DecisionDue refuse a bad file", !stepBackE3(ed, "x", "2026-12-22", new Date()) && !markE3DecisionDue(ed, "2026-12-28") && fs.readFileSync(exf, "utf8") === "not json");
	write({ e3_start: "2026-12-21", e3_off: { reason: "r", night: "2026-12-22", at: "t" }, e3: "serial" });
	check("switchOffE2 keeps E3's keys", switchOffE2(ed, "agreement 40 %", new Date()) && JSON.parse(fs.readFileSync(exf, "utf8")).e3_start === "2026-12-21" && JSON.parse(fs.readFileSync(exf, "utf8")).e3_off?.night === "2026-12-22");

	// formatLine: the clause sits before the speed figures; absent changes nothing.
	const lc = "lab lane: concurrent (E3 night 2 of 7), p90 owner 10 s vs 10 s, memory 50 %; ";
	check("formatLine: the lab-lane clause before 'live p90'; empty or absent: the line is unchanged",
		formatLine({ ...base, labClause: lc }) === l1.replace("; live p90", `; ${lc}live p90`) && formatLine({ ...base, labClause: "" }) === l1);
}

// ---- bootstrap ---------------------------------------------------------------------------------------------------------
{
	const evalDir = path.join(scratch, "eval-boot");
	const casesDir = path.join(scratch, "boot-cases");
	fs.mkdirSync(casesDir, { recursive: true });
	// Two cases copied from a tracked seed case under new ids (a seed id itself is skipped), and one seed id that must be skipped.
	const seedDir = path.join(import.meta.dirname, "..", "eval", "seed");
	const seedFile = fs.readdirSync(seedDir).filter((f) => f.endsWith(".json")).sort()[0];
	const seed = JSON.parse(fs.readFileSync(path.join(seedDir, seedFile), "utf8"));
	for (const id of ["t-boot-1", "t-boot-2", "t-boot-3", "t-boot-4"]) fs.writeFileSync(path.join(casesDir, `${id}.json`), JSON.stringify({ ...seed, id }));
	fs.writeFileSync(path.join(casesDir, seedFile), JSON.stringify(seed));
	const labels = path.join(scratch, "boot-labels.json");
	fs.writeFileSync(labels, JSON.stringify([{ id: "t-boot-1", verdict: "expected", forbidden: [], budget: 6, reviewed: true }]));
	const tue = new Date(2026, 11, 22, 14, 0, 0); // a Tuesday afternoon: the first epoch must not wait for Monday
	const r = bootstrap({ evalDir, cases: [casesDir], labels: [labels], now: tue });
	const placed = ["open", "sealed"].flatMap((d) => { try { return fs.readdirSync(path.join(evalDir, "cases", d)); } catch { return []; } });
	check("bootstrap places the cases (seed skipped) and merges the given label", r.placed === 4 && r.skipped === 1 && r.labels === 1 && placed.length === 4 && !placed.includes(seedFile), JSON.stringify(r));
	const man = JSON.parse(fs.readFileSync(path.join(evalDir, "epochs", "2026-12-21.json"), "utf8"));
	check("the first epoch is written at once, dated the latest Monday, with the seeds and the placed cases",
		r.epoch === "2026-12-21" && man.cases.some((c: any) => c.id === "t-boot-1") && man.cases.some((c: any) => c.id === seed.id && c.sealed === false), JSON.stringify(r));
	const again = bootstrap({ evalDir, cases: [casesDir], labels: [labels], now: tue });
	check("a second bootstrap moves nothing and writes no manifest", again.placed === 0 && again.skipped === 5 && again.epoch === null, JSON.stringify(again));
}

// ---- RSI R1 Task 12 (E1): the night's lab clause, the Monday success measure, the baseline's throughput ------------------------
{
	const ed = path.join(scratch, "e1"); fs.mkdirSync(ed, { recursive: true, mode: 0o700 });
	check("labNightClause: lab work off says so and why", labNightClause({ off: "no usable lab model pin" }) === "lab: off (no usable lab model pin); ");
	const out = path.join(ed, "lab.out");
	fs.writeFileSync(out, "noise\n" + JSON.stringify({ night: "2026-12-21", picked: 2, written: 2, valid: 1, dropped: 1, reasons: {} }) + "\n");
	check("labNightClause: the lab child's counts (its last stdout line)", labNightClause({ counts: labCountsFromFile(out) }) === "lab: 2 failures read, 2 candidates written (1 valid); ");
	fs.writeFileSync(out, JSON.stringify({ picked: 0, written: 0, valid: 0, off: "no LLM or agent token" }));
	check("labNightClause: the lab child's own 'off' reason", labNightClause({ counts: labCountsFromFile(out) }) === "lab: off (no LLM or agent token); ");
	check("labNightClause: cut without counts", labNightClause({ counts: labCountsFromFile(path.join(ed, "none")), rc: "cut" }) === "lab: ended without its counts (cut at 07:20); ");
	const lt = formatLine({ ...base, trials: { lessons: 1, helps: 1, hurts: 0, untested: 0, suspended: 0, lab: { file: 1, variantOnly: 0, drop: 2, pending: 1 } }, labNight: "lab: 1 failure read, 1 candidate written (1 valid); ", labWeek: "Lab lessons: 3 written, 1 filed, 0 confirmed; " });
	check("formatLine: the trials clause names the night's lab gates; the lab clause follows it; the Monday measure before the speed figures",
		lt.includes("0 suspended; lab candidates: 1 to file, 0 to file on variant evidence only, 2 dropped, 1 not finished; lab: 1 failure read, 1 candidate written (1 valid); Lab lessons: 3 written, 1 filed, 0 confirmed; live p90"), lt);
	const tf = path.join(ed, "trials.json");
	fs.writeFileSync(tf, JSON.stringify({ lessons: 1, helps: 0, hurts: 0, untested: 1, suspended: 0, lab: { file: 1, variantOnly: 1, drop: 0, pending: 0 } }));
	check("trialsFromFile: carries the lab gate counts", JSON.stringify((trialsFromFile(tf) as any).lab) === JSON.stringify({ file: 1, variantOnly: 1, drop: 0, pending: 0 }));

	// The Monday measure: W written (eval/lab, last 7 nights), F filed and C confirmed (lab drafts in the copy, last 7 days),
	// and the confirmed lab lessons' newest verdicts.
	const MON = new Date(2026, 11, 21, 7, 0, 0), TUE = new Date(2026, 11, 22, 7, 0, 0);
	for (const [n, ids] of [["2026-12-15", ["c1", "c2"]], ["2026-12-18", ["c3"]], ["2026-11-30", ["c0"]]] as const) {
		fs.mkdirSync(path.join(ed, "lab", n), { recursive: true });
		for (const id of ids) fs.writeFileSync(path.join(ed, "lab", n, `${id}.json`), JSON.stringify({ version: 1, id, night: n, status: "valid" }));
	}
	let clock = new Date("2026-11-01T09:00:00Z");
	const mem = createMemory(path.join(ed, "mem"), { now: () => clock, scrub: (t) => t, planExists: () => true });
	const C = (i: number) => ({ match: { duty: "patch", pattern: `lab ${i} rebooted` }, title: `Lab ${i}`, cause: "c.", fix: "f.", plans: [], refs: [] });
	const old = mem.addDraft(C(1), { conversation: "lab", by: "lab" });                  // filed long ago, confirmed below
	clock = new Date(2026, 11, 16, 9);
	const d2 = mem.addDraft(C(2), { conversation: "lab", by: "lab" });                   // this week, confirmed below
	const d3 = mem.addDraft(C(3), { conversation: "lab: variant evidence only", by: "lab" }); // this week, open
	mem.addDraft(C(4), { conversation: "incident-1", by: "triage" });                    // not a lab draft
	// A placeholder with the shape of a kept passkey assertion (the store checks an owner line's assertion by shape only).
	const A = { via: "passkey", credential: "x", purpose: "x", nonce: "x", authenticatorData: "x", clientDataJSON: "x", signature: "x" };
	mem.append("entry", C(1), { author: "owner", draft: old.id, assertion: A } as any); mem.setDraft(old.id, "confirmed"); // m1 from a lab draft
	mem.append("entry", C(2), { author: "owner", draft: d2.id, assertion: A } as any); mem.setDraft(d2.id, "confirmed");   // m2 from a lab draft
	fs.mkdirSync(path.join(ed, "trials"), { recursive: true });
	fs.writeFileSync(path.join(ed, "trials", "history.jsonl"), [{ night: "2026-12-10", id: "m1", verdict: "no clear effect" }, { night: "2026-12-19", id: "m1", verdict: "helps" }].map((x) => JSON.stringify(x)).join("\n") + "\n");
	const wk = labWeekClause(ed, MON, mem.draftsFile, mem.entriesFile);
	check("labWeekClause (Monday): W written in the last 7 nights, F lab drafts filed this week, C of them confirmed, and the confirmed lab lessons' newest verdicts",
		wk === "Lab lessons: 3 written, 2 filed, 1 confirmed; confirmed lab lessons now: 1 helps, 1 untested; ", wk);
	check("labWeekClause: nothing on other days", labWeekClause(ed, TUE, mem.draftsFile, mem.entriesFile) === "");
	check("labWeekClause: never reads a draft's text (the clause holds counts and verdict words only)", !/Lab [0-9]|rebooted|variant evidence/.test(wk));
	check("labWeekClause: no lab work at all says nothing", labWeekClause(path.join(scratch, "nolab"), MON) === "");
	void d3;
	// baselineRunsBetween: scored lines in the window only (aborted lines and other models not counted), open and sealed files.
	const rd = path.join(ed, "results"); fs.mkdirSync(path.join(rd, "sealed"), { recursive: true });
	const ln = (at: string, extra: object = {}) => JSON.stringify({ id: "x", run: 1, pass: false, at, ...extra });
	fs.writeFileSync(path.join(rd, "mod-a__pv0000000001__e2026-12-21.jsonl"), [ln("2026-12-21T01:10:00Z"), ln("2026-12-21T01:20:00Z", { aborted: "busy" }), ln("2026-12-21T09:00:00Z")].join("\n") + "\n");
	fs.writeFileSync(path.join(rd, "sealed", "mod-a__pv0000000001__e2026-12-21.jsonl"), ln("2026-12-21T02:00:00Z") + "\n");
	fs.writeFileSync(path.join(rd, "mod-b__pv0000000001__e2026-12-21.jsonl"), ln("2026-12-21T02:00:00Z") + "\n");
	check("baselineRunsBetween: scored lines of this model and epoch in the window, open and sealed", baselineRunsBetween(rd, "mod-a", "2026-12-21", Date.parse("2026-12-21T01:00:00Z"), Date.parse("2026-12-21T03:00:00Z")) === 2);
}

// ---- RSI R1 Task 13 (E5): the leave-one-out clause (looClause) -------------------------------------------------------------
{
	const ld = path.join(scratch, "loo-clause"); fs.mkdirSync(ld, { recursive: true });
	const put = (name: string, j: object) => { const f = path.join(ld, name); fs.writeFileSync(f, JSON.stringify(j)); return f; };
	const ok = (x: object = {}) => ({ version: 1, night: "2026-12-19", status: "ok", why: "case web-01 said so", cases: 3, pairs: [{ interacting: true }, { interacting: false }, { interacting: null }], interacting: ["m3+m7"], ...x });
	check("looClause: ok names the interacting pairs by entry id, the cases and the pairs judged", looClause({ night: "2026-12-19", file: put("a.json", ok()) }) === "Interacting lessons: m3+m7 (leave-one-out over 3 cases, 2 pairs judged); ");
	check("looClause: ok with none", looClause({ night: "2026-12-19", file: put("b.json", ok({ interacting: [], cases: 1, pairs: [{ interacting: false }] })) }) === "Interacting lessons: none (leave-one-out over 1 case, 1 pair judged); ");
	check("looClause: the file's free-text why is never copied", !looClause({ night: "2026-12-19", file: put("c.json", ok()) }).includes("web-01"));
	check("looClause: none, off, failed, cut and partial have fixed words",
		looClause({ night: "2026-12-19", file: put("d.json", ok({ status: "none", interacting: [], cases: 0, pairs: [] })) }) === "Interacting lessons: none (no case matched by two lessons); "
		&& looClause({ night: "2026-12-19", file: put("e.json", ok({ status: "off" })) }) === "Interacting lessons: not run (e5 off); "
		&& looClause({ night: "2026-12-19", file: put("f.json", ok({ status: "failed" })) }) === "Interacting lessons: not run (leave-one-out failed); "
		&& looClause({ night: "2026-12-19", file: put("g.json", ok({ status: "cut" })) }) === "Interacting lessons: m3+m7 so far (leave-one-out cut at 07:20, 3 cases, 2 pairs judged); "
		&& looClause({ night: "2026-12-19", file: put("h.json", ok({ status: "partial" })) }) === "Interacting lessons: m3+m7 (leave-one-out over 3 cases, 2 pairs judged; some removals did not finish); ");
	check("looClause: a pair that is not two entry ids, another night, a bad status or no file is no result (never its text)",
		looClause({ night: "2026-12-19", file: put("i.json", ok({ interacting: ["web-01 rebooted"] })) }) === "Interacting lessons: no result (unreadable leave-one-out result); "
		&& looClause({ night: "2026-12-26", file: put("j.json", ok()) }) === "Interacting lessons: no result (unreadable leave-one-out result); "
		&& looClause({ night: "2026-12-19", file: put("k.json", ok({ status: "great" })) }) === "Interacting lessons: no result (unreadable leave-one-out result); "
		&& looClause({ night: "2026-12-19", file: path.join(ld, "none.json") }) === "Interacting lessons: no result (leave-one-out wrote none); ");
	check("looClause: at most 10 pairs named, the rest counted", looClause({ night: "2026-12-19", file: put("l.json", ok({ interacting: Array.from({ length: 12 }, (_, i) => `m${i + 1}+m${i + 20}`) })) }).includes("m10+m29 and 2 more ("));
	check("looClause: the driver's reason wins and is one line; no input gives no clause", looClause({ night: "2026-12-19", off: "the baseline did not end\nx" }) === "Interacting lessons: not run (the baseline did not end x); " && looClause({ night: "2026-12-19" }) === "");
	const lc = "Interacting lessons: m3+m7 (leave-one-out over 3 cases, 2 pairs judged); ";
	check("formatLine: the leave-one-out clause sits after the trials clause, before the lab's", formatLine({ ...base, looClause: lc }) === l1.replace("; live p90", `; ${lc}live p90`) && formatLine({ ...base, looClause: "" }) === l1);
}

fs.rmSync(scratch, { recursive: true, force: true });
console.log(fails ? `FAILED ${fails}` : "ALL PASS");
process.exit(fails ? 1 : 0);
