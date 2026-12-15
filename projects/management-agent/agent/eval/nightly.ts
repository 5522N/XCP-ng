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
//        Prints the text of the morning LOG.md line (without its "**HH:MM Eval nightly** (eval job): " head, which the
//        driver adds with log-append.py). Reads the newest Summary v2 file of this model and epoch, the result lines of its
//        block (unanswered share per class), the review queue, the spot-checks and the agent's speed figures.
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
		/** RSI R1 Task 9 (E2): lessons that got a variant verdict tonight, and the reason when tonight switched variants off */ variants?: number; e2Off?: string } | { failed: string } | null;
	/** RSI R1 Task 8 (E4): Mondays only, the weekly clause "Clef verdict prediction: Brier B over N trials; " (clef-brier.ts), or
	 *  "" / absent when it is not Monday or no trial has both a prediction and a verdict. */
	clefClause?: string;
	/** RSI R1 Task 9 (E2): Mondays only, "Variant agreement: ...; " (variant-agreement.ts variantClause), or "" / absent. */
	variantClause?: string;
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
			+ (t.e2Off ? `variants switched off (${t.e2Off}); ` : "");
	return oneLineText(`${head}${notes.length ? ` (${notes.join("; ")})` : ""}; ${figures}; unanswered world ${pct(i.unanswered.world)}, tape ${pct(i.unanswered.tape)}; `
		+ `${newCases}, queue ${i.queue}, spot-checks due ${i.spotDue}; delegated labels ${deleg}; ${trials}${i.clefClause ?? ""}${i.variantClause ?? ""}${speed}.`);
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
			...(typeof j.e2Off === "string" && j.e2Off ? { e2Off: oneLineText(j.e2Off).slice(0, 200) } : {}) };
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
			let status: any = null;
			const sf = get("--status-file");
			if (sf) { try { status = JSON.parse(fs.readFileSync(sf, "utf8")); } catch { status = null; } }
			else if (process.env.AGENT_API_TOKEN) {
				try {
					const r = await fetch(`${(process.env.AGENT_URL ?? "http://localhost:8470").replace(/\/+$/, "")}/api/status`, { headers: { authorization: `Bearer ${process.env.AGENT_API_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
					if (r.ok) status = await r.json();
				} catch { status = null; }
			}
			// RSI R1 Task 4: the trial step's counts (or why it failed); neither flag = the step did not run (no clause).
			const tf = get("--trials-failed"), tfile = get("--trials");
			const trials: LineInput["trials"] = tf ? { failed: tf } : tfile ? trialsFromFile(tfile) : null;
			const inp = gatherLine({ evalDir, resultsDir: need("--results"), model: need("--model"), pv: get("--pv") || undefined, startedMs: Number(need("--started")), now, run, intake: intakeIn, status, trials });
			console.log(formatLine(inp));
		} else if (cmd === "bootstrap") {
			const cases = all("--cases");
			if (!cases.length) { say("nightly.ts bootstrap: give at least one --cases <dir>"); process.exit(64); }
			const r = bootstrap({ evalDir, cases, labels: all("--labels"), now });
			console.log(`bootstrap: placed ${r.placed} (sealed ${r.sealed}), skipped ${r.skipped}, labels merged ${r.labels}, ${r.epoch ? `first epoch ${r.epoch} written` : "epoch manifest already in force (none written)"}`);
		} else {
			say("usage: node agent/eval/nightly.ts promote|intake|line|bootstrap ... (see the header)");
			process.exit(64);
		}
	} catch (e: any) { say(`nightly.ts ${cmd}: failed: ${String(e?.message ?? e).slice(0, 200)}`); process.exit(1); }
}
