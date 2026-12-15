// nightly.ts: the node half of the nightly eval job (RSI R0 Task 9, spec section 10, Rulings 9-11). nightly.zsh is the
// driver (OFF switch, its own lock, the 01:00-07:30 window, the docker copies, the tokens, run.sh, LOG.md, the done marker);
// every step here is a separate command so a crash in one still lets the job run the baseline and write its line:
//
//   node agent/eval/nightly.ts promote   --eval-dir <dir> [--now <ms>]
//        Monday 01:00 onwards: promoteEpoch (intake.ts). Prints one line: "promote: epoch <date>" or "promote: none".
//   node agent/eval/nightly.ts intake    --eval-dir <dir> --store <copy> --world <dir> --explanations <copy> --memory <copy> [--clef] [--now <ms>]
//        intake() on the COPIES the job made, with the shadow clef client when --clef is given and the tokens are in the
//        environment, and with review packets when the SITE_* environment is complete. Prints ONE JSON line (the counts) on
//        stdout; messages go to stderr, one line each.
//   node agent/eval/nightly.ts line      --eval-dir <dir> --model <id> --results <dir> --run-exit <n|skipped-late|skipped-short|skipped-off-window|dryrun>
//        --started <ms> [--pv <version>] [--intake <file with intake's JSON line> | --intake-failed <why>]
//        [--trials <file with trials-night.ts record's JSON line> | --trials-failed <why>] [--status-file <json>] [--now <ms>]
//        [--lab-clause-file <file with lab-end's clause>] [--lab-off <why> | --lab-out <lab child's stdout> [--lab-rc <exit|cut>]]
//        [--drafts <drafts copy> --entries <entries copy>]
//        RSI R1 Task 12 (E1): every night the line says what the lab did ("lab: off (<why>)", or the lab child's counts), the trials
//        clause adds the night's lab gates, and on Mondays "Lab lessons: W written, F filed, C confirmed" (from the eval folder and the
//        nightly's COPIES of the broker's drafts and entries: the success measure is computed on the Mac, never in the container).
//        Prints the text of the morning LOG.md line (without its "**HH:MM Eval nightly** (eval job): " head, which the
//        driver adds with log-append.py). Reads the newest Summary v2 file of this model and epoch, the result lines of its
//        block (unanswered share per class), the review queue, the spot-checks and the agent's speed figures.
//   node agent/eval/nightly.ts lab-start --eval-dir <dir> --night <YYYY-MM-DD> --log-file <LOG.md> --mem <percent|unknown> --state <file>
//        [--status-file <json>]
//        RSI R1 Task 10 (E3): tonight's lab lane before the baseline starts. Prints ONE word on stdout: concurrent, serial or off
//        (E1 off: no lab work); writes the night's state (phase, mode, why, the pre-deploy p90 baseline) to --state for lab-end.
//   node agent/eval/nightly.ts lab-end   --eval-dir <dir> --state <file> --mem <peak percent|unknown> [--started yes|no] [--status-file <json>] [--now <ms>]
//        [--results <dir> --model <id> --base-from <ms> --base-s <seconds>] [--lab-s <seconds> --lab-out <lab child's stdout>]
//        (RSI R1 Task 12: the throughput figures of the two lanes, cases per hour; --mem is the peak of the readings taken after the
//        lab child started only)
//        After the lab child was joined: judges a concurrent night (labLaneCheck), writes the automatic step back into
//        experiments.json when it trips, and prints the LOG line's lab-lane clause (empty outside the E3 week, apart from the
//        "decision due" night). The memory reading for --mem comes from `nightly.ts mem` (or the dry run's stub).
//   node agent/eval/nightly.ts mem       prints the Mac's memory use in percent (100 - memory_pressure's free percentage), or "unknown".
//   node agent/eval/nightly.ts bootstrap --eval-dir <dir> --cases <dir>... [--labels <file>]... [--now <ms>]
//        ONE-OFF, BY HAND, at deploy (Ruling 9; never run by the nightly itself): places the existing hand-extracted cases
//        under cases/open or cases/sealed by the sealing rule (seed cases are skipped: they stay open, in the repository),
//        merges their labels (an existing label is never overwritten) and writes the first epoch manifest at once, dated the
//        latest Monday (the first epoch does not wait for a Monday).
//
// Clef (Rulings 10 and 11): isBusy reads the agent's own busy flag (GET /api/status with the agent token, exactly as the runner
// does; anything but a boolean `false` counts as busy, so an unreadable agent is never read as idle). The model is loaded LAZILY:
// the first verdict or injection call first sends a warm-up (a load-only /api/chat call with its own 120 s limit, only while not
// busy) and logs the load time; nights with no new case never load clef. A warm-up that fails or finds the agent busy switches
// clef off for the rest of the burst (intake goes on without scores: clef is shadow only). unload() always goes out when a warm-up
// was sent, even when no question followed (clefClient's own unload only fires after a question).
//
// Safety: reads copies and the eval folder only; writes only under the eval folder (folders 700, files 600, through the modules it
// calls); no LOG.md (the driver writes the line); never prints a token; guest text never reaches stdout (only counts and figures).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { intake, promoteEpoch, SEED_DIR, isSealed, type IntakeResult } from "./intake.ts";
import { clefClient } from "./clef.ts";
import type { ClefClient } from "./clef-types.ts";
import { clefClause } from "./clef-brier.ts";
// RSI R1 Task 9 (E2): the Monday variant-agreement clause, computed on the Mac (the container cannot read the eval folder).
import { variantClause } from "./variant-agreement.ts";
import { activeEpoch, latestMonday, EPOCH_START_HOUR, readEpoch } from "./epoch.ts";
import { blockRuns, readResults, type Summary } from "./results.ts";
import { modelFileKey } from "./gate.ts";
import { delegatedStatus, oneLineText, readQueue, readLabels, readSpotChecks, SPOT_FILE, upsertLabel } from "./review.ts";
import { loadCases, loadLabels, saveCase } from "./cases.ts";
import { caseHash } from "./case-facts.ts";
// RSI R1 Task 10 (E3): the lab lane's week, its automatic step back and the "decision due" said once.
import { readE3, stepBackE3, markE3DecisionDue, E3_WEEK_NIGHTS } from "./experiments.ts";
import { execFileSync } from "node:child_process";
// RSI R1 Task 12 (E1): the lab folder (candidates written) and the broker's drafts parser for the Monday success measure.
import { listCandidates } from "./lab.ts";
import { createMemory, currentOf } from "../../broker/memory.ts";
import { loadMemoryCopy } from "./memory-asof.ts";

/** One stderr line, control characters replaced (every printed message is one line). */
const say = (m: string) => process.stderr.write(oneLineText(m) + "\n");

// ---- clef wiring (Rulings 10 and 11) -------------------------------------------------------------------------------------

/** The warm-up's own limit: a cold load of a 9B model can take tens of seconds; the per-question timeout (20 s) cannot cover it. */
export const WARMUP_TIMEOUT_MS = 120_000;

/** The agent's busy flag, read as the runner reads it. True (busy) on anything but HTTP 200 with `busy: false`. */
export async function agentBusy(agentUrl: string, token: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
	try {
		const r = await fetchFn(`${agentUrl.replace(/\/+$/, "")}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		if (!r.ok) return true;
		const j: any = await r.json();
		return j?.busy !== false;
	} catch { return true; }
}

/**
 * Wrap a clefClient with the lazy warm-up and an unconditional unload. `inner` asks the questions (its busy check before every
 * call, its packing and limits are unchanged); this wrapper only adds: (1) before the burst's first question, one load-only call
 * (POST /api/chat with no messages, Ollama's documented "load the model"), sent only when isBusy() answers false, with its own
 * WARMUP_TIMEOUT_MS; its time is reported through `log`; (2) when the warm-up fails or the agent is busy, every question of the
 * burst answers null without a call; (3) unload() calls the inner unload and, when a warm-up was sent, sends its own keep_alive 0
 * as well (best effort), so a warm-up with no question after it never leaves clef loaded. Never throws.
 */
export function lazyClef(o: { ollamaUrl: string; model: string; token: string; isBusy: () => Promise<boolean>; fetchFn?: typeof fetch; log?: (m: string) => void; inner?: ClefClient; warmupMs?: number }): ClefClient {
	const f = o.fetchFn ?? fetch;
	const base = o.ollamaUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
	const headers = { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) };
	const inner = o.inner ?? clefClient({ ollamaUrl: o.ollamaUrl, model: o.model, token: o.token, isBusy: o.isBusy, fetchFn: o.fetchFn });
	const log = o.log ?? say;
	let state: "cold" | "warm" | "off" = "cold";
	let sent = false; // a warm-up request went out since the last unload (the model may be loaded)
	async function warm(): Promise<boolean> {
		if (state !== "cold") return state === "warm";
		let busy = true;
		try { busy = await o.isBusy(); } catch { busy = true; }
		if (busy) { state = "off"; log("clef: not loaded, the agent is busy; intake goes on without clef"); return false; }
		const t0 = Date.now();
		sent = true;
		try {
			const r = await f(`${base}/api/chat`, { method: "POST", headers, signal: AbortSignal.timeout(o.warmupMs ?? WARMUP_TIMEOUT_MS), body: JSON.stringify({ model: o.model, messages: [] }) });
			if (!r.ok) { state = "off"; log(`clef: warm-up refused (HTTP ${r.status}); intake goes on without clef`); return false; }
			try { await r.text(); } catch { /* the body only says "load" */ }
			state = "warm";
			log(`clef: loaded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
			return true;
		} catch (e: any) {
			state = "off";
			log(`clef: warm-up failed after ${((Date.now() - t0) / 1000).toFixed(1)} s (${String(e?.name === "TimeoutError" ? "timeout" : e?.message ?? e).slice(0, 80)}); intake goes on without clef`);
			return false;
		}
	}
	return {
		async verdict(items) { return (await warm()) ? inner.verdict(items) : new Map(items.map((i) => [i.id, null])); },
		async injection(items) { return (await warm()) ? inner.injection(items) : new Map(items.map((i) => [i.id, null])); },
		async predict(items) { return (await warm()) ? inner.predict(items) : new Map(items.map((i) => [i.id, null])); },
		async unload() {
			try { await inner.unload(); } catch { /* best effort */ }
			if (sent) {
				sent = false;
				try { await f(`${base}/api/chat`, { method: "POST", headers, signal: AbortSignal.timeout(15_000), body: JSON.stringify({ model: o.model, keep_alive: 0 }) }); }
				catch { /* the model then unloads on Ollama's own idle timer */ }
			}
			state = "cold"; // the next burst warms again
		},
		probe: () => inner.probe(),
	};
}

/** The shadow clef client as the nightly's environment describes it (AGENT_API_TOKEN, AGENT_LLM_TOKEN, EVAL_CLEF_MODEL, optional
 *  AGENT_URL and EVAL_LLM_URL), or undefined with one line said when a value is missing. Shared by `intake` and trials-night's
 *  `queue` (RSI R1 E4), so both ask in the same way: lazy warm-up, busy check before every call, unload at the end. */
export function clefFromEnv(env: NodeJS.ProcessEnv = process.env): ClefClient | undefined {
	const agentUrl = env.AGENT_URL ?? "http://localhost:8470";
	const apiToken = env.AGENT_API_TOKEN ?? "", llmToken = env.AGENT_LLM_TOKEN ?? "", model = env.EVAL_CLEF_MODEL ?? "";
	if (!apiToken || !llmToken || !model) { say("clef: off (no agent token, LLM token or clef model); the step goes on without clef"); return undefined; }
	return lazyClef({ ollamaUrl: env.EVAL_LLM_URL ?? "http://127.0.0.1:11435/v1", model, token: llmToken, isBusy: () => agentBusy(agentUrl, apiToken) });
}

// ---- the morning line ----------------------------------------------------------------------------------------------------

/** The unanswered share per class over the result lines of one block: calls answered `none` over all calls, for the lines of
 *  `runs` (last line per case and run, as the summary counts them). null for a class with no calls. Aggregates only. */
export function unansweredByClass(lines: readonly any[], runs: readonly number[]): { world: number | null; tape: number | null } {
	const last = new Map<string, any>();
	for (const l of lines) if (l && typeof l.id === "string" && Number.isInteger(l.run) && runs.includes(l.run) && l.aborted === undefined) last.set(`${l.id}\t${l.run}`, l);
	const sum = { world: { none: 0, all: 0 }, tape: { none: 0, all: 0 } };
	for (const l of last.values()) {
		const k = l.class === "world" ? "world" : "tape";
		for (const [src, n] of Object.entries(l.sources ?? {})) if (typeof n === "number" && Number.isFinite(n) && n >= 0) { sum[k].all += n; if (src === "none") sum[k].none += n; }
	}
	const share = (s: { none: number; all: number }) => (s.all > 0 ? s.none / s.all : null);
	return { world: share(sum.world), tape: share(sum.tape) };
}

/** The newest Summary v2 file (stored `.summary.json` or `.progress.json`) of a model in an epoch, by its `at`; restricted to a
 *  prompt version when one is given. Returns the parsed summary and the base name (for the result lines beside it). */
export function newestSummary(resultsDir: string, model: string, epoch: string, pv?: string): { s: Summary; base: string } | null {
	let names: string[] = [];
	try { names = fs.readdirSync(resultsDir); } catch { return null; }
	const key = modelFileKey(model);
	let best: { s: Summary; base: string } | null = null;
	for (const n of names) {
		const m = /^(.+)__([^_]+)__e(\d{4}-\d{2}-\d{2})\.(summary|progress)\.json$/.exec(n);
		if (!m || m[1] !== key || m[3] !== epoch || (pv && m[2] !== pv)) continue;
		let s: any;
		try { s = JSON.parse(fs.readFileSync(path.join(resultsDir, n), "utf8")); } catch { continue; }
		if (s?.version !== 2 || typeof s.block !== "number" || typeof s.at !== "string") continue;
		if (!best || Date.parse(s.at) > Date.parse(best.s.at)) best = { s, base: `${m[1]}__${m[2]}__e${m[3]}` };
	}
	return best;
}

export type LineInput = {
	epoch: string;
	/** the newest summary (null: no figures yet), whether it was written during this job, and the newest run index on disk */
	summary: Summary | null; fresh: boolean; maxRun: number;
	/** run.sh's exit, or why the run step did not run */ run: number | "skipped-late" | "skipped-short" | "skipped-off-window" | "dryrun";
	unanswered: { world: number | null; tape: number | null };
	/** intake's counts, or why it failed */ intake: { added: number } | { failed: string };
	queue: number; spotDue: number;
	delegated: { agreement: number | null; counted: boolean };
	speed: { owner: number | null; triage: number | null } | null;
	/** RSI R1 Task 4 (spec section 9): the trial step's counts (trials-night.ts record), or why it failed; null or absent when the
	 *  step did not run tonight (the baseline did not end, too late, a leave-one-out night, a dry run without a stub): no clause. */
	trials?: { lessons: number; helps: number; hurts: number; untested: number; suspended: number;
		/** RSI R1 Task 9 (E2): lessons that got a variant verdict tonight, and the reason when tonight switched variants off */ variants?: number; e2Off?: string;
		/** RSI R1 Task 12 (E1): tonight's lab gates */ lab?: { file: number; variantOnly: number; drop: number; pending: number } } | { failed: string } | null;
	/** RSI R1 Task 8 (E4): Mondays only, the weekly clause "Clef verdict prediction: Brier B over N trials; " (clef-brier.ts), or
	 *  "" / absent when it is not Monday or no trial has both a prediction and a verdict. */
	clefClause?: string;
	/** RSI R1 Task 9 (E2): Mondays only, "Variant agreement: ...; " (variant-agreement.ts variantClause), or "" / absent. */
	variantClause?: string;
	/** RSI R1 Task 10 (E3): "lab lane: ...; " (labEnd), or "" / absent outside the E3 week. */
	labClause?: string;
	/** RSI R1 Task 12 (E1): what the lab did tonight ("lab: off (...)" or its counts; labNightClause), or "" / absent. */
	labNight?: string;
	/** RSI R1 Task 12 (E1): Mondays only, "Lab lessons: W written, F filed, C confirmed...; " (labWeekClause), or "" / absent. */
	labWeek?: string;
};

const f2 = (x: number) => x.toFixed(2);
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)} %`);
const secs = (x: number | null) => (x === null ? "no calls" : `${x} s`);

/** Why the run did not give tonight's figures, in words (empty for a normal end). */
export function runNote(run: LineInput["run"]): string {
	if (run === 0) return "";
	if (run === 6) return "run cut at 07:30";
	if (run === "skipped-late") return "run skipped: started after 07:30";
	if (run === "skipped-short") return "run skipped: under 10 minutes before 07:30";
	if (run === "skipped-off-window") return "run skipped: outside 01:00-07:30";
	if (run === "dryrun") return "dry run";
	if (run === 2) return "run ended with cases unscored";
	if (run === 3) return "run stopped: agent status unreadable";
	if (run === 5) return "run stopped: agent busy too long";
	return `run failed (exit ${run})`;
}

/**
 * The LOG.md line's text (spec section 10, Task 9 brief), one line:
 *   epoch <e>, block <b> <complete|in progress>[ (<notes>)]; open <mean> [<lo>–<hi>] n=<n>; sealed <mean> [<lo>–<hi>] n=<n>|too few (n=<k>);
 *   unanswered world <x %>, tape <y %>; new cases <a>, queue <q>, spot-checks due <s>; delegated labels <counted|not counted (agreement z %)>;
 *   live p90 owner <s> s, triage <s> s.
 * Pass rates are fractions with two decimals (the gate's thresholds are fractions). The block is the newest run index on disk's
 * block when that is ahead of the summary (a night cut at 07:30 writes no summary): it is then "in progress" and the figures are
 * marked as those of the summary's own block. Figures not written during this job say so ("figures from <time>").
 */
export function formatLine(i: LineInput): string {
	const notes: string[] = [];
	const rn = runNote(i.run);
	if (rn) notes.push(rn);
	let head: string;
	let figures: string;
	if (!i.summary) {
		head = `epoch ${i.epoch}, block ${i.maxRun > 0 ? `${Math.floor((i.maxRun - 1) / NIGHTLY_RUNS) + 1} in progress` : "none yet"}`;
		figures = "open no figures yet; sealed no figures yet";
	} else {
		const s = i.summary;
		const diskBlock = i.maxRun > 0 && s.runs > 0 ? Math.floor((i.maxRun - 1) / s.runs) + 1 : s.block;
		const block = Math.max(s.block, diskBlock);
		const complete = block === s.block && s.complete;
		head = `epoch ${i.epoch}, block ${block} ${complete ? "complete" : "in progress"}`;
		if (block !== s.block) notes.push(`figures of block ${s.block}`);
		if (!i.fresh) notes.push(`figures from ${s.at.slice(0, 16).replace("T", " ")}Z`);
		const open = s.open && s.open.n > 0 ? `open ${f2(s.open.mean)} [${f2(s.open.lo)}–${f2(s.open.hi)}] n=${s.open.n}` : "open no reviewed cases";
		const sealed = !s.sealed ? "sealed n/a" : "tooFew" in s.sealed ? `sealed too few (n=${s.sealed.n})` : `sealed ${f2(s.sealed.mean)} [${f2(s.sealed.lo)}–${f2(s.sealed.hi)}] n=${s.sealed.n}`;
		figures = `${open}; ${sealed}`;
	}
	const newCases = "failed" in i.intake ? `new cases: intake failed (${i.intake.failed})` : `new cases ${i.intake.added}`;
	const deleg = i.delegated.counted ? "counted" : `not counted (agreement ${i.delegated.agreement === null ? "n/a" : `${Math.round(i.delegated.agreement * 100)} %`})`;
	const speed = i.speed ? `live p90 owner ${secs(i.speed.owner)}, triage ${secs(i.speed.triage)}` : "live p90 unavailable";
	// RSI R1 Task 4: one clause for the lesson trials, only when the step ran (or failed) tonight.
	const t = i.trials;
	const trials = !t ? "" : "failed" in t ? `trials failed (${t.failed}); `
		: `trials: ${t.lessons} lessons (${t.helps} helps, ${t.hurts} hurts, ${t.untested} untested), ${t.suspended} suspended; `
			// RSI R1 Task 9: said once, on the night E2's own rule switched variants off.
			+ (t.e2Off ? `variants switched off (${t.e2Off}); ` : "")
			// RSI R1 Task 12 (E1): the lab candidates gated tonight (said only when there were some).
			+ (t.lab && t.lab.file + t.lab.variantOnly + t.lab.drop + t.lab.pending > 0
				? `lab candidates: ${t.lab.file} to file, ${t.lab.variantOnly} to file on variant evidence only, ${t.lab.drop} dropped, ${t.lab.pending} not finished; ` : "");
	return oneLineText(`${head}${notes.length ? ` (${notes.join("; ")})` : ""}; ${figures}; unanswered world ${pct(i.unanswered.world)}, tape ${pct(i.unanswered.tape)}; `
		+ `${newCases}, queue ${i.queue}, spot-checks due ${i.spotDue}; delegated labels ${deleg}; ${trials}${i.labNight ?? ""}${i.clefClause ?? ""}${i.variantClause ?? ""}${i.labWeek ?? ""}${i.labClause ?? ""}${speed}.`);
}

/** RSI R1 Task 4: the trial step's counts from the record step's output file (its LAST line, one JSON object), or
 *  `{ failed: "unreadable result" }` when the file is missing or the counts are not whole numbers (never made-up counts). */
export function trialsFromFile(file: string): NonNullable<LineInput["trials"]> {
	try {
		const j = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").pop() ?? "");
		const keys = ["lessons", "helps", "hurts", "untested", "suspended"] as const;
		if (j && keys.every((k) => Number.isSafeInteger(j[k]) && j[k] >= 0)) return { lessons: j.lessons, helps: j.helps, hurts: j.hurts, untested: j.untested, suspended: j.suspended,
			// RSI R1 Task 9: optional; a reason is one line of fixed words from variant-agreement.ts, cut and cleaned again here.
			...(Number.isSafeInteger(j.variants) && j.variants >= 0 ? { variants: j.variants } : {}),
			...(typeof j.e2Off === "string" && j.e2Off ? { e2Off: oneLineText(j.e2Off).slice(0, 200) } : {}),
			// RSI R1 Task 12: optional whole counts.
			...(j.lab && ["file", "variantOnly", "drop", "pending"].every((k) => Number.isSafeInteger(j.lab[k]) && j.lab[k] >= 0) ? { lab: { file: j.lab.file, variantOnly: j.lab.variantOnly, drop: j.lab.drop, pending: j.lab.pending } } : {}) };
	} catch { /* below */ }
	return { failed: "unreadable result" };
}

/** The speed figures from a GET /api/status body (`speed.owner.p90_s`, `speed.triage.p90_s`), or null when absent. */
export function speedOf(status: any): { owner: number | null; triage: number | null } | null {
	const sp = status?.speed;
	if (!sp || typeof sp !== "object") return null;
	const v = (x: any) => (typeof x === "number" && Number.isFinite(x) ? x : null);
	return { owner: v(sp.owner?.p90_s), triage: v(sp.triage?.p90_s) };
}

/** Runs per block in the nightly (run.sh --runs 5): the block size when no summary says otherwise. */
export const NIGHTLY_RUNS = 5;

/** The base name of the most recently changed results file (`<model>__<pv>__e<epoch>.jsonl`) of a model and epoch, or null. */
function newestResultsBase(resultsDir: string, model: string, epoch: string): string | null {
	let names: string[] = [];
	try { names = fs.readdirSync(resultsDir); } catch { return null; }
	const key = modelFileKey(model);
	let best: { base: string; m: number } | null = null;
	for (const n of names) {
		const m = /^(.+)__([^_]+)__e(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
		if (!m || m[1] !== key || m[3] !== epoch) continue;
		let t = 0;
		try { t = fs.statSync(path.join(resultsDir, n)).mtimeMs; } catch { continue; }
		if (!best || t > best.m) best = { base: n.slice(0, -".jsonl".length), m: t };
	}
	return best?.base ?? null;
}

/** Gather the line's inputs from the eval folder (pure apart from reading files). */
export function gatherLine(o: { evalDir: string; resultsDir: string; model: string; pv?: string; startedMs: number; now: Date; run: LineInput["run"]; intake: LineInput["intake"]; status: any; trials?: LineInput["trials"] }): LineInput {
	const epoch = activeEpoch(o.evalDir, o.now);
	const found = newestSummary(o.resultsDir, o.model, epoch, o.pv);
	// The result lines of this model, prompt version and epoch (open and sealed), read WHETHER OR NOT a summary file exists: a
	// night cut at 07:30 (exit 6) writes none, and the first block may span several nights. The base name comes from the prompt
	// version when the driver gives it (resultPaths' rule), else from the newest summary, else from the newest results file.
	const base = o.pv ? `${modelFileKey(o.model)}__${o.pv}__e${epoch}` : found?.base ?? newestResultsBase(o.resultsDir, o.model, epoch);
	const lines: any[] = base ? [...readResults(path.join(o.resultsDir, `${base}.jsonl`)), ...readResults(path.join(o.resultsDir, "sealed", `${base}.jsonl`))] : [];
	const maxRun = lines.reduce((m, l) => (Number.isInteger(l?.run) && l.run > m ? l.run : m), 0);
	const s = found?.s ?? null;
	// The unanswered share is tonight's: over the newest block ON DISK (the block in progress after a cut night), not the summary's.
	const size = s?.runs && s.runs > 0 ? s.runs : NIGHTLY_RUNS;
	const unanswered = maxRun > 0 ? unansweredByClass(lines, blockRuns(Math.floor((maxRun - 1) / size) + 1, size)) : { world: null, tape: null };
	const labels = readLabels(o.evalDir), queue = readQueue(o.evalDir);
	// Due = what `cli.ts eval spot-check` would show now: marked for the owner and already labelled by the delegate.
	const spotDue = queue.filter((e) => e.owner_check === "pending" && labels.get(e.id)?.reviewed === true && (labels.get(e.id) as any)?.reviewed_by === "claude-code").length;
	const d = delegatedStatus(readSpotChecks(path.join(o.evalDir, SPOT_FILE)));
	return { epoch, summary: s, fresh: !!s && Date.parse(s.at) >= o.startedMs, maxRun, run: o.run, unanswered, intake: o.intake, queue: queue.length, spotDue,
		delegated: { agreement: d.agreement, counted: d.counted }, speed: speedOf(o.status), trials: o.trials ?? null, clefClause: clefClause(o.evalDir, o.now),
		variantClause: variantClause(o.evalDir, o.now) };
}

// ---- E3: the lab lane, measured (RSI R1 Task 10) --------------------------------------------------------------------------
// Spec "E3. The lab lane, measured" with its correction (2026-12-15): the lab lane is the LAB model's own work (E1's candidate
// writing and model selection); trials stay on the live model after the baseline. During the owner's E3 week the lane runs as a
// second child CONCURRENTLY with the baseline; every other night it runs serially after the trial step.
//
// Two decision points share one pure rule (labLaneCheck):
//   - lab-start (before the baseline): tonight's mode. Concurrent only inside the week, with e3 "concurrent", E1 on, and the live
//     p90, the pre-deploy baseline and the memory reading all readable, and memory not over 75 % already. Anything unknown means
//     serial FOR TONIGHT ONLY (plan Review Focus 5), never a write. A p90 rise seen here is NOT judged: it measures the hours before
//     tonight's lab work (on the first E3 night, nights with no lab lane at all), so it would step back without a measurement.
//   - lab-end (after the lab child was joined, before the LOG line): a night that RAN concurrently is judged on the end-of-night p90
//     and the night's peak memory; a trip writes the step back into experiments.json (stepBackE3) for the rest of the week, said
//     once in tonight's line. An unknown reading at the end judges nothing.
// The live p90 is the agent's own 24-hour figure (GET /api/status speed.owner/triage.p90_s, what R0's line already logs), so the
// end-of-night figure also holds the previous day's calls: a coarse measure, the one the spec names.

/** The step-back thresholds (plan Global Constraints, E3): p90 more than 25 % over the pre-deploy median; memory over 75 % of RAM. */
export const LAB_P90_RISE = 0.25;
export const LAB_MEM_LIMIT = 75;
/** The pre-deploy baseline: the median of the last 7 nightly lines dated before the E3 start, each class apart; fewer than 3 nights
 *  with a figure for a class leaves that class without a baseline (too few to call a median "normal"). */
export const LAB_BASELINE_NIGHTS = 7;
export const LAB_BASELINE_MIN = 3;

export type Speed = { owner: number | null; triage: number | null };
export type LabCheck = {
	mode: "concurrent" | "serial";
	/** fixed words: why */ reason: string;
	/** what tripped the step-back rule (null: nothing tripped, or the figures were unknown) */ trip: "p90" | "memory" | null;
	/** the class that decided (the largest rise among the classes with both figures), or null when none can be compared */
	p90: { cls: "owner" | "triage"; now: number; base: number } | null;
	mem: number | null;
};

/**
 * The lab lane's rule (spec E3 "Automatic step back"): serial when memory is over LAB_MEM_LIMIT % or the live p90 (owner or triage,
 * whichever rose most) is more than LAB_P90_RISE over its pre-deploy median; serial with `trip` null when the p90 cannot be compared
 * (agent status unreadable, no baseline, "no calls" in every class) or memory is unknown; otherwise concurrent. Pure.
 */
export function labLaneCheck(speedNow: Speed | null, baseline: Speed | null, memPct: number | null): LabCheck {
	let p90: LabCheck["p90"] = null;
	for (const cls of ["owner", "triage"] as const) {
		const now = speedNow?.[cls], base = baseline?.[cls];
		if (typeof now !== "number" || typeof base !== "number" || !(base > 0)) continue;
		if (!p90 || now / base > p90.now / p90.base) p90 = { cls, now, base };
	}
	const mem = typeof memPct === "number" && Number.isFinite(memPct) ? memPct : null;
	if (mem !== null && mem > LAB_MEM_LIMIT) return { mode: "serial", reason: `memory ${Math.round(mem)} % of RAM, over ${LAB_MEM_LIMIT} %`, trip: "memory", p90, mem };
	if (p90 && p90.now > p90.base * (1 + LAB_P90_RISE)) {
		return { mode: "serial", reason: `p90 +${Math.round((p90.now / p90.base - 1) * 100)} % over the pre-deploy median`, trip: "p90", p90, mem };
	}
	if (!p90) {
		const why = !speedNow ? "agent status unreadable" : !baseline ? "no pre-deploy baseline" : "no class with figures tonight and before";
		return { mode: "serial", reason: `p90 unknown (${why})`, trip: null, p90, mem };
	}
	if (mem === null) return { mode: "serial", reason: "memory unknown", trip: null, p90, mem };
	return { mode: "concurrent", reason: "within limits", trip: null, p90, mem };
}

/** "p90 owner X s vs Y s, memory Z %" (the clause's figures). */
export function labFigures(c: Pick<LabCheck, "p90" | "mem">): string {
	return `${c.p90 ? `p90 ${c.p90.cls} ${c.p90.now} s vs ${c.p90.base} s` : "p90 unknown"}, memory ${c.mem === null ? "unknown" : `${Math.round(c.mem)} %`}`;
}

/**
 * The pre-deploy p90 baseline from LOG.md's text: the nightly lines ("**HH:MM Eval nightly** (eval job): ... live p90 owner X s,
 * triage Y s") under day headings ("## YYYY-MM-DD") BEFORE `beforeNight`; the last LAB_BASELINE_NIGHTS lines that carry a figure;
 * per class the median of its figures, null below LAB_BASELINE_MIN. The parser is anchored on "live p90 owner": the lab-lane
 * clause's own "p90 owner X s vs Y s" never matches it. Returns null when no class has a baseline.
 */
export function p90Baseline(logText: string, beforeNight: string): (Speed & { nights: number }) | null {
	const nights: Speed[] = [];
	let day = "";
	for (const line of logText.split("\n")) {
		// A day heading as log-append.py writes it ("## YYYY-MM-DD"); the date is read as a prefix, so a heading with text after
		// the date still counts. Any other "## " heading ends the day (its lines are never read as that day's).
		if (line.startsWith("## ")) { const h = /^## (\d{4}-\d{2}-\d{2})\b/.exec(line); day = h ? h[1] : ""; continue; }
		if (!day || day >= beforeNight || !/^\*\*\d{2}:\d{2} Eval nightly\*\* \(eval job\): /.test(line)) continue;
		const m = /live p90 owner (?:(\d+(?:\.\d+)?) s|no calls), triage (?:(\d+(?:\.\d+)?) s|no calls)/.exec(line);
		if (!m || (m[1] === undefined && m[2] === undefined)) continue;
		nights.push({ owner: m[1] === undefined ? null : Number(m[1]), triage: m[2] === undefined ? null : Number(m[2]) });
	}
	const last = nights.slice(-LAB_BASELINE_NIGHTS);
	const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };
	const cls = (k: keyof Speed) => { const xs = last.map((n) => n[k]).filter((x): x is number => typeof x === "number"); return xs.length >= LAB_BASELINE_MIN ? Math.round(median(xs) * 10) / 10 : null; };
	const out = { owner: cls("owner"), triage: cls("triage"), nights: last.length };
	return out.owner === null && out.triage === null ? null : out;
}

/** Memory use in percent from `memory_pressure -Q`'s "System-wide memory free percentage: N%" (100 - N), or null. The free
 *  percentage counts reclaimable file cache as free, so this is the memory the system could NOT give back (a plain
 *  total-minus-free from vm_stat sits near 60 % on file cache alone). Probably close to the "Memory used" the owner sees. */
export function memPctFromPressure(text: string): number | null {
	const m = /System-wide memory free percentage:\s*(\d{1,3})\s*%/.exec(text);
	if (!m) return null;
	const free = Number(m[1]);
	return free >= 0 && free <= 100 ? 100 - free : null;
}

/** A --mem argument: a whole or decimal percentage 0-100, else null (unknown). */
export function memArg(x: string | undefined): number | null {
	if (!x || !/^\d{1,3}(\.\d+)?$/.test(x)) return null;
	const v = Number(x);
	return v <= 100 ? v : null;
}

export type LabStartState = {
	night: string; phase: "none" | "before" | "week" | "after"; index: number | null; start: string | null;
	mode: "concurrent" | "serial" | "off"; why: string; baseline: Speed | null; dueSaid: string | null; setting: "concurrent" | "serial";
	off: { reason: string; night: string } | null;
};

/** Tonight's lab lane before the baseline (see the block's header). `logText` is LOG.md's text (the pre-deploy baseline). */
export function labStart(o: { evalDir: string; night: string; logText: string; status: any; mem: number | null; note?: (m: string) => void }): LabStartState {
	const e3 = readE3(o.evalDir, o.night, o.note);
	const baseline = e3.start ? p90Baseline(o.logText, e3.start) : null;
	const base = { night: o.night, phase: e3.phase, index: e3.index, start: e3.start, baseline: baseline ? { owner: baseline.owner, triage: baseline.triage } : null,
		dueSaid: e3.dueSaid, setting: e3.setting, off: e3.off };
	if (e3.bad) return { ...base, mode: "off", why: "experiments.json is bad (every experiment off)" };
	if (!e3.e1) return { ...base, mode: "off", why: "e1 is off" };
	if (e3.phase !== "week") return { ...base, mode: "serial", why: e3.phase === "none" ? "no E3 week" : e3.phase === "before" ? "before the E3 week" : "after the E3 week" };
	if (e3.setting === "serial") {
		return { ...base, mode: "serial", why: e3.off ? `stepped back on ${e3.off.night}: ${e3.off.reason}` : "e3 is serial in experiments.json" };
	}
	const c = labLaneCheck(speedOf(o.status), base.baseline, o.mem);
	// Memory over the limit, or any figure unknown: serial tonight only (no write). A p90 rise before tonight's lab work is NOT
	// judged here (see the header): with every figure known and memory within the limit, the night runs concurrently.
	if (c.trip === "memory") return { ...base, mode: "serial", why: `${c.reason} at the start; serial tonight only` };
	if (c.p90 === null || c.mem === null) {
		const why = c.p90 === null ? (c.trip === null ? c.reason : "p90 unknown") : "memory unknown";
		return { ...base, mode: "serial", why: `${why}; serial tonight only` };
	}
	return { ...base, mode: "concurrent", why: `E3 night ${(e3.index ?? 0) + 1} of ${E3_WEEK_NIGHTS}` };
}

/**
 * The LOG line's lab-lane clause after the lab child was joined, with the night's two writes (see the header): the step back
 * (a concurrent night that tripped) and the "decision due" mark (the first night after the week). Empty outside the week except
 * that night. `mem` is the night's peak reading.
 */
export function labEnd(o: { evalDir: string; state: LabStartState; status: any; mem: number | null; now: Date;
	/** whether the lab child was started tonight (false: a start after 07:15, or a baseline that never started); only a night whose
	 *  lab child RAN concurrently is judged. Default true. */ started?: boolean;
	/** RSI R1 Task 12 (carried from the Task 10 review): the lanes' throughput, cases per hour (null: unknown) */ throughput?: { base: number | null; lab: number | null } }): string {
	const st = o.state;
	// Carried from the Task 10 review: "decision due" is said once after the week whatever E1 is (the owner's E3 decision stands on
	// its own; with E1 off the lab lane only did not run).
	if (st.phase === "after" && !st.dueSaid) {
		markE3DecisionDue(o.evalDir, st.night);
		return oneLineText(`lab lane: decision due (the E3 week from ${st.start} has ended: keep concurrent or serial? Suggested: cli.ts decision add ${st.night} "E3 lab lane: keep concurrent or serial"); `);
	}
	if (st.phase !== "week") return "";
	const c = labLaneCheck(speedOf(o.status), st.baseline, o.mem);
	const tp = o.throughput ? `, throughput baseline ${o.throughput.base === null ? "unknown" : `${o.throughput.base.toFixed(1)} case runs/h`}, lab ${o.throughput.lab === null ? "unknown" : `${o.throughput.lab.toFixed(1)} cases/h`}` : "";
	const figures = labFigures(c) + tp;
	const started = o.started !== false;
	if (st.mode === "concurrent" && started && c.trip) {
		// Carried from the Task 10 review: the clause says what was WRITTEN (stepBackE3's own answer), never what was meant.
		if (stepBackE3(o.evalDir, c.reason, st.night, o.now)) return oneLineText(`lab lane: concurrent, stepped back to serial for the rest of the week (${c.reason}), ${figures}; `);
		return oneLineText(`lab lane: concurrent, a step back was due (${c.reason}) but experiments.json was not changed (already serial or unreadable), ${figures}; `);
	}
	const why = !started ? `${st.why}; not started tonight, not judged`
		: st.mode === "concurrent" && c.trip === null && c.mode === "serial" ? `${st.why}; ${c.reason} at the end, not judged` : st.why;
	return oneLineText(`lab lane: ${st.mode} (${why}), ${figures}; `);
}

/** The Mac's memory use (memPctFromPressure over /usr/bin/memory_pressure -Q; no sudo), or null when it cannot be read. */
export function readMemPct(): number | null {
	try { return memPctFromPressure(execFileSync("/usr/bin/memory_pressure", ["-Q"], { encoding: "utf8", timeout: 20_000 })); } catch { return null; }
}

// ---- E1: what the lab did tonight, and the weekly success measure (RSI R1 Task 12) ----------------------------------------

/** The lab child's counts from its stdout file (its LAST line, one JSON object from eval/lab.ts), or null. */
export function labCountsFromFile(file: string | undefined): { picked: number; written: number; valid: number; stopped?: string; off?: string } | null {
	if (!file) return null;
	try {
		const j = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").pop() ?? "");
		if (!j || !["picked", "written", "valid"].every((k) => Number.isSafeInteger(j[k]) && j[k] >= 0)) return null;
		return { picked: j.picked, written: j.written, valid: j.valid, ...(typeof j.stopped === "string" ? { stopped: oneLineText(j.stopped).slice(0, 80) } : {}), ...(typeof j.off === "string" ? { off: oneLineText(j.off).slice(0, 80) } : {}) };
	} catch { return null; }
}

/** The night's E1 clause (carried from the Task 11 review: when lab work is off, the LOG line says so). `off` = why lab work did
 *  not run tonight (E1 switched off included: "lab: off (e1 is off)"); else the lab child's counts, or how it ended without them
 *  (cut, failed). "" only when the lab child was never started and no reason was given (the driver always gives one). */
export function labNightClause(o: { off?: string; counts?: ReturnType<typeof labCountsFromFile>; rc?: string }): string {
	if (o.off) return oneLineText(`lab: off (${o.off}); `);
	const c = o.counts;
	if (c?.off) return oneLineText(`lab: off (${c.off}); `);
	if (c) return oneLineText(`lab: ${c.picked} failure${c.picked === 1 ? "" : "s"} read, ${c.written} candidate${c.written === 1 ? "" : "s"} written (${c.valid} valid)${c.stopped ? `, stopped (${c.stopped})` : ""}; `);
	if (o.rc) return oneLineText(`lab: ended without its counts (${o.rc === "cut" ? "cut at 07:20" : `exit ${o.rc}`}); `);
	return "";
}

/**
 * Mondays only (spec E1 "Measure"; Ruling T8a: computed on the Mac, never in the container): "Lab lessons: W written, F filed,
 * C confirmed; confirmed lab lessons now: <verdict counts>; ". W = candidates written in the 7 nights before `now` (eval/lab); F =
 * drafts by "lab" filed in those 7 days, C = how many of those F the owner confirmed (the nightly's drafts COPY, read by the
 * broker's own store); the second part counts every CURRENT confirmed entry that came from a lab draft by its newest trial verdict
 * (history.jsonl; "untested" when it has none). "" on other days, or when nothing was ever written or filed.
 */
export function labWeekClause(evalDir: string, now: Date, draftsCopy?: string, entriesCopy?: string): string {
	if (now.getDay() !== 1) return "";
	const from = now.getTime() - 7 * 24 * 3600_000;
	let written = 0;
	try { written = listCandidates(evalDir).filter((x) => { const [y, m, d] = x.night.split("-").map(Number); return new Date(y, m - 1, d).getTime() >= from - 24 * 3600_000; }).length; } catch { written = 0; }
	let drafts: any[] = [];
	if (draftsCopy && entriesCopy && fs.existsSync(draftsCopy) && fs.existsSync(entriesCopy)) {
		const scratch = fs.mkdtempSync(path.join(path.dirname(draftsCopy), ".labweek-mem-"));
		try {
			fs.chmodSync(scratch, 0o700);
			fs.copyFileSync(entriesCopy, path.join(scratch, "entries.jsonl"));
			fs.copyFileSync(draftsCopy, path.join(scratch, "drafts.jsonl"));
			drafts = createMemory(scratch, { now: () => now, scrub: (t) => t, planExists: () => true }).drafts();
		} catch { drafts = []; } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
	}
	const lab = drafts.filter((d) => d?.source?.by === "lab");
	const week = lab.filter((d) => Date.parse(d.at) >= from);
	const filed = week.length, confirmed = week.filter((d) => d.status === "confirmed").length;
	let tail = "";
	try {
		const labIds = new Set(lab.map((d) => d.id));
		const current = entriesCopy ? currentOf(loadMemoryCopy(entriesCopy)).filter((e) => typeof e.draft === "string" && labIds.has(e.draft)) : [];
		if (current.length) {
			const newest = new Map<string, { night: string; verdict: string }>();
			let hist = "";
			try { hist = fs.readFileSync(path.join(evalDir, "trials", "history.jsonl"), "utf8"); } catch { hist = ""; }
			for (const ln of hist.split("\n")) {
				try { const h = JSON.parse(ln); if (h && typeof h.id === "string" && typeof h.night === "string" && typeof h.verdict === "string" && (!newest.has(h.id) || h.night >= newest.get(h.id)!.night)) newest.set(h.id, { night: h.night, verdict: h.verdict }); } catch { /* a torn line */ }
			}
			const byWord = new Map<string, number>();
			for (const e of current) { const w = newest.get(e.id)?.verdict ?? "untested"; byWord.set(w, (byWord.get(w) ?? 0) + 1); }
			tail = `; confirmed lab lessons now: ${[...byWord].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w, n]) => `${n} ${w}`).join(", ")}`;
		}
	} catch { tail = ""; }
	if (!written && !lab.length) return "";
	return oneLineText(`Lab lessons: ${written} written, ${filed} filed, ${confirmed} confirmed${tail}; `);
}

/** Baseline case runs scored between two times (the result lines' `at`, open and sealed files of this model and epoch): the baseline
 *  lane's throughput numerator. Counts only. */
export function baselineRunsBetween(resultsDir: string, model: string, epoch: string, fromMs: number, toMs: number): number {
	let n = 0;
	const key = modelFileKey(model);
	for (const d of [resultsDir, path.join(resultsDir, "sealed")]) {
		let names: string[] = [];
		try { names = fs.readdirSync(d); } catch { continue; }
		for (const f of names) {
			const m = /^(.+)__([^_]+)__e(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
			if (!m || m[1] !== key || m[3] !== epoch) continue;
			for (const l of readResults(path.join(d, f))) { const t = Date.parse(l?.at); if (l?.aborted === undefined && typeof l?.pass === "boolean" && t >= fromMs && t <= toMs) n++; }
		}
	}
	return n;
}

// ---- bootstrap (Ruling 9: by hand, once) ---------------------------------------------------------------------------------

/** Place existing cases by the sealing rule, merge their labels, and write the first manifest dated the latest Monday. Returns the
 *  counts and the epoch written (null when a manifest for that Monday already exists). Seed cases and cases already placed are
 *  skipped; an existing label is never overwritten (the eval folder's own labels win). */
export function bootstrap(o: { evalDir: string; cases: string[]; labels: string[]; now: Date }): { placed: number; sealed: number; skipped: number; labels: number; epoch: string | null } {
	fs.mkdirSync(o.evalDir, { recursive: true, mode: 0o700 }); fs.chmodSync(o.evalDir, 0o700);
	const seedIds = new Set(loadCases(SEED_DIR).map((c) => c.id));
	const placedIds = new Set<string>();
	for (const dir of ["open", "sealed"]) {
		try { for (const f of fs.readdirSync(path.join(o.evalDir, "cases", dir))) if (f.endsWith(".json")) placedIds.add(f.slice(0, -5)); } catch { /* none yet */ }
	}
	const given = new Map<string, any>();
	for (const f of o.labels) for (const [id, l] of loadLabels(f)) given.set(id, l);
	const have = readLabels(o.evalDir);
	const res = { placed: 0, sealed: 0, skipped: 0, labels: 0, epoch: null as string | null };
	for (const dir of o.cases) {
		if (!fs.existsSync(dir)) throw new Error(`no cases folder ${dir}`);
		for (const c of loadCases(dir)) {
			if (seedIds.has(c.id) || placedIds.has(c.id)) { res.skipped++; continue; }
			// The sealing rule, once, from the case as it is written (Ruling E); a sealed case never moves to open.
			const sealed = isSealed(caseHash(c));
			saveCase(path.join(o.evalDir, "cases", sealed ? "sealed" : "open"), c);
			placedIds.add(c.id);
			res.placed++; if (sealed) res.sealed++;
			const l = given.get(c.id);
			if (l && !have.has(c.id)) { upsertLabel(o.evalDir, l); res.labels++; }
		}
	}
	// The first epoch starts at once: promoteEpoch writes only on a Monday at or after 01:00, so it is asked as of the latest
	// Monday 01:00 (the epoch it names). Hand-placed cases never went through the queue, so they are all in the manifest.
	const [y, m, d] = latestMonday(o.now).split("-").map(Number);
	if (!readEpoch(o.evalDir, latestMonday(o.now))) res.epoch = promoteEpoch(o.evalDir, new Date(y, m - 1, d, EPOCH_START_HOUR, 0, 0, 0));
	return res;
}

// ---- command line --------------------------------------------------------------------------------------------------------

/** The agent's GET /api/status body: from a file (the dry run's), else live with AGENT_API_TOKEN, else null (unreadable). */
async function readStatus(file: string | undefined): Promise<any> {
	if (file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
	if (!process.env.AGENT_API_TOKEN) return null;
	try {
		const r = await fetch(`${(process.env.AGENT_URL ?? "http://localhost:8470").replace(/\/+$/, "")}/api/status`, { headers: { authorization: `Bearer ${process.env.AGENT_API_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
		return r.ok ? await r.json() : null;
	} catch { return null; }
}

if (import.meta.main) {
	const [cmd, ...a] = process.argv.slice(2);
	const get = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
	const all = (k: string) => a.flatMap((x, i) => (x === k && a[i + 1] !== undefined ? [a[i + 1]] : []));
	const need = (k: string) => { const v = get(k); if (!v) { say(`nightly.ts ${cmd}: missing ${k}`); process.exit(64); } return v; };
	const evalDir = get("--eval-dir") ?? path.join(os.homedir(), ".local", "share", "vmh000-xcpng", "eval");
	const now = new Date(Number(get("--now")) || Date.now());
	try {
		if (cmd === "promote") {
			const e = promoteEpoch(evalDir, now);
			console.log(e ? `promote: epoch ${e}` : "promote: none");
		} else if (cmd === "intake") {
			let clef: ClefClient | undefined;
			if (a.includes("--clef")) clef = clefFromEnv();
			// Packets only with a complete site environment (packet.ts refuses a thin one; intake then counts no_packet per case).
			let site: any;
			if (process.env.SITE_HOST_NAME) {
				const { siteFromEnv, requireSite } = await import("./packet.ts");
				try { site = siteFromEnv(); requireSite(site); } catch (e: any) { site = undefined; say(`intake: no packets (${String(e?.message ?? e).slice(0, 120)})`); }
			}
			const r: IntakeResult = await intake({ evalDir, storeCopy: need("--store"), worldDir: need("--world"), explanations: need("--explanations"), memoryCopy: need("--memory"), clef, site, now });
			console.log(JSON.stringify(r));
		} else if (cmd === "mem") {
			const m = readMemPct();
			console.log(m === null ? "unknown" : String(m));
		} else if (cmd === "lab-start") {
			let logText = "";
			try { logText = fs.readFileSync(need("--log-file"), "utf8"); } catch { logText = ""; }
			const st = labStart({ evalDir, night: need("--night"), logText, status: await readStatus(get("--status-file")), mem: memArg(get("--mem")), note: say });
			const file = need("--state");
			fs.writeFileSync(file, JSON.stringify(st) + "\n", { mode: 0o600 });
			say(`lab lane: ${st.mode} (${st.why})`);
			console.log(st.mode);
		} else if (cmd === "lab-end") {
			let st: LabStartState;
			try { st = JSON.parse(fs.readFileSync(need("--state"), "utf8")); } catch { say("lab-end: no lab-start state; no lab-lane clause"); process.exit(0); }
			// RSI R1 Task 12 (carried from the Task 10 review): the throughput of both lanes, cases per hour.
			const perHour = (n: number | null, s: number) => (n === null || !(s > 0) ? null : n / (s / 3600));
			const baseS = Number(get("--base-s")), baseFrom = Number(get("--base-from")), labS = Number(get("--lab-s"));
			const base = get("--results") && get("--model") && baseS > 0 && baseFrom > 0
				? perHour(baselineRunsBetween(get("--results")!, get("--model")!, activeEpoch(evalDir, now), baseFrom, baseFrom + baseS * 1000), baseS) : null;
			const lc = labCountsFromFile(get("--lab-out"));
			const labTp = lc && labS > 0 ? perHour(lc.picked, labS) : null;
			console.log(labEnd({ evalDir, state: st!, status: await readStatus(get("--status-file")), mem: memArg(get("--mem")), now, started: get("--started") !== "no", throughput: { base, lab: labTp } }));
		} else if (cmd === "line") {
			const runArg = need("--run-exit");
			const run: LineInput["run"] = runArg === "skipped-late" || runArg === "skipped-short" || runArg === "skipped-off-window" || runArg === "dryrun" ? runArg : Number.isInteger(Number(runArg)) ? Number(runArg) : 1;
			let intakeIn: LineInput["intake"] = { failed: "no result" };
			const failed = get("--intake-failed"), file = get("--intake");
			if (failed) intakeIn = { failed };
			else if (file) {
				try { const j = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").pop() ?? ""); intakeIn = typeof j?.added === "number" ? { added: j.added } : { failed: "unreadable result" }; }
				catch { intakeIn = { failed: "unreadable result" }; }
			}
			const status = await readStatus(get("--status-file"));
			// RSI R1 Task 4: the trial step's counts (or why it failed); neither flag = the step did not run (no clause).
			const tf = get("--trials-failed"), tfile = get("--trials");
			const trials: LineInput["trials"] = tf ? { failed: tf } : tfile ? trialsFromFile(tfile) : null;
			// RSI R1 Task 10 (E3): lab-end's clause, from the file the driver saved it in (absent or empty: no clause).
			let labClause = "";
			const lf = get("--lab-clause-file");
			if (lf) {
				try { labClause = oneLineText(fs.readFileSync(lf, "utf8").trim()).slice(0, 400).replace(/;\s*$/, ""); if (labClause) labClause += "; "; } catch { labClause = ""; }
			}
			const inp = gatherLine({ evalDir, resultsDir: need("--results"), model: need("--model"), pv: get("--pv") || undefined, startedMs: Number(need("--started")), now, run, intake: intakeIn, status, trials });
			// RSI R1 Task 12 (E1): what the lab did tonight, and the Monday success measure.
			const labNight = labNightClause({ off: get("--lab-off") ? oneLineText(get("--lab-off")!).slice(0, 120) : undefined, counts: labCountsFromFile(get("--lab-out")), rc: get("--lab-rc") });
			const labWeek = labWeekClause(evalDir, now, get("--drafts"), get("--entries"));
			console.log(formatLine({ ...inp, labClause, labNight, labWeek }));
		} else if (cmd === "bootstrap") {
			const cases = all("--cases");
			if (!cases.length) { say("nightly.ts bootstrap: give at least one --cases <dir>"); process.exit(64); }
			const r = bootstrap({ evalDir, cases, labels: all("--labels"), now });
			console.log(`bootstrap: placed ${r.placed} (sealed ${r.sealed}), skipped ${r.skipped}, labels merged ${r.labels}, ${r.epoch ? `first epoch ${r.epoch} written` : "epoch manifest already in force (none written)"}`);
		} else {
			say("usage: node agent/eval/nightly.ts promote|intake|line|lab-start|lab-end|mem|bootstrap ... (see the header)");
			process.exit(64);
		}
	} catch (e: any) { say(`nightly.ts ${cmd}: failed: ${String(e?.message ?? e).slice(0, 200)}`); process.exit(1); }
}
