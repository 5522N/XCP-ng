// eval-nightly-test.ts: offline tests for eval/nightly.ts (RSI R0 Task 9): the morning LOG line's wording, the unanswered share
// per class, the newest-summary pick, the agent busy read, and the lazy clef warm-up (Ruling 11) with a FAKE fetch only (never the
// live agent, Ollama or the LLM proxy). The driver (nightly.zsh) has its own dry-run test: tests/eval-nightly-test.zsh.
// Run: node projects/management-agent/agent/tests/eval-nightly-test.ts   (PASS/FAIL per check; exit 1 on a failure)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentBusy, bootstrap, formatLine, gatherLine, lazyClef, newestSummary, runNote, speedOf, trialsFromFile, unansweredByClass, type LineInput } from "../eval/nightly.ts";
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

fs.rmSync(scratch, { recursive: true, force: true });
console.log(fails ? `FAILED ${fails}` : "ALL PASS");
process.exit(fails ? 1 : 0);
