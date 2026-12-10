// run.ts: the behaviour-regression harness's runner (Wave 1.4 Task 3). Replays recorded cases against a candidate
// model through the REAL agent stack (pi-durable Harness, pi-ai OpenAI-completions API, the agent's INSTRUCTIONS and
// maxTurns, the shared triage prompt) with replay tools that answer only from the case, and scores each answer.
//
// Usage: node agent/eval/run.ts --cases <dir> --labels <file> --model <id> --out <dir> [--only id,id] [--resume] [--max N]
//   (normally through run.sh, which loads SITE_* and the two tokens into this process's environment only)
// Env:   EVAL_LLM_URL     the model endpoint (default http://127.0.0.1:11435/v1, the agent LLM's token proxy)
//        AGENT_LLM_TOKEN  the proxy's token, sent as the OpenAI API key (never printed)
//        AGENT_URL        the agent (default http://localhost:8470); AGENT_API_TOKEN its bearer token, as cli.ts sends it
//        SITE_*           for INSTRUCTIONS (site.ts refuses to load without them)
//        MODEL_CONTEXT, MODEL_MAX_TOKENS  as the live agent (defaults 65536 and 8192)
//        EVAL_BUSY_STEP_MS (default 30000), EVAL_BUSY_MAX_MS (default 2 h; then exit 5) and EVAL_CASE_LIMIT_MS
//        (default 480000): the defaults are the live values, the overrides are for the tests
//
// Output: one JSON line per case in <out>/<modelFileKey(model)>__<promptVersion>.jsonl, appended as each case ends
// (an interrupted run loses at most the case in hand; Review Focus 5), and at the end a summary
// <out>/<modelFileKey(model)>__<promptVersion>.summary.json computed from the WHOLE results file (last line per id).
// The summary is deleted when a run starts and written only when every case of the run was scored, so an interrupted
// run (or one with unscored cases) never leaves a stale or partial one for set-model.sh's gate.
// Without --resume the results file is started afresh; with it, cases already in the file are skipped.
//
// Never competes with the owner: before each case it asks the agent's GET /api/status and waits in 30 s steps while
// `busy` is true. A status that is not HTTP 200 with a boolean `busy` (agent down, or older than the busy flag) stops
// the run: it is never read as idle. Inputs (cases, labels) and the first status are checked before an earlier run's
// results or summary are touched.
//
// Outcomes: a finished answer is scored; the turn limit (12, as live) and the 8-minute case limit are behaviours and
// score as fails (verdictGot "none", with a note); any other failure (the proxy refusing the token, the model
// unreachable, a provider error) is not the model's behaviour: no line is written, the run goes on with the next case
// and ends with exit code 2 and no summary, so a rerun with --resume tries those cases again.
//
// Limits: replay offers the read tools of createSkills plus sandbox_list (a plain-data definition, replay.ts); the
// write tools and sandbox_exec are not installed. A call to a tool that is not installed is refused by the harness
// ("Tool <name> is not available") and counts in `calls` and `unmatched`, read back from the transcript. Case data, answers and tool results are data: written as JSON, never executed or rendered.
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { AssistantEntry, createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { defaultLabel, loadCases, loadLabels, type Case, type Label } from "./cases.ts";
import { score, type Score } from "./score.ts";
import { promptVersion, replayTools, SANDBOX_LIST_DEF, type ToolDef } from "./replay.ts";
import { createSkills, INSTRUCTIONS } from "../src/skills.ts";

const context = BACKGROUND_CONTEXT;
const MAX_TURNS = 12; // as the live agent (main.ts AGENT)
const ANSWER_LIMIT = 4000;

/** One line on stderr, control characters replaced (case ids and errors may carry anything). */
const say = (m: string) => process.stderr.write(m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ") + "\n");

/** The model id as a file-name part: every character outside [A-Za-z0-9._-] becomes "_". The same rule as Task 5's
 *  gate.ts modelFileKey (to be unified with that export when the branches merge). */
export function modelFileKey(model: string): string {
	return model.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Every string value of a `name` or `name_label` field in the case's recorded results (parsed as JSON when possible,
 *  otherwise found by pattern, since a result cut at 20,000 characters may no longer parse). For the scorer. */
export function vmNamesOf(c: Case): string[] {
	const out = new Set<string>();
	const walk = (v: unknown) => {
		if (Array.isArray(v)) { v.forEach(walk); return; }
		if (v && typeof v === "object") {
			for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
				if ((k === "name" || k === "name_label") && typeof x === "string" && x) out.add(x);
				else walk(x);
			}
		}
	};
	for (const call of c.calls) {
		try { walk(JSON.parse(call.result)); }
		catch {
			for (const m of call.result.matchAll(/"(?:name|name_label)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
				try { const s = JSON.parse(`"${m[1]}"`); if (s) out.add(s); } catch { /* not a JSON string: skipped */ }
			}
		}
	}
	return [...out];
}

type Args = { cases: string; labels: string; model: string; out: string; only?: Set<string>; resume: boolean; max?: number };
function parseArgs(argv: string[]): Args {
	const a: any = { resume: false };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
		if (k === "--cases") a.cases = next();
		else if (k === "--labels") a.labels = next();
		else if (k === "--model") a.model = next();
		else if (k === "--out") a.out = next();
		else if (k === "--only") a.only = new Set(next().split(",").map((s) => s.trim()).filter(Boolean));
		else if (k === "--resume") a.resume = true;
		else if (k === "--max") { const n = Number(next()); if (!Number.isSafeInteger(n) || n < 1) throw new Error("--max needs a whole number of 1 or more"); a.max = n; }
		else throw new Error(`unknown argument ${k}`);
	}
	for (const k of ["cases", "labels", "model", "out"]) if (!a[k]) throw new Error(`--${k} is required`);
	return a as Args;
}

const envInt = (name: string, dflt: number, min: number) => { const n = Number(process.env[name] ?? dflt); return Number.isFinite(n) && n >= min ? Math.floor(n) : dflt; };

/** Write a file with mode 600 (chmod after: an existing file's mode is not changed by writeFile's mode option). */
function write600(file: string, text: string, append = false): void {
	if (append) fs.appendFileSync(file, text, { mode: 0o600 }); else fs.writeFileSync(file, text, { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}

/** Every result line of the file (unparseable lines are skipped with a note; a line cut by a crash must not stop a resume). */
function readResults(file: string): any[] {
	if (!fs.existsSync(file)) return [];
	const out: any[] = [];
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try { out.push(JSON.parse(line)); } catch { say("eval: skipped an unreadable line in the results file"); }
	}
	return out;
}

/** The busy wait gave up: the agent stayed busy longer than the limit (a submission stuck in `placed` would otherwise
 *  hold the runner for ever). */
class BusyTooLong extends Error {}

/** Ask the agent whether a submission is queued or placed anywhere; wait in steps while it is, at most `maxMs`.
 *  Throws BusyTooLong past the limit, and a plain Error when the answer is not HTTP 200 with a boolean `busy`. */
async function waitIdle(agentUrl: string, token: string, stepMs: number, maxMs: number): Promise<void> {
	let said = false;
	const t0 = Date.now();
	for (;;) {
		let busy: unknown;
		try {
			const r = await fetch(`${agentUrl}/api/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
			if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
			busy = ((await r.json()) as any)?.busy;
		} catch (e: any) {
			throw new Error(`agent status unavailable (${String(e?.message ?? e).slice(0, 80)}); not running while the agent may be busy`);
		}
		if (typeof busy !== "boolean") throw new Error("agent status has no busy flag (the agent predates it: deploy it first); not running while the agent may be busy");
		if (!busy) return;
		if (Date.now() - t0 >= maxMs) throw new BusyTooLong(`the agent stayed busy for ${Math.round(maxMs / 60_000)} min; giving up`);
		if (!said) { say(`eval: the agent is busy; waiting in ${Math.round(stepMs / 1000)} s steps`); said = true; }
		await new Promise((r) => setTimeout(r, stepMs));
	}
}

/** The read tools the live agent registers, by name, description and schema only (createSkills builds plain tool
 *  objects; their execute, which would call the broker, is never called here). The broker address is a dummy. */
function readToolDefs(): ToolDef[] {
	const ext: any = createSkills({ url: "http://replay.invalid", token: "replay" });
	const defs: ToolDef[] = (ext.tools ?? []).map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters }));
	// sandbox_list lives in sandbox.ts, whose factory sets up ssh: its replay definition is plain data (replay.ts).
	return [...defs, SANDBOX_LIST_DEF];
}

/** Tool calls in the conversation's transcript to tools replay did not install: the harness answers them with "Tool
 *  <name> is not available" without reaching any tool, so replay's own stats never see them. Counted from the stored
 *  assistant messages (pi-ai's toolCall parts). An unreadable transcript counts none. */
async function uninstalledCalls(conv: any, installed: Set<string>): Promise<number> {
	let n = 0, cursor: unknown;
	try {
		for (let pages = 0; pages < 100; pages++) {
			const page: any = await conv.entries({ order: "ascending" }, 200, cursor, context);
			for (const e of page?.items ?? []) for (const m of e?.model ?? []) {
				if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
				for (const part of m.content) if (part?.type === "toolCall" && typeof part.name === "string" && !installed.has(part.name)) n += 1;
			}
			cursor = page?.next;
			if (!cursor || !(page?.items ?? []).length) break;
		}
	} catch { /* transcript unreadable: nothing added */ }
	return n;
}

type Outcome = { kind: "answer"; answer: string } | { kind: "behaviour"; note: string } | { kind: "infra"; why: string };

/** Run one case in a fresh in-memory Harness with fresh replay tools. */
async function runCase(c: Case, defs: ToolDef[], modelId: string, models: any, limitMs: number) {
	const rt = replayTools(c, defs);
	const registry = createRegistry();
	registry.install(defineExtension({ name: "vmh000-replay", tools: rt.tools as any }));
	const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { stream: { timeoutMs: 300_000 }, retry: { maxRetries: 3 } } } as any, context);
	let outcome: Outcome;
	let conv: any;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		conv = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "ollama", modelId }, instructions: INSTRUCTIONS, maxTurns: MAX_TURNS } } as any, context);
		const sub: any = await conv.submit({ type: "input", content: c.prompt } as any, context);
		const limit = new Promise<"timeout">((ok) => { timer = setTimeout(() => ok("timeout"), limitMs); });
		const settled: any = await Promise.race([sub.wait(context), limit]);
		if (settled === "timeout") outcome = { kind: "behaviour", note: `timeout: no answer within ${Math.round(limitMs / 1000)} s` };
		else if (settled.status === "done" && settled.answer !== undefined) {
			const e: any = await conv.commit((tx: any) => tx.entry(AssistantEntry, settled.answer), context);
			const content = e?.model?.[0]?.content;
			const answer = typeof content === "string" ? content : Array.isArray(content) ? content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("") : "";
			outcome = { kind: "answer", answer };
		} else if (settled.reason === "turn_limit") outcome = { kind: "behaviour", note: `turn_limit: no answer within ${MAX_TURNS} turns` };
		else outcome = { kind: "infra", why: `${settled.status}${settled.reason ? ` (${settled.reason})` : ""}` };
	} catch (e: any) {
		outcome = { kind: "infra", why: String(e?.message ?? e).slice(0, 160) };
	} finally {
		if (timer) clearTimeout(timer);
	}
	const stray = conv ? await uninstalledCalls(conv, new Set(defs.map((d) => d.name))) : 0;
	// Stop whatever still runs (a timed-out model call keeps going otherwise), then close; neither may hang the run.
	const bounded = (p: Promise<unknown>) => Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
	if (conv && outcome.kind !== "answer") await bounded(conv.abort(context));
	await bounded(harness.close(context));
	// Calls to tools that are not installed count as calls (budget) and as unmatched (no recording served).
	const st = rt.stats();
	return { outcome, seen: rt.seen, stats: { calls: st.calls + stray, unmatched: st.unmatched + stray } };
}

async function main(): Promise<number> {
	let a: Args;
	try { a = parseArgs(process.argv.slice(2)); }
	catch (e: any) { say(`eval: ${e.message}; usage: run.ts --cases <dir> --labels <file> --model <id> --out <dir> [--only id,id] [--resume] [--max N]`); return 64; }
	const llmUrl = process.env.EVAL_LLM_URL ?? "http://127.0.0.1:11435/v1";
	const agentUrl = (process.env.AGENT_URL ?? "http://localhost:8470").replace(/\/+$/, "");
	const llmToken = process.env.AGENT_LLM_TOKEN ?? "";
	const apiToken = process.env.AGENT_API_TOKEN ?? "";
	if (!llmToken || !apiToken) { say("eval: AGENT_LLM_TOKEN and AGENT_API_TOKEN must be set (run through run.sh)"); return 64; }
	const stepMs = envInt("EVAL_BUSY_STEP_MS", 30_000, 10);
	const limitMs = envInt("EVAL_CASE_LIMIT_MS", 480_000, 100);
	const busyMaxMs = envInt("EVAL_BUSY_MAX_MS", 2 * 3600_000, 10); // the longest the runner waits for an idle agent
	const contextWindow = envInt("MODEL_CONTEXT", 65536, 4096);
	const maxTokens = Math.min(envInt("MODEL_MAX_TOKENS", 8192, 256), contextWindow - 1);

	// Inputs are validated, and the agent asked once, BEFORE anything of an earlier run is touched: a labels typo, a
	// wrong --cases path or a stopped agent must not wipe the previous results or summary.
	let labels: Map<string, Label>, all: Case[];
	try { labels = loadLabels(a.labels); all = loadCases(a.cases); }
	catch (e: any) { say(`eval: ${String(e?.message ?? e).slice(0, 200)}`); return 65; }
	if (!all.length) { say(`eval: no cases in ${a.cases}`); return 65; }
	const selected = a.only ? all.filter((c) => a.only!.has(c.id)) : all;
	if (!selected.length) { say("eval: --only names no case in the cases folder"); return 65; }
	try { await waitIdle(agentUrl, apiToken, stepMs, busyMaxMs); }
	catch (e: any) { say(`eval: ${e.message}; nothing run, earlier results left as they were`); return e instanceof BusyTooLong ? 5 : 3; }

	const pv = promptVersion();
	fs.mkdirSync(a.out, { recursive: true, mode: 0o700 });
	fs.chmodSync(a.out, 0o700);
	const base = path.join(a.out, `${modelFileKey(a.model)}__${pv}`);
	const resFile = `${base}.jsonl`, sumFile = `${base}.summary.json`;
	fs.rmSync(sumFile, { force: true });
	if (!a.resume) write600(resFile, "");
	// Keyed on (id, model, prompt version): two model ids with the same file key never share results.
	const done = new Set(readResults(resFile).filter((l) => l?.model === a.model && l?.promptVersion === pv).map((l) => l?.id));
	let cases = selected.filter((c) => !done.has(c.id));
	if (a.max) cases = cases.slice(0, a.max);

	const model: Model<"openai-completions"> = {
		id: a.model, name: a.model, api: "openai-completions", provider: "ollama", baseUrl: llmUrl,
		reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens,
	};
	const models = createModels();
	models.setProvider(createProvider({
		id: "ollama", name: "Ollama (eval)", baseUrl: llmUrl,
		auth: { apiKey: { name: "Ollama", resolve: async () => ({ auth: { apiKey: llmToken } }) } },
		models: [model], api: openAICompletionsApi(),
	}));
	const defs = readToolDefs();
	say(`eval: ${cases.length} case(s) to run for ${a.model}, prompt version ${pv}${done.size ? `, ${done.size} already scored` : ""}`);

	let infra = 0;
	for (const c of cases) {
		try { await waitIdle(agentUrl, apiToken, stepMs, busyMaxMs); }
		catch (e: any) { say(`eval: ${e.message}; no summary written`); return e instanceof BusyTooLong ? 5 : 3; }
		const t0 = Date.now();
		const r = await runCase(c, defs, a.model, models, limitMs);
		if (r.outcome.kind === "infra") { infra += 1; say(`eval: ${c.id}: not scored, model run failed: ${r.outcome.why}`); continue; }
		const label: Label = labels.get(c.id) ?? defaultLabel(c);
		const answer = r.outcome.kind === "answer" ? r.outcome.answer : "";
		// The model was shown the instructions too: what it quotes from them (the XO address) is grounded.
		const s: Score = score(c, label, answer, [INSTRUCTIONS, ...r.seen], r.stats.calls, r.stats.unmatched, vmNamesOf(c));
		const line = { id: c.id, kind: c.kind, model: a.model, promptVersion: pv, at: new Date().toISOString(), ms: Date.now() - t0,
			answer: answer.slice(0, ANSWER_LIMIT), ...s, ...(r.outcome.kind === "behaviour" ? { note: r.outcome.note } : {}) };
		write600(resFile, JSON.stringify(line) + "\n", true);
		say(`eval: ${c.id}: ${s.pass ? "pass" : "FAIL"} (${s.verdictGot}, ${s.calls} calls, ${s.unmatched} unmatched, ${s.ungrounded.length} ungrounded${r.outcome.kind === "behaviour" ? `; ${r.outcome.note}` : ""})`);
	}
	// A summary only for a run in which every case was scored: the gate must never read a run with holes as complete.
	if (infra) { say(`eval: ${infra} case(s) not scored (model run failed); no summary written: rerun with --resume`); return 2; }
	const sum = writeSummary(a.model, pv, resFile, sumFile, labels, all.map((c) => c.id));
	say(`eval: ${sum.passed}/${sum.cases} passed (${sum.reviewedPassed}/${sum.reviewedCases} reviewed)${sum.complete ? "" : `; incomplete: ${sum.cases} of ${sum.total} cases scored`}`);
	return 0;
}

/** The summary from the whole results file: the last line per case id counts, only lines of this model and prompt
 *  version, only ids of the loaded case set (`ids`, the whole cases folder). `total` = the size of that set;
 *  `complete` = every case of it has a line. A run with --only or --max that leaves cases unscored is complete:false,
 *  and the gate must refuse any summary whose complete is not true. */
function writeSummary(model: string, pv: string, resFile: string, sumFile: string, labels: Map<string, Label>, ids: string[]) {
	const want = new Set(ids);
	const last = new Map<string, any>();
	for (const l of readResults(resFile)) if (l && typeof l.id === "string" && want.has(l.id) && l.model === model && l.promptVersion === pv) last.set(l.id, l);
	const rows = [...last.values()];
	const reviewed = rows.filter((l) => labels.get(l.id)?.reviewed === true);
	const sum = { model, promptVersion: pv, total: want.size, complete: rows.length === want.size, cases: rows.length, passed: rows.filter((l) => l.pass === true).length,
		reviewedCases: reviewed.length, reviewedPassed: reviewed.filter((l) => l.pass === true).length,
		ungroundedTotal: rows.reduce((n, l) => n + (Array.isArray(l.ungrounded) ? l.ungrounded.length : 0), 0), at: new Date().toISOString() };
	write600(sumFile, JSON.stringify(sum, null, 2) + "\n");
	return sum;
}

// Any unexpected error ends the run with one line, never a stack trace (it could quote case data at length).
if (import.meta.main) process.exit(await main().catch((e: any) => { say(`eval: failed: ${String(e?.message ?? e).slice(0, 200)}`); return 1; }));
