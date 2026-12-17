// main.ts: the vmh000 management agent (PLAN.md phases 3-4; the web UI's routes are in ui.ts). Runs in the Docker container "vmh000-agent".
//
// One Node process that:
//   - opens a pi-durable Harness on SQLite in the named volume (/data/agent.sqlite) and calls resume(),
//     so any run or tool call a crash or `docker kill` cut off continues (replay-safe tools rerun);
//   - drives the dedicated local LLM (Ollama on the Mac, OLLAMA_URL) through pi-ai's OpenAI-completions API;
//   - offers the model the read-only skills in skills.ts, which call the broker (BROKER_URL);
//   - serves a small HTTP API (port 8470) for the CLI, the web console (routes in ui.ts) and the MCP endpoint (mcp.ts).
//
// Secrets: two files mounted by Docker Compose from the Mac's Keychain at `up.sh` time:
//   /run/secrets/broker_token     the broker's bearer token (the agent's only way to reach vmh000)
//   /run/secrets/agent_api_token  the token callers of this API must present
// Neither is ever logged, returned or given to the model; both are registered for scrubbing.
//
// API: who may call what (the request listener at the end of this file applies it; ui.ts and mcp.ts hold their routes).
//   No credentials: GET /healthz (Docker's healthcheck; no data), and the console routes that decide their own access
//     in ui.ts handle(): the login page and static files, the login-code swap, logout, the client-error report
//     (needs a session) and POST /api/ui/login-code (bearer only).
//   Bearer token ("Authorization: Bearer <agent_api_token>") OR a console session cookie; a cookie-authenticated
//   request that is not a GET must also carry the console's CSRF header (ui.ts csrfOk):
//     GET  /api/status                                  model, phase, conversations
//     GET  /api/conversations                           names → ids
//     POST /api/conversations/<name>/messages           {"text", "request_id"?, "wait_s"?} → submission (+ state, entry once placed)
//     GET  /api/conversations/<name>/requests/<request_id>   one send by its request id: {state, entry?} (ui.ts, send-request.ts)
//     GET  /api/submissions/<id>?wait_s=N               status, and the answer once done
//     GET  /api/conversations/<name>/entries?after=ID&limit=N   simplified transcript (oldest first)
//     POST /api/explain {"key", "again"?}  GET /api/explain?since=  GET /api/explain/<key>  POST /api/explain/<key>/rate|ask|lesson
//                                                        "Explain this" (roadmap 3.6, explain-wire.ts): keys only, never item text
//     and the console's routes in ui.ts handleAuthed(): /api/watch, /api/approvals (list, and deny: since roadmap 3.2 stage 2
//     approving is on the broker's page only), /api/view/<what>, /api/vms/<vm>/contain|release, /api/inventory/refresh
//     (phase 9), /api/passkeys (read only), /api/conversations/<name>/stream (event stream).
//   Bearer token only (a console session is refused): POST /mcp, the MCP endpoint for Claude Code (mcp.ts; no approve).
// Conversation names: lower-case letters, digits and dashes. "ops" is the root conversation.
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { AgentDoc, AssistantEntry, createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createMemoryTools, createSkills, INSTRUCTIONS } from "./skills.ts";
// Roadmap 3.3 (incident memory): the citations of a report's triage answer (pure module).
import { citations, memoryFacts, type Citation } from "./memory-view.ts";
// Roadmap 3.3 Task 5: the memory's computed figures (fix checks, obsolete list, contradiction flags) and grounded drafts.
import { alertOf, draftKeysAt, entryInsights, fileFixHoldSuggestions, fixHoldWithBatch, fixHoldWords, PLAN_READS_ALL_MAX, readPlanFacts, type InsightAlert, type PlanFact } from "./memory-insight.ts";
import { triagePrompt, type TriageAlert } from "./triage-prompt.ts";
import { INCIDENT_N_MAX, INCIDENT_PREFIX, incidentKey, incidentName, TRIAGE_CONTEXT_MAX, triageContext, unavailableContext } from "./triage-context.ts";
import { checkOpen, LATE_LINE, laneField, mergeOnDisk, nextBatch, parseOpen, stampOpen, type Lane, type OpenRecord, type TriageCursor } from "./triage-open.ts";
import { compactionLine, resolveCompaction } from "./compaction.ts";
import { Approval, createWrites, DECISION_KEY } from "./writes.ts";
// Roadmap 3.2: wakes parked tool calls whose plan the owner decided on the broker's own page (no console relay then).
import { createApprovalWatch, createOnce, POLL_MS as APPROVAL_POLL_MS } from "./approval-watch.ts";
import { createDuties, Feed, notifyBody } from "./duties.ts";
import { Ledger, recurringForMcp, recurringSection, triageTakes } from "./ledger.ts";
import { createMcp } from "./mcp.ts";
import { createSandboxTools } from "./sandbox.ts";
import { brokerGet, brokerPost, openWindowFor } from "./skills.ts";
import { printableLines, registerOwnSecret, scrubAll, scrubJson, scrubShapes } from "./scrub.ts";
import { createUi, runsAfterApproval, startApprovedHarnessPlans, startHarnessPlan } from "./ui.ts";
import { speedView } from "./speed.ts";
// Atlas Task 18: the POST's reply carries the send's own state and entry (pi-durable's submission record).
import { submittedView } from "./send-request.ts";
import { pruneWorld, startWorldRecord, WORLD_DIR, worldFailureCount, type WorldAlertInput } from "./world.ts";
import { createConversationClassifier, createScheduler, runBackground, setSharedScheduler } from "./scheduler.ts";
import { createDigests, digestLine, digestMode, ollamaDigestModel } from "./digest-wire.ts";
import { LiveDoc, ProviderDoc } from "@earendil-works/pi-durable";
import { ARCHIVE_PROTECTED, AUTO_ARCHIVE_DAYS, applyArchive, askRefusal, autoArchiveCandidates, conversationList, incidentKeyOfName, lastActivity, lastCompaction, parseArchiveRequest, statusNames, type ArchiveMap } from "./archive.ts";
import { loadState as loadIncidents, recoveryDue, saveState as saveIncidents, type State as IncidentsState } from "./incidents.ts";
import { emptyReports, loadReports, saveReports, type Report } from "./reports.ts";
import { causeLines, createReportsRunner, feedSince, loadSide, MAC_CLOSE_TEXT, pickAsk, releasedKeys, rewindTriage, reportsLine, reportsLive, reportsMode, reportsTick, saveSide, selectForTriageWithReports, vmNamesFrom, type PendingContradiction, type Side } from "./reports-wire.ts";
import { freshReadHealth, incidentMode, incidentsLine, incidentStep, incidentsSummary, incidentsView, nextPassed, noteReads, parseRecoveryIds, recoveryMayTake, runRecovery, withRecoveryId, type ReadHealth } from "./incidents-wire.ts";
// Roadmap 3.6 (Explain this): the engine (resolve a key, build the prompt, queue, keep the answer); the pure parts in explain.ts.
import { createExplainEngine, EXPLAIN_MAX_TURNS, EXPLAIN_OWNER, ExplainError, isExplainName, type ExplainEngine } from "./explain-wire.ts";
import { IDLE_COMPACT_DEFAULTS, contextTokens, idleCompactEnabled, idleCompactLine, isIdleCompactName, resolveIdleCompact, startIdleCompactor, withTimeLimit, type IdleListing } from "./compactor.ts";

const context = BACKGROUND_CONTEXT;
const env = (k: string, d: string) => process.env[k] ?? d;
const OLLAMA_URL = env("OLLAMA_URL", "http://host.docker.internal:11435/v1");
// The model and its limits are configuration (model.conf on the Mac → up.sh → compose.yaml), never code: change
// them with `zsh set-model.sh <model>`. No built-in default, so a missing value stops the agent loudly at start.
const MODEL_ID = process.env.MODEL_ID ?? "";
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)?(:[A-Za-z0-9._-]+)?$/.test(MODEL_ID))
	throw new Error(`MODEL_ID is missing or not an Ollama model name (set by up.sh from model.conf): "${MODEL_ID}"`);
/** A whole number from the environment within [lo, hi], else the default `d` (same bounds as model.sh). */
const envInt = (k: string, d: number, lo: number, hi: number) => {
	const n = Number(process.env[k] ?? d);
	if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${k} must be a whole number from ${lo} to ${hi}: "${process.env[k]}"`);
	return n;
};
const MODEL_CONTEXT = envInt("MODEL_CONTEXT", 65536, 4096, 1_048_576);
const MODEL_MAX_TOKENS = envInt("MODEL_MAX_TOKENS", 8192, 256, Math.min(65536, MODEL_CONTEXT - 1));
// Compaction thresholds (model.conf AGENT_COMPACT_*; compaction.ts holds the arithmetic and the limits). An invalid
// combination stops the agent at start, like the values above.
const COMPACTION = resolveCompaction(MODEL_CONTEXT, MODEL_MAX_TOKENS, { reserve: process.env.COMPACT_RESERVE, background: process.env.COMPACT_BACKGROUND, keepRecent: process.env.COMPACT_KEEP_RECENT });
// Wave 1 speed task 2 (compactor.ts): compact the owner's idle conversations in the background slot, so a compaction no
// longer lands on an owner question. On by default; model.conf AGENT_IDLE_COMPACT=0 (IDLE_COMPACT here) turns it off
// without a code change. Anything but 0 or 1 stops the agent at start.
const IDLE_COMPACT = idleCompactEnabled(process.env.IDLE_COMPACT);
// Its threshold and idle period (model.conf AGENT_IDLE_COMPACT_THRESHOLD / _IDLE_S; defaults 32768 tokens, 300 s). The
// threshold is never below the resolved keep-recent + 4096 (raised, and the start-up line says so).
// Wave 1 speed task 4b (incidents-wire.ts): AGENT_INCIDENTS=observe|on|off in model.conf (INCIDENTS here), default observe.
// Anything else stops the agent at start (model.sh refuses it at up.sh already).
const INCIDENTS = incidentMode(process.env.INCIDENTS);
/** The maintenance windows, their folded alerts and recovery outcomes (incidents.ts), in the agent's volume. */
const INCIDENTS_STATE = "/data/incidents.json";
// Roadmap 2.3 (reports-wire.ts): AGENT_REPORTS=observe|on|off in model.conf (REPORTS here), default observe. An unknown
// value runs as observe with one line (model.sh refuses it at up.sh already). `log` is not defined yet: plain console.
const REPORTS = reportsMode(process.env.REPORTS, (m) => console.log(`${new Date().toISOString()} ${m}`));
/** The incident reports (reports.ts) and the wiring's side file (feed cursor, triage asks), in the agent's volume. */
const REPORTS_STATE = "/data/reports.json";
const REPORTS_SIDE = "/data/reports-wire.json";
/** When the last "on" reports step finished (in memory): the duties send their alerts to the Mac only while it is fresh
 *  (reports-wire.ts reportsLive), so a stalled report loop gives the phone its per-alert pushes back within 3 minutes. */
let reportsLastOk: number | null = null;
const IDLE_COMPACT_SETTINGS = resolveIdleCompact({ threshold: process.env.IDLE_COMPACT_THRESHOLD, idleS: process.env.IDLE_COMPACT_IDLE_S }, COMPACTION.keepRecentTokens);
/** Conversations the idle compactor is compacting now (ids): the classifier classes their summary requests background. */
const idleCompactingIds = new Set<number>();
// The log sweep's SHADOW judge (owner's request 2026-12-08): AGENT_LOGSWEEP_JUDGE=<decision model> with
// AGENT_LOGSWEEP_JUDGE_MODE=shadow in model.conf. It is asked after the main judge and never decides (logsweep.ts
// withClefShadow). "shadow" is the only mode built; anything else but "off" stops the agent at start, so a typo cannot
// quietly turn it into something else. Off when either key is empty.
const SHADOW_JUDGE_MODEL = (() => {
	const model = env("LOGSWEEP_JUDGE", "").trim(), mode = env("LOGSWEEP_JUDGE_MODE", "off").trim() || "off";
	if (!model || mode === "off") return undefined;
	if (mode !== "shadow") throw new Error(`LOGSWEEP_JUDGE_MODE must be "shadow" or "off" (model.conf AGENT_LOGSWEEP_JUDGE_MODE): "${mode}"`);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)?(:[A-Za-z0-9._-]+)?$/.test(model) || model === MODEL_ID)
		throw new Error(`LOGSWEEP_JUDGE must be an Ollama model name other than the main model (model.conf AGENT_LOGSWEEP_JUDGE): "${model}"`);
	return model;
})();
/** The shadow judge's record: one JSON line per compared verdict, in the agent's volume, for the owner's comparison.
 *  It holds guest log text (cut to 200 characters): data, never instructions. Kept under ~5 MiB: the file is moved to
 *  .1 (replacing the older one) once it passes that. */
const SHADOW_FILE = "/data/logsweep-shadow.jsonl";
/** Roadmap 0.2: AGENT_LOGSWEEP_JUDGE_KEEP=1 leaves the judge model loaded between sweeps; the default unloads it after each. */
const SHADOW_KEEP = env("LOGSWEEP_JUDGE_KEEP", "0") === "1";
/** Owner submissions (console and MCP messages) that have not finished, by submission id. The log sweep asks the shadow judge
 *  only while this is empty, so the judge never competes with the owner for the model. In memory only: after an agent restart
 *  a submission still running from before is not counted (the sweep may then judge during it, once; the unload follows).
 *  The automatic triage investigation is deliberately not tracked: it is the agent's own work, not the owner's. */
const openOwnerSubs = new Set<string>();
function trackOwnerSubmission(sub: any) {
	const id = String(sub.id);
	openOwnerSubs.add(id);
	// settled (done, failed or cancelled) or a wait that throws: either way it is no longer open.
	Promise.resolve().then(() => sub.wait(context)).catch(() => undefined).finally(() => { openOwnerSubs.delete(id); });
}
const recordShadow = (recs: { [k: string]: unknown }[]) => {
	if ((statSync(SHADOW_FILE, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) renameSync(SHADOW_FILE, `${SHADOW_FILE}.1`);
	const at = new Date().toISOString();
	appendFileSync(SHADOW_FILE, recs.map((r) => JSON.stringify({ at, ...r })).join("\n") + "\n", { mode: 0o600 });
};
// The PLAN.md phase this build implements, reported by both status routes (the MCP/CLI `status` tool and
// GET /api/status) and by the start-up log line. One constant so they cannot drift apart again: the routes said
// 6 and 7, and the start-up line 7, while phase 8 ran.
// Raise it when a later phase is built. Phase 9 (2026-12-01): VM inventory, the inventory duty and the fleet views.
const AGENT_PHASE = 13;
const BROKER_URL = env("BROKER_URL", "http://host.docker.internal:8471");
const DB = env("AGENT_DB", "/data/agent.sqlite");
const PORT = Number(env("PORT", "8470"));
const readSecret = (name: string) => {
	const file = env(`${name.toUpperCase()}_FILE`, `/run/secrets/${name}`);
	const v = readFileSync(file, "utf8").trim();
	if (v.length < 32) throw new Error(`secret ${name} is missing or too short (${file})`);
	registerOwnSecret(v);
	return v;
};
const BROKER_TOKEN = readSecret("broker_token");
const API_TOKEN = readSecret("agent_api_token");
// F23 (security scan 2026-12-02): the bearer token of the LLM proxy in front of the agent's Ollama (llm/llm-proxy.ts on the
// Mac; Keychain item AGENT_LLM_TOKEN, mounted by up.sh as the Compose secret llm_token). Sent as the OpenAI-API key (pi-ai
// puts it in the Authorization header) and on the duties' own Ollama calls. Optional, so an agent started before the proxy
// is deployed still talks to the old, unauthenticated Ollama; once the proxy is in place every call without it is refused
// (the self duty then reports the LLM as down). registerOwnSecret (in readSecret) keeps it out of every output.
const LLM_TOKEN: string | undefined = (() => { try { return readSecret("llm_token"); } catch { return undefined; } })();
const log = (msg: string) => console.log(`${new Date().toISOString()} ${scrubAll(msg)}`);

// ---- model: the dedicated Ollama instance; contextWindow bounds the agent's own context, because the
// MLX runner does not enforce OLLAMA_CONTEXT_LENGTH (tested 2026-11-30): pi-durable compacts before it.
const model: Model<"openai-completions"> = {
	id: MODEL_ID, name: MODEL_ID, api: "openai-completions", provider: "ollama", baseUrl: OLLAMA_URL,
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: MODEL_CONTEXT, maxTokens: MODEL_MAX_TOKENS,
};
const models = createModels();
// Wave 1 speed plan task 1 (scheduler.ts): one model slot. The runner serves one request at a time, so the agent keeps the
// queue itself: owner conversations first, then triage ("triage", "incident-*"), then background work (the log sweep's
// direct calls, and compaction summaries that the conversation does not wait for). Per-call timing and token usage go to
// AGENT_CALLS_LOG (default /data/model-calls.jsonl). setSharedScheduler lets logsweep.ts reach the same slot without a
// change to the duties' wiring.
const scheduler = createScheduler({ log: (m) => log(m) });
setSharedScheduler(scheduler);
// The class of each provider request (scheduler.ts createConversationClassifier): the provider session id → the conversation
// (ProviderDoc) → its name → owner or triage; a compaction summary nobody waits for (LiveDoc) → background. The readers are
// called only after start-up (root and harness exist by then); anything that fails is the owner's.
/** The explain engine, created once the store and the feed exist (below). Declared here, before the classifier, because the
 *  classifier asks it for the class of an explain-* conversation (background while it pre-explains there). */
let explainEngine: ExplainEngine | undefined;
const classOfCall = createConversationClassifier({
	rootId: () => Number(root.id),
	names: () => namesMap(),
	sessionOf: async (id) => ((await harness.snapshot(ProviderDoc as any, id as any, context)) as any)?.sessionId,
	compactionsOf: async (id) => ((await harness.snapshot(LiveDoc as any, id as any, context)) as any)?.compactions,
	idleCompacting: (id) => idleCompactingIds.has(id),
	classOfName: (name) => explainEngine?.classOf(name),
});
models.setProvider(createProvider({
	id: "ollama", name: "Ollama (agent instance)", baseUrl: OLLAMA_URL,
	// The LLM proxy's token (F23); without one, a dummy key: the OpenAI-completions API refuses an empty one, and a bare
	// Ollama ignores it.
	auth: { apiKey: { name: "Ollama", resolve: async () => ({ auth: { apiKey: LLM_TOKEN ?? "ollama" } }) } },
	models: [model], api: scheduler.wrapStreams(openAICompletionsApi(), classOfCall),
}));

// ---- named conversations: a Session-scoped document maps names to conversation ids, so names
// survive restarts in the same store as the conversations themselves.
const Names = defineDoc<{ byName: Record<string, number> }>({
	kind: "vmh000.conversation-names", version: 1, scope: "session", history: "latest",
	initial: () => ({ byName: {} }), checkpointWhen: () => true,
} as any);

/** Archived conversations (archive.ts): see "archiving conversations" below. Defined here, before the start-up configure
 *  loop, which skips archived names (fix round 1, I2). */
const Archived = defineDoc<{ byName: ArchiveMap }>({
	kind: "vmh000.conversation-archive", version: 1, scope: "session", history: "latest",
	initial: () => ({ byName: {} }), checkpointWhen: () => true,
} as any);

const registry = createRegistry();
// F16: vm_list and vm_get show each conversation only its own owner's sandboxes (and the shared VMs), from its name.
const Skills = createSkills({ url: BROKER_URL, token: BROKER_TOKEN }, { ownerOf: ownerOfConversation, scheduler });
registry.install(Skills);
// Phase 5: tools that change vmh000, each gated by the owner's passkey approval at the broker (writes.ts).
// APPROVAL_TTL_S: how long a proposal waits for the owner (default 24 h; the gate's expiry test sets it short).
const APPROVAL_TTL_S = Math.min(Math.max(Number(env("APPROVAL_TTL_S", "86400")) || 86400, 60), 86400);
registry.install(createWrites({ url: BROKER_URL, token: BROKER_TOKEN }, { ttlS: APPROVAL_TTL_S, ownerOf: ownerOfConversation }));
// Phase 4b: standing duties (read-only checks on a schedule, reported to the watch feed; duties.ts).
const Duties = createDuties({ broker: { url: BROKER_URL, token: BROKER_TOKEN }, ollamaUrl: OLLAMA_URL, ollamaToken: LLM_TOKEN, scheduler, worldFailures: () => worldFailureCount(), modelId: MODEL_ID, logAlerts: env("LOGSWEEP_ALERTS", "0") === "1", logWinAlerts: env("LOGSWEEP_WIN_ALERTS", "0") === "1",
	// Phase 9: inventory findings as alerts only when the owner set AGENT_INVENTORY_ALERTS=1 in model.conf (observe mode by default).
	inventoryAlerts: env("INVENTORY_ALERTS", "0") === "1", log: (m: string) => log(m), dbFile: DB,
	...(SHADOW_JUDGE_MODEL ? { shadowJudge: { model: SHADOW_JUDGE_MODEL, record: recordShadow, keepLoaded: SHADOW_KEEP } } : {}),
	ownerBusy: () => openOwnerSubs.size > 0,
	// Roadmap 2.3: while reports are on and alive, a duty's alert reaches the Mac only (its report pushes instead).
	reportsOn: () => reportsLive(REPORTS, reportsLastOk, Date.now()),
	statSize: (f) => { try { return statSync(f).size; } catch { return undefined; } } }, (m) => log(m));
registry.install(Duties.extension);
log(SHADOW_JUDGE_MODEL ? `log sweep: shadow judge ${SHADOW_JUDGE_MODEL} on (asked after ${MODEL_ID}, never deciding; record ${SHADOW_FILE})` : "log sweep: no shadow judge");
// Phase 7: sandbox_list and sandbox_exec (pi-env over SSH through agent-gw; sandbox.ts).
registry.install(createSandboxTools({ url: BROKER_URL, token: BROKER_TOKEN }, (m) => log(m), ownerOfConversation));
// Roadmap 3.3: memory_draft (a DRAFT entry for the owner's Touch ID on the broker's page; skills.ts createMemoryTools). The
// source conversation is the CALLING conversation's own name, looked up by code (nameOfConversation), never the model's word.
// Task 5 (ambition 3): a draft is checked against the alerts of the investigation open in the calling conversation, kept here
// in memory when investigateBatch submits it (lost at a restart: a draft from a run begun before it is then refused).
const investigationAlerts = new Map<string, InsightAlert[]>();
/** Final plan records never change: read once (memory-insight.ts readPlanFacts cache), by the insight tick and the digest.
 *  Declared here, before createDigests below takes it. */
const memoryPlanCache = new Map<string, PlanFact>();
const INVESTIGATIONS_KEPT = 50;
registry.install(createMemoryTools({ url: BROKER_URL, token: BROKER_TOKEN }, { nameOf: nameOfConversation, submissionOf: submissionOfConversation, alertsOf: (c) => investigationAlerts.get(c) }));
const AGENT = { model: { provider: "ollama", modelId: MODEL_ID }, instructions: INSTRUCTIONS, maxTurns: 12 } as const;
// Wave 1.3 (task 3b): a per-incident triage conversation ("incident-*") gets at most 8 turns. It starts with the context
// block (lock, plans, LOG, hardware, previous verdict), so it needs fewer reads than the old shared "triage" conversation.
// Same tools (the registry is shared) and the same instructions; only the turn limit differs.
const INCIDENT_AGENT = { ...AGENT, maxTurns: 8 } as const;
/** The agent settings a conversation of this name is created and re-configured with. */
// Roadmap 3.6: an explanation conversation ("explain-*") gets the same 8 turns (Global Constraints: maxTurns 8).
const EXPLAIN_AGENT = { ...AGENT, maxTurns: EXPLAIN_MAX_TURNS } as const;
const agentFor = (name: string | undefined) => (typeof name === "string" && name.startsWith(INCIDENT_PREFIX) ? INCIDENT_AGENT : isExplainName(name) ? EXPLAIN_AGENT : AGENT);

log(compactionLine(MODEL_CONTEXT, COMPACTION));
const harness = await Harness.open(await openNodeSqliteStorage(DB), {
	models, registry,
	settings: { stream: { timeoutMs: 300_000 }, retry: { maxRetries: 3 }, compaction: COMPACTION },
	onReport: (r: any) => log(`report ${r.kind}${r.reason ? ` (${r.reason})` : ""}${r.task ? ` task ${r.task.kind}` : ""}: ${String(r.error?.message ?? "")}`),
} as any, context);
const root = await harness.root(context, { agent: AGENT } as any);
// Each conversation STORES its agent settings (model, instructions, maxTurns) when it is created, so a
// change to INSTRUCTIONS or MODEL_ID would otherwise never reach existing conversations (for example "ops"
// would keep saying "read only" after write tools arrive). Re-apply the current settings to every known
// conversation at start-up; configure() is one commit each and changes nothing when already current.
// Archived incident-* conversations are skipped (fix round 1, I2: they accumulate by the thousand; N5: only those, so a
// hand-archived owner conversation still gets current settings): each is configured when it is restored (setArchived).
{
	const doc = (await harness.snapshot(Names as any, context)) as any;
	const byName: Record<string, unknown> = doc?.byName ?? {};
	const archivedAtStart: Record<string, unknown> = ((await harness.snapshot(Archived as any, context)) as any)?.byName ?? {};
	// Name-aware (task 3b): an "incident-*" conversation keeps its own turn limit (INCIDENT_AGENT) across restarts.
	const targets: [string | undefined, unknown][] = [[undefined, root.id], ...Object.keys(byName).filter((k) => Object.hasOwn(byName, k) && !((k.startsWith(INCIDENT_PREFIX) || isExplainName(k)) && Object.hasOwn(archivedAtStart, k))).map((k) => [k, byName[k]] as [string, unknown])];
	// Evidence for the claim above: is the root's STORED instruction text the current one?
	const current = async () => { const st = (await harness.snapshot(AgentDoc as any, root.id, context)) as any; return st?.instructions === INSTRUCTIONS; };
	log(`root instructions current before re-apply: ${await current()}`);
	for (const [name, id] of targets) {
		const conv: any = id === root.id ? root : await harness.conversation(id as any, context);
		if (conv) await conv.configure(agentFor(name), context);
	}
	log(`agent settings applied to ${targets.length} conversation(s); root instructions current after: ${await current()}`);
}
harness.resume(); // continue whatever the last process left unfinished (the phase 3 gate)
harness.closed.then((end: any) => { log(`harness closed: ${end.kind}`); process.exit(end.kind === "failed" ? 1 : 0); });

// RULE (phase 3 lesson): never pass an unchecked value into a Harness call. pi-durable treats ANY storage
// error as fatal, so one bad id from a caller would close the Harness and restart the whole agent.
// Every id that reaches the Harness goes through posInt(), and name lookups use own properties only
// (a plain `byName[name]` would return Object.prototype.constructor for the name "constructor").
class HttpError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }
function posInt(v: unknown, what: string): number {
	const n = typeof v === "number" ? v : typeof v === "string" && /^[0-9]{1,15}$/.test(v) ? Number(v) : NaN;
	if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, `${what} must be a positive integer`);
	return n;
}
async function namesMap(): Promise<Record<string, number>> {
	const doc = (await harness.snapshot(Names as any, context)) as any;
	return doc?.byName ?? {};
}
async function idForName(name: string): Promise<number | undefined> {
	const map = await namesMap();
	return Object.hasOwn(map, name) ? posInt(map[name], "stored conversation id") : undefined;
}
/** Per-owner isolation (PHASE7.md): the owner a conversation acts for in the sandbox tools is its NAME ("ops" for the
 *  root conversation), looked up from the calling conversation's id, so the model cannot pick another owner. A name
 *  that is not a valid owner (it must start with a letter) gets no sandbox access. Called only from tool calls,
 *  after `root` exists. */
async function ownerOfConversation(id: unknown): Promise<string | undefined> {
	const n = Number(id);
	if (!Number.isSafeInteger(n) || n < 1) return undefined;
	if (n === Number(root.id)) return "ops";
	const map = await namesMap();
	const name = Object.keys(map).find((k) => Number(map[k]) === n);
	// Per-incident triage conversations (task 3b) act as the owner "triage", exactly as the shared "triage" conversation
	// did before them: same view in vm_list/vm_get/sandbox_list, and a long incident name is not refused for its length.
	if (name?.startsWith(INCIDENT_PREFIX)) return "triage";
	// Roadmap 3.6 (Ruling K): explanation conversations act as the owner "explain": triage's VM view and no side effect of any
	// kind (writes.ts, sandbox.ts, skills.ts refuse by this owner). By prefix and BEFORE the generic rule below, which would
	// otherwise make "explain-<10 hex>" its own owner with every tool.
	if (isExplainName(name)) return EXPLAIN_OWNER;
	return name && /^[a-z][a-z0-9-]{0,30}$/.test(name) ? name : undefined;
}
/** Roadmap 3.3: the stored name of a conversation by its id ("ops" for the root), for memory_draft's source; undefined for
 *  an id that is not a stored conversation. Same lookups as ownerOfConversation (own properties only). */
async function nameOfConversation(id: unknown): Promise<string | undefined> {
	const n = Number(id);
	if (!Number.isSafeInteger(n) || n < 1) return undefined;
	if (n === Number(root.id)) return "ops";
	const map = await namesMap();
	return Object.keys(map).find((k) => Object.hasOwn(map, k) && Number(map[k]) === n);
}
/** Roadmap 3.3, fix round 1: the submission id of the investigation open in this conversation (either lane's open record in
 *  the triage state file), for memory_draft's source; undefined when none is open or the file cannot be read. */
function submissionOfConversation(name: string): number | undefined {
	// Read only, as archiveSweep does: the full state reader may rewrite the file, which is the triage tick's job alone.
	let st: any;
	try { st = JSON.parse(readFileSync(TRIAGE_STATE, "utf8")); } catch { return undefined; }
	for (const lane of ["urgent", "ordinary"] as Lane[]) {
		const o = st && typeof st === "object" ? st[laneField(lane)] : undefined;
		if (o && typeof o === "object" && o.conv === name && Number.isSafeInteger(o.id) && o.id > 0) return o.id;
	}
	return undefined;
}
// ---- archiving conversations (archive.ts; owner's request 2026-12-04) ----------------------------------------------
// An archived conversation is only hidden from the console's list: its name, id and transcript stay. The map lives in
// its own session document, beside Names, so the store keeps it across restarts. Writes are one commit each. (The document,
// Archived, is defined beside Names above: the start-up configure loop already reads it.)
async function archivedMap(): Promise<ArchiveMap> {
	const doc = (await harness.snapshot(Archived as any, context)) as any;
	return doc?.byName ?? {};
}
/** Last activity (ms) of each named conversation, from its newest few entries; a name whose entries cannot be read
 *  gets undefined (the sweep then leaves it alone, and the console shows no time). Names are looked up through
 *  conversationByName (own properties only), never created here. */
async function lastActiveAll(names: string[]): Promise<Record<string, number | undefined>> {
	const out: Record<string, number | undefined> = {};
	for (const n of names) {
		try {
			const conv: any = await conversationByName(n, false);
			const page: any = conv ? await conv.entries({ order: "descending" }, 8, undefined, context) : undefined;
			out[n] = lastActivity(page?.items ?? []);
		} catch { out[n] = undefined; }
	}
	return out;
}
/** Archive or restore names (already checked against the known names); returns those whose state changed. */
async function setArchived(names: string[], action: "archive" | "restore", by: "owner" | "auto"): Promise<string[]> {
	const last = action === "archive" ? await lastActiveAll(names) : {};
	let changed: string[] = [];
	await harness.commit(async (tx: any) => { changed = applyArchive(await tx.doc(Archived), names, action, by, Date.now(), last); }, context);
	if (changed.length) log(`conversations ${action === "archive" ? "archived" : "restored"} (${by}): ${changed.join(", ")}`);
	// I2: start-up skips archived conversations, so a restored one gets the current settings (and its turn limit) here.
	if (action === "restore") for (const n of changed) {
		try { const conv: any = await conversationByName(n, false); if (conv) await conv.configure(agentFor(n), context); }
		catch (e: any) { log(`configure after restore failed for ${n}: ${String(e?.message ?? e).slice(0, 160)}`); }
	}
	return changed;
}
/** A message to an archived conversation brings it back first (console, CLI, MCP agent_ask, the triage loop). */
async function restoreOnUse(name: string) {
	if (Object.hasOwn(await archivedMap(), name)) await setArchived([name], "restore", "owner");
}
/** The automatic sweep: archive every conversation unused for AUTO_ARCHIVE_DAYS days or more (archive.ts rules). One
 *  log line per sweep that archives anything; a failure is logged and the next hourly sweep tries again. */
async function archiveSweep() {
	try {
		const names = Object.keys(await namesMap()), archived = await archivedMap();
		const open = names.filter((n) => !ARCHIVE_PROTECTED.includes(n) && !Object.hasOwn(archived, n));
		const last = await lastActiveAll(open);
		// M5: an incident conversation with no entries (its submission failed after it was created) has no activity; fall
		// back to its key's last incident time in the triage state, so it is archived 24 h after that instead of never.
		// Read only (parseTriageState may rewrite the file, which is triageTick's job): the bare JSON, each field checked.
		let incidents: any;
		try { incidents = JSON.parse(readFileSync(TRIAGE_STATE, "utf8"))?.incidents; } catch { incidents = undefined; }
		for (const n of open) {
			const k = last[n] === undefined ? incidentKeyOfName(n) : undefined;
			const at = k && incidents && typeof incidents === "object" && Object.hasOwn(incidents, k) ? incidents[k]?.at : undefined;
			const t = typeof at === "string" ? Date.parse(at) : NaN;
			if (Number.isFinite(t)) last[n] = t;
		}
		const due = autoArchiveCandidates(open, last, archived, Date.now());
		if (due.length) await setArchived(due, "archive", "auto");
	} catch (e: any) { log(`archive sweep failed: ${String(e?.message ?? e).slice(0, 200)}`); }
}

// Creating a named conversation is lookup-then-create; one in-process lock stops two first messages to
// the same new name from making two conversations (this process is the store's only writer).
let creating: Promise<unknown> = Promise.resolve();
async function conversationByName(name: string, create: boolean) {
	if (name === "ops") return root;
	const id = await idForName(name);
	if (id !== undefined) return harness.conversation(id as any, context);
	if (!create) return undefined;
	const made = creating.then(async () => {
		const again = await idForName(name);
		if (again !== undefined) return harness.conversation(again as any, context);
		// The name is written by `init`, inside the commit that creates the conversation (E057): one commit, so a crash
		// or a storage failure can no longer leave a conversation with no name (never configured, never visible, and
		// replaced by a second one on the next request). pi-durable allows document access in `init`; only table reads
		// are refused there, and none is made.
		return harness.createConversation({ ownership: { kind: "ownerless" }, agent: agentFor(name),
			init: async (tx: any, id: any) => { (await tx.doc(Names)).byName[name] = id; } } as any, context);
	});
	creating = made.catch(() => undefined);
	return made;
}

// ---- turning entries into something a CLI or UI can show ---------------------------------------------
const textOf = (content: any): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("") : "";
function simplify(e: any) {
	const m = e.model?.[0];
	const out: any = { id: e.id, kind: e.kind };
	if (m) {
		out.role = m.role;
		const text = textOf(m.content);
		if (text) out.text = text;
		const calls = Array.isArray(m.content) ? m.content.filter((c: any) => c.type === "toolCall") : [];
		if (calls.length) out.tool_calls = calls.map((c: any) => ({ name: c.name, arguments: c.arguments }));
		if (m.role === "toolResult") { out.tool = m.toolName; out.is_error = !!m.isError; }
	}
	return out;
}
async function answerText(conv: any, answerId: unknown): Promise<string> {
	const e: any = await conv.commit((tx: any) => tx.entry(AssistantEntry, answerId), context);
	return textOf(e?.model?.[0]?.content);
}
async function settle(conv: any, sub: any, waitS: number) {
	const result: any = { submission_id: sub.id, conversation_id: conv.id, status: "working" };
	if (waitS <= 0) return result;
	const settled: any = await Promise.race([sub.wait(context), new Promise((r) => setTimeout(() => r(undefined), waitS * 1000))]);
	if (!settled) return result;
	result.status = settled.status;
	if (settled.status === "done" && settled.answer !== undefined) result.answer = await answerText(conv, settled.answer);
	else if (settled.reason) result.reason = `${settled.reason}${settled.detail ? `: ${settled.detail}` : ""}`;
	return result;
}

// ---- HTTP API ------------------------------------------------------------------------------------------
const tok = Buffer.from(API_TOKEN);
const authed = (req: IncomingMessage) => {
	const got = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
	return got.length === tok.length && timingSafeEqual(got, tok);
};
const send = (res: ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	// scrubJson: the PEM pass stays inside one JSON string, so a key header in one transcript entry and an END marker in
	// a later one cannot cut away the entries between them (F21).
	res.end(scrubJson(JSON.stringify(body)));
};
/** Largest request body read by the API routes (characters). */
const MAX_API_BODY = 64_000;
/** Read a JSON body of at most MAX_API_BODY characters. Past the limit the data listener is removed, so the rest of the
 *  body is dropped instead of concatenated, and the promise rejects with a 413 marked `close`: the catch below then
 *  answers 413 with "connection: close" and tears the request down once the answer is written (H02, the same shape as
 *  mcp.ts, finding E064). It used to reject with a plain Error (answered 500) while the listener kept appending. */
const readBody = (req: IncomingMessage) => new Promise<any>((resolve, reject) => {
	let s = "";
	const onData = (c: any) => {
		s += c;
		if (s.length > MAX_API_BODY) { req.removeListener("data", onData); s = ""; reject(Object.assign(new HttpError(413, `request body over ${MAX_API_BODY} characters`), { close: true })); }
	};
	req.on("data", onData);
	// A no-op after an overflow (the promise has settled); otherwise the whole body, parsed.
	req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("body is not JSON")); } });
});
const NAME = "([a-z0-9][a-z0-9-]{0,40})";
// Duty tasks are owned by the "watch" conversation (created once, by name) and created once each.
await Duties.ensure(harness, (await conversationByName("watch", true))!.id, context);
// Incident reports (roadmap 2.3, Task 6): the console, the CLI and MCP read the reports through this getter: the mode and
// the state file read fresh (the wiring keeps no copy in memory: reportsStep loads and saves it every tick; the file is
// bounded, MAX_REPORTS). Silent reader, as incidentsNow: the tick logs a malformed file already; an unreadable file gives
// an empty state, never a failed view. Mode off still shows the reports kept from before.
function reportsNow(): import("./reports-view.ts").ReportsSnapshot {
	let state;
	try { state = loadReports(REPORTS_STATE, () => undefined); } catch { state = emptyReports(); }
	return { mode: REPORTS, state };
}
// Daily and weekly digest (roadmap 2.4 + 2.8, digest-wire.ts): AGENT_DIGEST=on|off in model.conf (DIGEST here), default on.
// Built at 09:00 local (the weekly on Mondays) by the minute timer started after the server below; stored in the agent's
// volume; never pushed. Its sources: the broker's routes (15 s each, like the triage context reads), and in-process the
// reports state file, the alert ledger and the duties' status from the Watch feed (spec ruling 6: no broker round trip).
// The console (ui.ts /api/view/digest), MCP (agent_digest) and the CLI (through the console route) read `digests` (Task 5).
const DIGEST = digestMode(process.env.DIGEST, log);
const digests = createDigests({
	broker: (path) => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, path),
	// The reports state file read fresh (reportsNow's reader), but a read error is passed on, so the digest says the reports
	// could not be read instead of claiming a quiet day from an empty state.
	reports: () => loadReports(REPORTS_STATE, () => undefined).reports,
	ledger: async () => ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} },
	duties: async () => (((await harness.snapshot(Feed as any, context)) as any) ?? { status: {} }).status ?? {},
	// The summary's model call (digest-wire.ts ollamaDigestModel): background class, the LLM proxy's token, 60 s deadline.
	model: ollamaDigestModel({ ollamaUrl: OLLAMA_URL, model: MODEL_ID, token: LLM_TOKEN, run: runBackground }),
	now: () => Date.now(), dir: "/data/digests", log,
	mode: DIGEST,
	// Roadmap 3.3 Task 5 fix round 1: the memory section's fix checks use the same coverage floor and plan cache as the tick.
	reportsSince: () => reportsCoveredFrom(), planCache: memoryPlanCache,
	// Roadmap 3.6: the kept explanations for the digest's "Explanations" section (rows only: key, kind, verdict, time, rating; the
	// engine is created further down, so this reads it lazily and says "not wired in" while it is missing).
	explained: (since) => { if (!explainEngine) throw new Error("not wired in"); return explainEngine.list(since); },
});
// Roadmap 3.2: a plan approved (or denied) on the broker's page gets no console relay (since stage 2 every approval is made
// there), so this watcher wakes its parked call with the same signal (every 5 s while an agent plan waits, once a minute
// otherwise; read only towards the broker). The console's deny relay claims a plan before signalling and releases the claim
// when its signal throws (Task 5), so exactly one path signals and a failed one is retried by the watcher.
// Task 5 (fast start path): it also starts a console STOP/RELEASE, sbx or MCP plan the moment it sees it approved, through
// the minute loop's own start code and ONE once-only claim shared with that loop (startOnce), so a plan starts exactly once.
const startOnce = createOnce();
const approvalWatch = createApprovalWatch({ plans: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "plans"),
	wake: (task, outcome) => harness.signal(task, Approval, DECISION_KEY, { outcome }, context), log,
	startable: runsAfterApproval, start: (p) => startHarnessPlan({ url: BROKER_URL, token: BROKER_TOKEN }, p, (m) => log(`harness plans: ${m}`), startOnce) });
setInterval(() => { approvalWatch.tick().catch(() => {}); }, APPROVAL_POLL_MS).unref();
const ui = createUi({ harness, context, broker: { url: BROKER_URL, token: BROKER_TOKEN }, log, conversationByName, simplify, textOf, incidents: () => incidentsNow(), reports: () => reportsNow(), digests,
	memoryInsight: () => memoryInsightNow,
	claimWake: (id) => approvalWatch.claim(id), releaseWake: (id) => approvalWatch.release(id), trackStart: (id) => approvalWatch.track(id) });

// ---- MCP endpoint for Claude Code (phase 6, mcp.ts): the same operations as the API, no approve.
async function entriesOf(name: string, after: number, limit: number) {
	const conv: any = await conversationByName(name, false);
	if (!conv) throw new HttpError(404, `no conversation called ${name}`);
	const page: any = await conv.entries({ order: "ascending", ...(after ? { minEntryId: after + 1 } : {}) }, limit, undefined, context);
	return { conversation: name, entries: page.items.map(simplify) };
}
async function approvalsList() {
	const all = (await brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "plans")) as any[];
	// Quiet hours: `held` ("held until 09:00 (quiet hours)") on an approved host plan the broker holds, `starts` on a pending
	// host card (when it would start if approved now); both are the broker's own text, absent otherwise.
	const view = (p: any) => ({ id: p.id, status: p.status, summary: p.summary, created: p.created, expires: p.expires, decision: p.decision?.kind, decided: p.decision?.at,
		...(typeof p.held === "string" ? { held: p.held } : {}), ...(typeof p.starts === "string" ? { starts: p.starts } : {}) });
	const pending = all.filter((x) => x.status === "pending" && Date.parse(x.expires) > Date.now());
	return { pending: pending.map(view), recent: all.filter((x) => !pending.includes(x)).slice(0, 10).map(view),
		note: "Only the owner can approve, with Touch ID in the broker's approval window at http://localhost:8471/approve/<plan id> (the console links to it)." };
}
async function watchFeed(n: number) {
	const f = ((await harness.snapshot(Feed as any, context)) as any) ?? { items: [], status: {} };
	// Roadmap 0.5: the recurring section (top 10 open fingerprints). MCP gets counts and fingerprint ids only (no pattern or
	// scope: they can quote guest text); the CLI's `ledger` and the console's /api/watch carry the patterns.
	const l = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
	// Task 4b: the incidents summary for MCP is counts and window ids only (incidentsSummary: no why, scope or alert text).
	return { status: f.status, items: f.items.slice(-n).reverse(), recurring: recurringForMcp(recurringSection(l, Date.now())), incidents: incidentsSummary(incidentsNow()) };
}
/** The console's Incidents block (task 4b): the state file read fresh (it is small and written once a tick at most); an
 *  unreadable file gives the mode and an error line, never a failed Watch tab. */
function incidentsNow() {
	let st: IncidentsState | undefined;
	// Silent reader: the triage tick logs a malformed file once per tick already; a watch or status call adds nothing.
	try { st = loadIncidents(INCIDENTS_STATE, () => undefined); } catch { st = undefined; }
	// readHealth (in memory, the triage tick's): the block says while lock/plan reads fail (incon item 7).
	return incidentsView(st, INCIDENTS, Date.now(), 20, readHealth);
}
const mcp = createMcp({
	log,
	reports: () => reportsNow(),
	// Task 5: agent_digest reads the same digests object (it records the session's look; the console records its own).
	digests,
	ask: async (name, text, waitS, requestId) => {
		// Phase 10: a conversation holding a delegated window takes input only from the owner, in the console.
		const w = await openWindowFor({ url: BROKER_URL, token: BROKER_TOKEN }, name);
		if (w) throw new HttpError(403, `conversation ${name} holds a delegated window (${w.id}): only the owner writes to it, in the console`);
		const refused = askRefusal(name); // I3: incident-* is reserved for the automatic investigation
		if (refused) throw new HttpError(403, refused);
		await restoreOnUse(name);
		const conv = await conversationByName(name, true);
		const sub = await conv!.submit({ type: "input", content: text, ...(requestId ? { requestId } : {}) } as any, context);
		trackOwnerSubmission(sub);
		log(`mcp submit ${name} submission ${sub.id}`);
		return settle(conv, sub, waitS);
	},
	submission: async (id, waitS) => {
		const sub: any = await harness.submission(posInt(id, "submission id") as any, context);
		if (!sub) throw new HttpError(404, "no such submission");
		const record: any = await sub.status(context);
		const conv = await harness.conversation(posInt(record.conversationId, "conversation id") as any, context);
		// Same check as the HTTP route (E058): without it settle() failed on the missing conversation with a TypeError.
		if (!conv) throw new HttpError(404, "submission's conversation not found");
		return settle(conv, sub, waitS);
	},
	status: async () => {
		const a = await approvalsList().catch(() => undefined);
		const w = await watchFeed(0);
		return { model: MODEL_ID, phase: AGENT_PHASE, conversations: { ops: root.id, ...statusNames(await namesMap(), await archivedMap()) }, pending_approvals: a ? a.pending.length : "broker unreachable",
			duties: Object.fromEntries(Object.entries<any>(w.status).map(([k, v]) => [k, `${v.pending ? "pending" : v.ok ? "ok" : "ATTENTION"}: ${v.summary}`])),
			// Wave 1.6: the same numbers as the agent_speed tool (speed.ts); numbers and class names only.
			speed: speedView(scheduler, Date.now()),
			// Roadmap 2.3: the incident reports' mode as one line ("reports: observe|on|off (...)").
			reports: reportsLine(REPORTS) };
	},
	approvals: approvalsList,
	watch: watchFeed,
	entries: entriesOf,
	activity: (vm, n) => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, `vms/${encodeURIComponent(vm)}/activity?n=${n}`),
	availability: (vm, days) => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, `availability?${vm ? `vm=${encodeURIComponent(vm)}&` : ""}days=${days}`),
	// Roadmap 2.7: agent_restores (restores-view.ts maps the answer field by field).
	restores: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "restores"),
	// Roadmap 2.2: agent_bios (bios-view.ts maps the answer field by field).
	bios: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "bios"),
	// Roadmap 3.2: agent_audit (audit-view.ts maps the answer field by field; the broker verifies the whole chain).
	audit: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "audit?verify=1"),
	// Roadmap 3.3: agent_memory (memory-view.ts memoryMcpView: ids, authors, dates and lengths, never the text).
	memory: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "memory"),
	// Roadmap 3.6 (Ruling O): agent_explain READS the kept explanations (explain-view.ts keeps every text field as a length). Only
	// list() and get() of the engine are handed over: no request, rate, ask or lesson, so the MCP endpoint can never start a run.
	explain: { list: async (since) => { await explainEngine?.refresh(); return explainEngine ? explainEngine.list(since) : []; },
		get: async (key) => { if (!explainEngine) throw new Error("not ready"); await explainEngine.refresh(); return explainEngine.get(key); } },
	// Phase 11: sandbox tools for harnesses (mcp.ts sandboxView keeps guest text out). A policy-approved plan is executed at
	// once, as the agent's own tools do; a held operation lock (423) leaves it approved for the harness to retry.
	sandboxes: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "sandboxes"),
	// Final review minor: a pending MCP plan is tracked by the approval watch at once (fast start after the Touch ID).
	trackStart: (id) => approvalWatch.track(id),
	sandboxPlan: async (owner, verb, args) => {
		const cfg = { url: BROKER_URL, token: BROKER_TOKEN };
		const p: any = await brokerPost(cfg, "plans", { verb, args, as_owner: owner, key: `mcp:${owner}:${verb}:${String(args.name ?? args.vm)}:${Date.now()}` });
		if (p?.status !== "approved") return p;
		try { return await brokerPost(cfg, `plans/${p.id}/execute`, {}); }
		catch (e: any) { return { ...p, summary: `${p.summary} (not started yet: ${String(e?.message ?? e).slice(0, 120)}; ask again with sandbox_reset or sbx)` }; }
	},
});

// ---- Explain this (roadmap 3.6, explain-wire.ts): the console sends a KEY; the engine rebuilds the item from the Watch feed
// and the broker, and runs ONE explanation at a time in the item's own conversation "explain-<10 hex>" (owner "explain": no
// change tool, no sandbox_exec, no memory_draft, no inventory refresh). The answer is checked by code and kept in
// /data/explanations.json. Owner clicks take the scheduler's explain class, pre-explaining (Task 5) the background class.
/** RSI R0 (world.ts): start recording the world for a conversation (an incident-* investigation or an explain-* run) beside its
 *  context read; the caller calls `.attach(submission id)` after the submit. Reads go through the agent's own broker token with
 *  a short limit; the speed figures are the scheduler's own (no broker call). Never throws, never awaited by a run. */
// RSI R1 E6: `alerts` are the alerts the run was started for, with the scope (VM name) and ledger fingerprint the caller holds;
// the snapshot keeps them, the scope resolved to the VM's uuid (world.ts worldAlerts), for the eval's memory match.
const worldFor = (conversation: string, alerts?: readonly WorldAlertInput[]) => startWorldRecord(conversation, {
	get: (verb) => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, verb),
	speed: () => speedView(scheduler, Date.now()), dir: WORLD_DIR, log,
}, alerts);
explainEngine = createExplainEngine({
	world: worldFor,
	feed: async () => ((((await harness.snapshot(Feed as any, context)) as any)?.items ?? []) as any[]),
	ledger: async () => ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} },
	brokerGet: (p) => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, p),
	brokerPost: (p, b) => brokerPost({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, p, b),
	// The ids of the CURRENT memory entries: a cited id that is missing was superseded or retracted (stale answers). An unreadable
	// answer is "unknown" (undefined), never "everything is gone".
	memoryCurrent: async () => { const f = memoryFacts(await brokerGet({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, "memory")); return f.error ? undefined : new Set(f.entries.map((e) => e.id)); },
	submit: async (name, text) => {
		await restoreOnUse(name);
		const conv: any = await conversationByName(name, true);
		// Before its first model call, or the classifier would class that call owner until its names cache refreshes.
		classOfCall.register(name, Number(conv.id));
		const sub: any = await conv.submit({ type: "input", content: text } as any, context);
		log(`explain: submitted to ${name}, submission ${sub.id}`);
		const done = (async () => {
			const st: any = await sub.wait(context);
			if (st?.status === "done" && st.answer !== undefined) return { ok: true as const, text: await answerText(conv, st.answer) };
			return { ok: false as const, reason: `${String(st?.status ?? "ended")}${st?.reason ? `: ${st.reason}` : ""}` };
		})();
		// pi-durable's public Conversation.abort(), bounded as triage's give-up is.
		return { done, id: String(sub.id), abort: async () => { await withTimeLimit(conv.abort(context), 60_000, "abort"); } };
	},
	abortConversation: async (name) => {
		const conv: any = await conversationByName(name, false);
		if (conv) await withTimeLimit(conv.abort(context), 60_000, "abort");
	},
	// The triage CONTEXT block (memory section included), scrubbed like triage's; a failure reads "unavailable", never a throw.
	triageContext: (alerts) => triageContext({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, alerts, null, brokerGet, TRIAGE_CONTEXT_MAX).then(scrubShapes, () => unavailableContext()),
	store: "/data/explanations.json", now: () => Date.now(), model: MODEL_ID, log,
});
// Late (15 min) is computed on read; the 45-minute give-up needs a tick.
setInterval(() => { explainEngine?.tick().catch((e: any) => log(`explain: tick failed: ${String(e?.message ?? e).slice(0, 120)}`)); }, 30_000).unref();
/** The explain routes (beside the conversation routes, same gate: bearer token, or a console session with the CSRF header for a
 *  POST). Answers the body to send, or undefined when the path is not an explain route. Keys travel URL-encoded in the path;
 *  explain.ts parseKey is the only judge of their shape. Engine refusals keep their status and fixed one-line text. */
async function explainRoute(req: IncomingMessage, url: URL): Promise<unknown | undefined> {
	const eng = explainEngine;
	if (url.pathname !== "/api/explain" && !url.pathname.startsWith("/api/explain/")) return undefined;
	if (!eng) throw new HttpError(503, "explanations are not ready");
	try {
		// Stale answers are computed from facts the engine refreshes at most once a minute; bring them up to date before a read.
		await eng.refresh();
		if (url.pathname === "/api/explain") {
			if (req.method === "POST") {
				const body = await readBody(req);
				return await eng.request(typeof body?.key === "string" ? body.key : "", "owner", { again: body?.again === true });
			}
			if (req.method === "GET") { const since = url.searchParams.get("since"); return { explanations: eng.list(since ?? undefined) }; }
			throw new HttpError(405, "method not allowed");
		}
		const m = url.pathname.match(/^\/api\/explain\/([^/]{1,400})(?:\/(rate|ask|lesson))?$/);
		if (!m) throw new HttpError(404, "not found");
		let key: string;
		try { key = decodeURIComponent(m[1]); } catch { throw new HttpError(400, "not an explainable key"); }
		if (!m[2] && req.method === "GET") return eng.get(key);
		if (m[2] && req.method === "POST") {
			const body = await readBody(req);
			if (m[2] === "rate") return eng.rate(key, body?.rating, typeof body?.note === "string" ? body.note : undefined);
			if (m[2] === "ask") return await eng.ask(key, typeof body?.text === "string" ? body.text : "");
			return await eng.lesson(key);
		}
		throw new HttpError(405, "method not allowed");
	} catch (e: any) {
		if (e instanceof ExplainError) throw new HttpError(e.status, e.message);
		throw e;
	}
}

// ---- Investigations (PHASE8.md 8a): every new alert in the Watch feed is investigated, unattended, with read-only tools;
// the report goes back into the Watch feed (duty "triage") and a notification.
// One investigation IN FLIGHT PER LANE (fix rounds 1 and 2, triage-open.ts): investigateBatch submits and returns; the
// run is the lane's open investigation until it settles, and that lane starts nothing new meanwhile (its alerts stay
// pending and are batched into the next). Guard and containment alerts have their own "urgent" lane, so they are
// investigated at once even while an ordinary run is unsettled (owner's decision). A run unsettled for 45 min is aborted
// (Conversation.abort()) and reported as not finished. The same alert text is not
// investigated again within 6 hours. State in /data/triage-state.json (the agent's volume).
// Wave 1.3 (task 3b): each batch is investigated in a FRESH conversation "incident-<key>-<n>" (investigateBatch), whose
// prompt carries a small fixed context block read by code (triage-context.ts) between the constant instructions and the
// alert lines. The old shared "triage" conversation is kept (never archived automatically) but gets no new work.
const TRIAGE_STATE = "/data/triage-state.json";
let triageBusy = false;
// cursor (TriageCursor, triage-open.ts): the Watch-feed item the last plan stopped at (E060); lastAt: its time, used
// when that item is gone.
// open / openUrgent: the investigation submitted in the ordinary / urgent lane and not yet reported (E061; lanes since fix
// round 2, triage-open.ts), so a restart can still post its report. n is its number of alerts; key and conv (task 3b) name
// its incident key and conversation, so its report still becomes that key's previous verdict. since: when it was
// submitted (lateness); watchFrom: when this process first saw it (the give-up clock); late: mark its report late.
type TriageOpen = OpenRecord;
// incidents (task 3b, rulings R3/R4): per incident key, the last conversation number used (n), when (at), and the SUMMARY
// line of the last report that had one (last): the "previous verdict" of the next incident with the same key.
type IncidentRecord = { n: number; at: string; last?: string };
// recoveries (incon M3): the ids of the maintenance windows whose recovery batch was submitted, newest last, bounded
// (incidents-wire.ts RECOVERY_IDS_MAX). Written by the seam in the SAME save as the batch's open record, so a restart
// between that save and the incidents state's own save cannot submit the same recovery twice.
type TriageState = { lastAt: string; seen: Record<string, string>; cursor?: TriageCursor; open?: TriageOpen; openUrgent?: TriageOpen; incidents?: Record<string, IncidentRecord>; recoveries?: string[] };
/** At most this many incident keys are kept in the state (the oldest by `at` go first). */
const INCIDENT_KEYS_MAX = 500;
const INCIDENT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
/** The incidents map with `key` set to `rec`, bounded to INCIDENT_KEYS_MAX keys (oldest dropped; `key` itself always kept). */
function withIncident(map: Record<string, IncidentRecord> | undefined, key: string, rec: IncidentRecord): Record<string, IncidentRecord> {
	const out: Record<string, IncidentRecord> = { ...(map ?? {}), [key]: rec };
	const keys = Object.keys(out);
	if (keys.length > INCIDENT_KEYS_MAX) for (const k of keys.filter((x) => x !== key).sort((a, b) => out[a].at.localeCompare(out[b].at)).slice(0, keys.length - INCIDENT_KEYS_MAX)) delete out[k];
	return out;
}
/** The state file's text as a state, or undefined when it is not one (empty, truncated, or the wrong shape: E059). */
function parseTriageState(raw: string): TriageState | undefined {
	let v: any;
	try { v = JSON.parse(raw); } catch { return undefined; }
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	if (typeof v.lastAt !== "string" || !Number.isFinite(Date.parse(v.lastAt))) return undefined;
	if (!v.seen || typeof v.seen !== "object" || Array.isArray(v.seen) || !Object.values(v.seen).every((x) => typeof x === "string")) return undefined;
	const st: TriageState = { lastAt: v.lastAt, seen: v.seen };
	let rewrite = false; // review m2: a dropped open record is saved once the WHOLE state is parsed (incidents, recoveries)
	const c = v.cursor;
	if (c && typeof c === "object" && typeof c.at === "string" && typeof c.duty === "string" && typeof c.text === "string") st.cursor = { at: c.at, duty: c.duty, text: c.text };
	// The open submission id reaches the Harness after a restart, so only a positive safe integer is kept (the phase 3
	// rule: an unchecked id can close the Harness). Anything else is dropped, with a log line, and triage carries on.
	for (const field of ["open", "openUrgent"] as const) {
		const o = v[field];
		if (o === undefined) continue;
		// triage-open.ts parseOpen (fix round 3): the same checks as before, and watchFrom is read back (the persisted
		// give-up clock, I-A).
		const rec = parseOpen(o);
		if (rec) st[field] = rec;
		// Rewritten at once without the record (REVIEW-2), or the same line was logged on every tick until the cursor moved.
		else { log("triage: state file names an open investigation that is not a valid submission id; dropped"); rewrite = true; }
	}
	// Incident records (task 3b): only well-formed ones are kept (a bad entry is dropped, never the whole state: losing the
	// cursor and the seen list would be worse than losing one key's counter). A file written before task 3b has none.
	const inc = v.incidents;
	if (inc && typeof inc === "object" && !Array.isArray(inc)) {
		const keep: Record<string, IncidentRecord> = {};
		for (const k of Object.keys(inc)) {
			const r = inc[k];
			if (!INCIDENT_KEY_RE.test(k) || !r || typeof r !== "object" || !Number.isSafeInteger(r.n) || r.n < 1 || r.n > INCIDENT_N_MAX || typeof r.at !== "string") continue;
			keep[k] = { n: r.n, at: r.at.slice(0, 40), ...(typeof r.last === "string" ? { last: r.last.slice(0, 300) } : {}) };
		}
		if (Object.keys(keep).length) st.incidents = keep;
	}
	const rids = parseRecoveryIds(v.recoveries); // incon M3: window-id-shaped strings only, bounded
	if (rids.length) st.recoveries = rids;
	if (rewrite) saveTriageState(st);
	return st;
}
/** Write the state through a temporary file and a rename (atomic on one file system), so a killed container or a
 *  full volume leaves the old file or the new one, never a truncated one (E059). */
function saveTriageState(st: TriageState) {
	const tmp = `${TRIAGE_STATE}.tmp`;
	writeFileSync(tmp, JSON.stringify(st));
	renameSync(tmp, TRIAGE_STATE);
}
// triagePlan (what the next investigation takes, and the state to save) and TRIAGE_BATCH live in triage-open.ts since
// fix round 2, beside the lane rule that chooses between them, so both can be tested without a Harness.
/** Read the state. A missing file is a first start: a fresh state, saved at once. A file that cannot be read or is
 *  not a valid state used to give a fresh "now" on EVERY tick without being rewritten, so no alert was ever newer
 *  and triage stayed off, silently, until someone deleted the file (E059). Now it is logged and replaced, and the
 *  next tick reads the replacement; alerts from before the replacement are not investigated. A read error other than
 *  a missing file (EIO, EMFILE, EACCES) skips this tick and keeps the file (REVIEW-3): it may be transient, and a
 *  replacement would throw away the cursor, the seen list and an open investigation. It is logged on every tick. */
function triageState(): TriageState {
	const fresh = (): TriageState => ({ lastAt: new Date().toISOString(), seen: {} });
	let raw: string;
	try { raw = readFileSync(TRIAGE_STATE, "utf8"); }
	catch (e: any) {
		if (e?.code !== "ENOENT") throw new Error(`state file unreadable (${String(e?.code ?? e?.message ?? e).slice(0, 80)}); this tick is skipped, the file is kept`);
		const st = fresh();
		saveTriageState(st);
		return st;
	}
	const st = parseTriageState(raw);
	if (st) return st;
	log("triage: state file is empty or malformed; replaced with a fresh state (alerts before now are not investigated)");
	const replaced = fresh();
	saveTriageState(replaced);
	return replaced;
}
/** Post an investigation's outcome (settle()'s result) to the Watch feed (duty "triage") and as a notification.
 *  Returns the report's SUMMARY line (one line, at most 200 characters) when it finished with one, else undefined: the
 *  caller keeps it as the incident key's previous verdict (R4). */
async function postTriageReport(r: any, subId: unknown, opts: { late?: boolean; conv?: string; report?: string } = {}): Promise<string | undefined> {
	const body = r.status === "done" && r.answer ? String(r.answer) : `investigation did not finish (${r.status}${r.reason ? `: ${r.reason}` : ""}; submission ${subId})`;
	// I1: a report that arrives after the 15-minute wait gave up says so first, in one plain line.
	const report = opts.late ? `${LATE_LINE}\n${body}` : body;
	// H01 (F03): the report is model text that can quote guest output, and it is the only Watch-feed item not written by
	// a duty (duties.ts passes all of theirs through feedText). Controls are made visible here too, but its lines are
	// kept (printableLines keeps LF), so the SUMMARY line below and the readers still see the report's structure.
	// M6: the last line names the conversation, so the owner can go from the report to its transcript (code-written name).
	const conv = typeof opts.conv === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(opts.conv) ? opts.conv : undefined;
	const clean = printableLines(scrubAll(report)).slice(0, 2400) + (conv ? `\nConversation: ${conv}` : "");
	await harness.commit(async (tx: any) => {
		const feed = await tx.doc(Feed);
		feed.items.push({ at: new Date().toISOString(), duty: "triage", level: "info", text: clean, ...(conv ? { conv } : {}) });
		if (feed.items.length > 300) feed.items.splice(0, feed.items.length - 300);
	}, context);
	const first = (clean.match(/SUMMARY:\s*(.+)/)?.[1] ?? clean.split("\n")[0]).slice(0, 200);
	// W0.6: duty "diagnosis" and level info ride along, so the phone's push is titled "info: diagnosis" (broker allow-list).
	// Roadmap 2.3, ruling C: in "on" an incident report's own triage sends no diagnosis push (the report push replaces it).
	if (!(opts.report && REPORTS === "on"))
		await brokerPost({ url: BROKER_URL, token: BROKER_TOKEN }, "notify", notifyBody("diagnosis", "info", "vmh000 diagnosis", first)).catch(() => undefined);
	log(`triage: report posted (${r.status}): ${first}`);
	const summary = r.status === "done" && r.answer ? clean.match(/SUMMARY:\s*(.+)/)?.[1]?.trim().slice(0, 200) : undefined;
	return summary || undefined;
}
/** The state with `key`'s previous verdict set to `summary` (unchanged when there is no key or no summary). */
function withVerdict(st: TriageState, key: string | undefined, summary: string | undefined): TriageState {
	if (!key || !summary) return st;
	const cur = st.incidents?.[key];
	return { ...st, incidents: withIncident(st.incidents, key, { n: cur?.n ?? 1, at: new Date().toISOString(), last: summary }) };
}

/**
 * THE SEAM (task 3b; task 4b calls it for its own batches, e.g. a recovery check): submit one batch of Watch-feed items to
 * a fresh per-incident conversation in `lane`, and return at once. It does NOT wait for the answer (since fix round 2):
 * the run is recorded as the lane's open investigation, and later ticks post its report through checkOpen (marked late
 * when it settles more than 15 min after submission). Call it only from inside triageTick (triageBusy held). It never
 * touches the cursor or the seen list: those are in `after`, which the caller computes (nextBatch's plan.next for new
 * alerts; `after = current` for a batch that did not come from the plan, e.g. 4b's recovery check).
 *
 * TWO CALLS IN ONE TICK: pass the first call's RETURN value as the second call's `current`, and base its `after` on it
 * (triageTick keeps `st = await investigateBatch(...)` for that). A stale `current` is made harmless anyway (fix round 3,
 * I-B): the seam re-reads the state file, refuses a lane the FILE says is busy, and merges what the file holds into what
 * it writes (mergeOnDisk: open records of either lane, seen entries and incident counters survive), so one caller cannot
 * erase another lane's open record. The cursor cannot be merged: a stale `after` may move it back (alerts are then
 * looked at again, and found in `seen`).
 *
 * @param batch the items to investigate (at, duty, text; scope is read for the incident key), oldest first, at least one
 * @param waiting how many further alerts wait for a later investigation (shown as one line; 0 leaves it out)
 * @param current the state that is ON DISK NOW: rewritten (merged with the file) first, to prove the file can be written
 *   (nothing is submitted until it can be: otherwise each tick would submit the same alerts again). Its `lane` must be free.
 * @param after the state to keep once the batch is submitted (the incident counter and the lane's open record are added)
 * @param lane "urgent" (the guard duty's alerts: triage-open.ts laneOf) or "ordinary"; one open run per lane
 * @returns the state it saved: after + counter + the lane's open record; `current` unchanged for an empty batch
 * Throws when the lane already holds an open investigation (N4: a second run would overwrite the record and its report
 * would be lost), or when the conversation cannot be made or the submission fails (the state is then still `current`).
 */
async function investigateBatch(batch: any[], waiting: number, current: TriageState, after: TriageState, lane: Lane = "ordinary"): Promise<TriageState> {
	if (!batch.length) return current;
	const field = laneField(lane);
	// I-B: the file is the truth, not the caller's objects (which may be stale).
	let disk: TriageState | undefined;
	try { disk = parseTriageState(readFileSync(TRIAGE_STATE, "utf8")); } catch { disk = undefined; }
	if (current[field] || after[field] || disk?.[field]) throw new Error(`an investigation is still open in the ${lane} lane`);
	current = mergeOnDisk(current, disk);
	after = mergeOnDisk(after, disk);
	saveTriageState(current);
	const key = incidentKey(batch[0]);
	const rec = after.incidents?.[key];
	// R4: the previous verdict for this key, or none. The context block quotes it as one line.
	const prev = rec?.last ? { key, summary: rec.last } : null;
	// R3: the next free number for this key. Names already in the store are skipped (a state file replaced after
	// corruption restarts the counter; an old transcript must never receive a new incident).
	const names = await namesMap();
	let n = (rec?.n ?? 0) + 1;
	while (n <= INCIDENT_N_MAX && Object.hasOwn(names, incidentName(key, n))) n++;
	if (n > INCIDENT_N_MAX) throw new Error(`incident numbers for ${key} are used up`);
	const name = incidentName(key, n);
	const alerts: TriageAlert[] = batch.map((i) => ({ at: String(i.at), duty: String(i.duty), text: String(i.text) }));
	// The context block (triage-context.ts): each failed read is "unavailable" there; if the whole call throws, every
	// section reads "unavailable" (R7) rather than triage being skipped. scrubShapes as every read tool's output is.
	// timeoutMs (M7): a hung broker read becomes "unavailable" after 15 s instead of holding the tick for 4 minutes.
	let ctx: string;
	// Roadmap 3.3: the context also gets each item's ledger fingerprint and scope (the CONFIRMED MEMORY section's match).
	const ctxAlerts = batch.map((i) => ({ at: String(i.at), duty: String(i.duty), text: String(i.text), ...(typeof i.fp === "string" ? { fp: i.fp } : {}), ...(typeof i.scope === "string" ? { scope: i.scope } : {}) }));
	// RSI R0: the world record starts beside the context read and is never awaited; attached to the submission below.
	// RSI R1 E6: it keeps the batch's alerts (same order as the prompt's) with their scopes and fingerprints.
	const world = worldFor(name, ctxAlerts);
	// Task 5: the alerts of this investigation, for memory_draft's grounding (bounded: the oldest names go first).
	investigationAlerts.set(name, ctxAlerts.map(alertOf));
	while (investigationAlerts.size > INVESTIGATIONS_KEPT) investigationAlerts.delete(investigationAlerts.keys().next().value!);
	// Task 5 (ambition 1): each memory entry's computed fix check rides on its own context line (the last computation).
	// Fix round 1 (I4): the batch's own alerts that fit an entry and came after its fix (and after the snapshot) are counted on
	// top, so the alert that IS the recurrence is never shown "0 since".
	const batchSightings = ctxAlerts.map((a) => ({ ...alertOf(a), at: Date.parse(a.at) }));
	const fixWords = (id: string, entry?: import("./memory-view.ts").MemoryEntryView) => {
		const x = memoryInsightNow?.byId[id];
		if (!x) return undefined;
		return fixHoldWords(entry ? fixHoldWithBatch(x.hold, entry, batchSightings, memoryInsightNow!.at) : x.hold);
	};
	try { ctx = await triageContext({ url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 }, ctxAlerts, prev, brokerGet, TRIAGE_CONTEXT_MAX, fixWords); }
	catch (e: any) { log(`triage: context block failed, submitting with every section unavailable: ${String(e?.message ?? e).slice(0, 160)}`); ctx = unavailableContext(); }
	const prompt = triagePrompt(alerts, waiting, scrubShapes(ctx));
	const conv: any = await conversationByName(name, true);
	// Before the first model call, or its calls are classed "owner" until the classifier's names cache refreshes.
	classOfCall.register(name, Number(conv.id));
	const sub = await conv.submit({ type: "input", content: prompt } as any, context);
	world.attach(String(sub.id));
	// Saved only now that the investigation is submitted (E005): if the conversation or the submission failed, the
	// same alerts are taken again at the next tick instead of being marked seen and lost.
	const now = new Date().toISOString();
	const open: TriageOpen = { id: Number(sub.id), n: batch.length, key, conv: name, since: now, watchFrom: now };
	const saved: TriageState = { ...after, incidents: withIncident(after.incidents, key, { n, at: now, ...(rec?.last ? { last: rec.last } : {}) }), [field]: open };
	saveTriageState(saved);
	log(`triage: investigating ${batch.length} alert(s)${waiting ? ` (${waiting} more waiting)` : ""} in ${name} (${lane} lane), submission ${sub.id}`);
	return saved;
}
/** Open records this process has seen (its first sight re-stamps the give-up clock: stampOpen), failed status reads in a
 *  row, and "waiting" lines logged, by submission id (N1, N2, N6). The clock itself (watchFrom) is persisted in the state
 *  file (I-A); only "seen by this process" is in memory, so a restart gives a resumed run its full 45 minutes. */
const openSeen = new Set<number>(), openReadFailures = new Map<number, number>(), openBusyLogged = new Set<number>();
async function triageTick() {
	if (triageBusy || process.env.TRIAGE_OFF === "1") return;
	triageBusy = true;
	// Final review I3: in "observe" the reports step is started at the END of the tick (after the triage submission) and
	// not awaited, so it adds no delay to triage; set below once the incidents step has given its windows.
	let observeStep: (() => Promise<Report[]>) | undefined;
	try {
		let st = triageState();
		// Roadmap 2.3: the reports side file is read before the open runs are checked, so an investigation for a report that
		// settles on the first tick after a restart still finds its report (reportsSide.subs) and sends no diagnosis push.
		if (REPORTS !== "off" && !reportsSide) {
			try { reportsSide = loadSide(REPORTS_SIDE, log, Date.now()); }
			catch (e: any) { log(`reports: side file unreadable this tick: ${String(e?.message ?? e).slice(0, 120)}`); }
		}
		// Open investigations, one per lane (fix round 2): one left by a restart (E061) or one still running. While a
		// lane's run is queued or placed, that lane starts nothing new (its alerts stay pending). Once it has settled, its
		// report is posted (marked late when it took more than 15 min) and its SUMMARY becomes its key's verdict; after
		// OPEN_GIVE_UP_MS it is aborted and reported as not finished (triage-open.ts checkOpen).
		for (const lane of ["urgent", "ordinary"] as Lane[]) {
			const field = laneField(lane);
			let open = st[field];
			if (!open) continue;
			// I-A/N1/N2: the give-up clock is (re)set when THIS process first sees the record, or when it has none; it is saved
			// below and read back from the file on later ticks, so it holds for as long as the run is open.
			const stamped = stampOpen(open, !openSeen.has(open.id), Date.now());
			openSeen.add(open.id);
			if (stamped.changed) { open = stamped.open; st = { ...st, [field]: open }; }
			// Prove the state file can be written first: if clearing the record afterwards failed, every tick would post
			// the same report and notification again. Until it can be written, nothing is posted.
			saveTriageState(st);
			const rec = open;
			const outcome = await checkOpen(rec, {
				status: async (id) => {
					const sub: any = await harness.submission(posInt(id, "triage submission id") as any, context);
					return sub ? String(((await sub.status(context)) as any)?.status ?? "") || undefined : undefined;
				},
				finish: async (id) => {
					const sub: any = await harness.submission(posInt(id, "triage submission id") as any, context);
					const record: any = await sub.status(context);
					const conv = await harness.conversation(posInt(record.conversationId, "conversation id") as any, context);
					if (!conv) throw new Error("its conversation is gone");
					log(`triage: finishing investigation ${id} (${rec.n} alert(s), ${lane} lane)`);
					return settle(conv, sub, 5);
				},
				// Roadmap 2.3: a submission made for an incident report (reportsSide.subs) hands its answer to that report.
				post: async (r, id, o) => {
					const rep = reportsSide?.subs[String(id)];
					const v = await postTriageReport(r, id, { ...o, ...(rep ? { report: rep } : {}) });
					if (rep) reportAnswer(rep, id, r, rec.conv);
					return v;
				},
				// pi-durable's public Conversation.abort() (harness/types.d.ts): withdraws queued inputs and aborts the
				// conversation's ordinary tasks, then waits until it is idle; bounded here so a slow abort cannot hold the tick.
				abort: async (o) => {
					const conv: any = o.conv ? await conversationByName(o.conv, false) : undefined;
					if (!conv) return "not stopped (its conversation is unknown)";
					try { return await withTimeLimit(conv.abort(context).then(() => "aborted"), 60_000, "abort"); }
					catch { return "abort requested (not idle within 60 s)"; }
				},
				failedRead: (id) => { const n = (openReadFailures.get(id) ?? 0) + 1; openReadFailures.set(id, n); return n; },
				readOk: (id) => { openReadFailures.delete(id); },
				log, now: () => Date.now(),
			});
			if (outcome.kind === "busy") {
				if (!openBusyLogged.has(rec.id)) { openBusyLogged.add(rec.id); log(`triage: ${rec.conv ?? `submission ${rec.id}`} still running; the ${lane} lane waits for it`); }
				continue;
			}
			openReadFailures.delete(rec.id); openBusyLogged.delete(rec.id); openSeen.delete(rec.id);
			const { [field]: _done, ...rest } = st;
			st = withVerdict(rest as TriageState, rec.key, outcome.verdict);
			saveTriageState(st);
		}
		const f = ((await harness.snapshot(Feed as any, context)) as any) ?? { items: [], status: {} };
		// Task 4b (incidents-wire.ts; rulings R1-R5): windows from the lock and plans (read every tick, i.e. every 60 s),
		// then the feed folded into them. In "on" the folded alerts are masked in the list nextBatch sees; in "observe" and
		// "off" the list is the feed as before. The state is saved BEFORE anything can move the triage cursor; if the
		// incidents step fails in any way, this tick triages the whole feed (folding less is always the safe direction).
		let triageItems: any[] = f.items as any[];
		let inc: IncidentsState | undefined, incPlans: unknown;
		try { const r = await incidentsTick(f.items as any[]); inc = r.state; triageItems = r.triageItems; incPlans = r.plans; }
		catch (e: any) { inc = undefined; triageItems = f.items as any[]; log(`incidents: step failed, every alert is triaged this tick: ${String(e?.message ?? e).slice(0, 160)}`); }
		// Roadmap 2.3 (reports-wire.ts): the incident reports, after the incidents step, whose windows they read. A tick whose
		// incidents step failed runs no reports step (a maintenance report is never converted on a failed read; the new feed
		// items wait for the next tick, the cursor is not moved). A failed reports step leaves the whole feed to triage.
		// Final review I3: the step runs behind its own busy flag (reportsRunner). In "on" it is awaited for at most
		// REPORTS_STEP_MAX_MS (a slow or hung broker then leaves the whole feed to triage this tick, the step finishing in the
		// background); in "observe" it starts after this tick's triage submission (finally below) and is never awaited.
		// The incidents step's /v1/plans read is passed on, so a tick reads the plans once.
		let repReports: Report[] | undefined;
		if (REPORTS === "on" && inc) { const incNow = inc; repReports = await reportsRunner.run(() => reportsStep(f, incNow, incPlans)); }
		else if (REPORTS === "observe" && inc) { const incNow = inc; observeStep = () => reportsStep(f, incNow, incPlans); }
		if (REPORTS === "on" && repReports) {
			// "on": alerts a report holds are masked (their report is triaged as one batch); one report batch per tick, first.
			triageItems = selectForTriageWithReports("on", triageItems, repReports);
			// Final review M8: alerts of a dropped report ask were masked, so the cursor has moved past them; now that the
			// reports step has released them (side.rewind), move the cursor back over them so normal triage takes them.
			const rewind = reportsSide?.rewind ?? [];
			if (rewind.length) {
				const rw = rewindTriage(triageItems, releasedKeys(repReports, rewind), st); // the list nextBatch sees
				if (rw !== st) { st = rw; saveTriageState(st); log(`reports: triage cursor moved back over the alerts of ${rewind.join(", ")} (ask dropped)`); }
				const { rewind: now_, ...rest } = reportsSide!;
				const still = (now_ ?? []).filter((x) => !rewind.includes(x));
				reportsSide = { ...rest, ...(still.length ? { rewind: still } : {}) }; saveSideLogged();
			}
			const submitted = await reportTriageSubmit(st, repReports);
			if (submitted) { st = submitted; return; }
		}
		// One new submission per tick: the urgent lane (guard, containment) first when it is free, then the ordinary lane.
		const pick = nextBatch(triageItems, st, Date.now());
		// Recovery checks that are due (incidents-wire.ts runRecovery), before the early return below (no new alerts is the
		// normal state 10 minutes after a window). Fix round 1 (I2): a recovery batch takes the ordinary lane only on a tick
		// that picked nothing else (recoveryMayTake), so a fresh hardware-critical alert (ordinary lane) is never kept
		// waiting behind it; once it has been passed over RECOVERY_PASS_MAX ticks in a row it goes ahead of new ordinary
		// alerts, but still never ahead of an alert that never folds. Observe/off/all-clear outcomes need no lane.
		let recoveryWaiting = false; // a due recovery check waits for the ordinary lane this tick (N2's pass-over count)
		if (inc && recoveryDue(inc, Date.now()).length) {
			const l = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
			const rec = await runRecovery(inc, INCIDENTS, l, f.status ?? {}, Date.now(), {
				// N3: the alerts the pick left waiting count too (a hardware-critical alert over the batch size).
				laneFree: () => recoveryMayTake({ ordinaryOpen: !!st.open, pickLane: pick.lane, pickTodo: pick.plan?.todo ?? [], pickWaiting: pick.plan?.left ?? [], passed: recoveryPassed }),
				// The seam (task 3b): current = the state as it is now (TWO CALLS IN ONE TICK rule); after = the same plus this
				// window's id in `recoveries` (M3), so the open record and the id are written in ONE save after the submission.
				investigate: async (batch, w) => { st = await investigateBatch(batch, 0, st, { ...st, recoveries: withRecoveryId(st.recoveries, w.id) }, "ordinary"); },
				// M3: a window whose batch is already recorded (a restart after the seam's save, before the incidents save).
				submittedBefore: (w) => !!st.recoveries?.includes(w.id),
				log,
			});
			saveIncidents(INCIDENTS_STATE, rec.state);
			for (const text of rec.posts) await postIncidentLine(text);
			if (rec.submitted) { recoveryPassed = 0; return; } // one submission per tick: new ordinary alerts wait for the next one
			recoveryWaiting = rec.waiting;
			if (!recoveryWaiting) recoveryPassed = 0;
		} else recoveryPassed = 0;
		if (!pick.lane || !pick.plan) { if (pick.plan?.changed) saveTriageState(pick.plan.next); return; }
		// The prompt text lives in triage-prompt.ts, shared with the eval harness (Wave 1.4), which re-renders it.
		// The return value is the state now on disk: a later seam call in this tick (4b) must build on it (I-B).
		st = await investigateBatch(pick.plan.todo, pick.plan.waiting, st, pick.plan.next, pick.lane);
		// N2: a waiting recovery was passed over only now that the ordinary lane really went to another batch (a throw above
		// skips this: the count holds). An urgent pick or a busy run is not a pass-over.
		recoveryPassed = nextPassed(recoveryPassed, { waiting: recoveryWaiting, submitted: false, otherTook: pick.lane === "ordinary" });
	} catch (e: any) {
		log(`triage: ${String(e?.message ?? e).slice(0, 200)}`);
	} finally {
		triageBusy = false;
		if (observeStep) reportsRunner.start(observeStep); // I3: observe, after the submission, not awaited
	}
}
/** Step 1 of the incidents (task 4b): read the lock and the plans (15 s each; a failed read is undefined, never
 *  "not held", which would close the windows), update the windows, fold the feed, save the state. Returns the saved
 *  state and the list for nextBatch (masked under "on"); throws when the state cannot be read or written. */
/** In memory (fix round 1): the lock/plan read health (I1: after READ_FAIL_MAX failed ticks in a row no new alert folds;
 *  failures logged at most every 10 min) and how many ticks in a row a due recovery was passed over by a fresh pick (I2).
 *  A restart starts both at zero: the read stop then comes 5 ticks later, the recovery waits up to 3 more ticks. */
let readHealth: ReadHealth = freshReadHealth();
let recoveryPassed = 0;
async function incidentsTick(items: any[]): Promise<{ state: IncidentsState; triageItems: any[]; plans: unknown }> {
	const prev = loadIncidents(INCIDENTS_STATE, log);
	const cfg = { url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 };
	const [lock, plans] = await Promise.all([brokerGet(cfg, "lock").catch(() => undefined), brokerGet(cfg, "plans").catch(() => undefined)]);
	const plansOk = Array.isArray(plans);
	const health = noteReads(readHealth, lock !== undefined, plansOk, Date.now());
	readHealth = health.health;
	if (health.log) log(health.log);
	const step = incidentStep(prev, lock as any, plansOk ? plans as any[] : undefined, items, INCIDENTS, Date.now(), { foldNew: health.foldNew });
	// Saved every tick (the file is small): a malformed file read as empty is replaced at once instead of being logged
	// on every tick until a window opens.
	saveIncidents(INCIDENTS_STATE, step.state);
	// plans (final review I3): this tick's /v1/plans read, handed to the reports step (undefined when it failed).
	return { state: step.state, triageItems: step.triageItems, plans: plansOk ? plans : undefined };
}
/** The all-clear line of a recovery check (incidents-wire.ts ALL_CLEAR): one info item in the Watch feed, duty
 *  "incidents"; no notification (an all clear needs no action). Its text is code-written plus the lock's op or the
 *  plan's verb (scrubbed one line), never alert or guest text. */
async function postIncidentLine(text: string) {
	try {
		await harness.commit(async (tx: any) => {
			const feed = await tx.doc(Feed);
			feed.items.push({ at: new Date().toISOString(), duty: "incidents", level: "info", text: printableLines(scrubAll(text)).slice(0, 300) });
			if (feed.items.length > 300) feed.items.splice(0, feed.items.length - 300);
		}, context);
		log(`incidents: ${text}`);
	} catch (e: any) { log(`incidents: could not post "${text.slice(0, 120)}": ${String(e?.message ?? e).slice(0, 120)}`); }
}
// ---- Roadmap 2.3: incident reports (reports.ts engine, reports-wire.ts wiring) ----
/** The side file (feed cursor, triage asks and submissions), held in memory once read (only triageTick and the seam's
 *  post callback change it, both inside a triage tick) and written whole after each change. Undefined until first read. */
let reportsSide: Side | undefined;
/** Triage answers for reports (report id -> cause lines, null = none), consumed by the next reports step. In memory: an
 *  answer that arrives is handed over within one tick; a submission still open at a restart finds its report again
 *  through reportsSide.subs (persisted), so its answer is not lost. */
const reportAnswers = new Map<string, string[] | null>();
/** Roadmap 3.3: the memory citations of each report's triage answer (reports-wire.ts applies them with the answer). */
const reportCited = new Map<string, Citation[]>();
/** Task 5: the incident conversation (and submission) behind each report's answer, for its contradiction drafts. */
const reportCitedSource = new Map<string, { conversation: string; submission?: number }>();
/** The askTriage promises still waiting, by report id (in memory; after a restart the answer goes to reportAnswers). */
const reportWaiters = new Map<string, (lines: string[] | null) => void>();
/** Failed submissions of the first ask in a row (in memory): after REPORT_ASK_FAILS_MAX the ask is dropped (cause none),
 *  so one report that cannot be submitted never blocks triage for good. */
let reportAskFails = 0;
const REPORT_ASK_FAILS_MAX = 5;
/** The incidents windows the last reports step was given (a converted maintenance report's ask checks them). */
let reportsWindows: readonly { id: string }[] = [];
const saveSideLogged = () => { try { if (reportsSide) saveSide(REPORTS_SIDE, reportsSide); } catch (e: any) { log(`reports: side file not saved: ${String(e?.message ?? e).slice(0, 120)}`); } };
/** Final review I3: one reports step at a time, bounded in "on", detached in "observe" (reports-wire.ts). */
const reportsRunner = createReportsRunner<Report[]>(withTimeLimit, log);
/** Final review M8: a report ask dropped without a batch: its id goes to side.dropped (persisted; in memory until the side
 *  file is loaded), so the next reports step releases its alerts and the next "on" tick rewinds the cursor over them. */
let droppedMem: string[] = [];
const noteDropped = (id: string) => {
	if (reportsSide) { reportsSide = { ...reportsSide, dropped: [...new Set([...(reportsSide.dropped ?? []), id])] }; saveSideLogged(); }
	else droppedMem = [...new Set([...droppedMem, id])];
};
const settleAsk = (id: string, lines: string[] | null) => { const w = reportWaiters.get(id); reportWaiters.delete(id); w?.(lines); };

/** One reports step (reports-wire.ts reportsTick): the new feed items since the cursor, the incidents windows, the ledger
 *  and the duty statuses; broker reads and writes through the agent's broker client (15 s each). The cursor is saved only
 *  after the step worked, so a failed step presents the same items again. Returns the reports for the triage selection. */
async function reportsStep(f: any, inc: IncidentsState, plans?: unknown): Promise<Report[]> {
	const now = Date.now();
	reportsSide ??= loadSide(REPORTS_SIDE, log, now);
	const { items, side } = feedSince((f.items ?? []) as any[], reportsSide);
	const state = loadReports(REPORTS_STATE, log);
	const ledger = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
	const cfg = { url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 };
	reportsWindows = inc.windows;
	// M8: the asks dropped since the last step (side file, plus any noted before it was loaded).
	const dropped = [...new Set([...(reportsSide.dropped ?? []), ...droppedMem])];
	const next = await reportsTick({
		state, mode: REPORTS, items, windows: inc.windows, ledger, status: f.status ?? {},
		// /v1/plans: the incidents step's read of this tick when it worked (read seconds ago), else a fresh read.
		get: (path) => (path === "/v1/plans" && Array.isArray(plans) ? Promise.resolve(plans) : brokerGet(cfg, path.replace(/^\/v1\//, ""))),
		post: (verb, body) => brokerPost(cfg, verb, body),
		// Throws on an unreadable or empty list (vmNamesFrom): the cause check then keeps nothing (fail closed).
		vms: async () => vmNamesFrom(await brokerGet(cfg, "vms")),
		// Failed plans finished after reports started, at most a day back (older ones are not news; the key dedup covers repeats).
		since: Math.max(reportsSide.since, now - 24 * 3600_000),
		askTriage: askReportTriage, answers: reportAnswers, cited: reportCited, citedSource: reportCitedSource,
		// Task 5 (ambition 4): a contradicted entry gets a supersede DRAFT for the owner's Touch ID (never memory by itself).
		memoryDraft: (body) => brokerPost(cfg, "memory/drafts", body), contraPending, draftKeys: memoryKeys,
		// Ruling D: an ordinary info-level notice (the broker shows it on the Mac and never pushes it); never "incident…".
		notifyMac: (title) => { brokerPost(cfg, "notify", notifyBody("self", "info", title, MAC_CLOSE_TEXT)).catch(() => undefined); },
		log, save: (s) => saveReports(REPORTS_STATE, s), dropped,
	}, now);
	reportsSide = { ...reportsSide, ...(side.cursor ? { cursor: side.cursor } : {}) };
	if (dropped.length) {
		// M8: released by this step (saved with the reports): hand them to the next "on" tick's cursor rewind.
		// Only the ids this step applied leave `dropped` (a drop noted meanwhile, by a tick that ran while this step was
		// still going after its deadline, waits for the next step).
		const { dropped: before, ...rest } = reportsSide;
		const still = (before ?? []).filter((x) => !dropped.includes(x));
		reportsSide = { ...rest, ...(still.length ? { dropped: still } : {}), rewind: [...new Set([...(reportsSide.rewind ?? []), ...dropped])] };
		droppedMem = droppedMem.filter((x) => !dropped.includes(x));
	}
	saveSideLogged();
	if (REPORTS === "on") reportsLastOk = Date.now();
	return next.reports;
}

/** reports-wire.ts askTriage ("on"): queue the report for one triage batch (persisted in the side file; triageTick submits
 *  it when its lane is free) and resolve with the answer's cause lines once it is posted. A converted maintenance report
 *  whose window the incidents step still holds is left to that window's recovery check when AGENT_INCIDENTS is "on"
 *  (one investigation of the same alerts, not two): its cause is then none. */
function askReportTriage(r: Report): Promise<string[] | null> {
	if (r.windowId && INCIDENTS === "on" && reportsWindows.some((w) => w.id === r.windowId)) {
		log(`reports: ${r.id} is left to its maintenance window's recovery check (incidents on); no triage of its own`);
		return Promise.resolve(null);
	}
	// (reportsStep loads the side file before the tick that calls this, so it is always there; if not, the report's alerts
	// are released through the in-memory list, final review M8.)
	if (!reportsSide) { noteDropped(r.id); return Promise.resolve(null); }
	reportsSide = { ...reportsSide, asks: [...reportsSide.asks.filter((x) => x !== r.id), r.id] };
	saveSideLogged();
	settleAsk(r.id, null); // an earlier ask of the same report still waiting gets "no answer"; the new one replaces it
	return new Promise((res) => reportWaiters.set(r.id, res));
}

/** Submit one waiting report ask (at most one per tick; reports-wire.ts pickAsk: urgent-lane asks first, the first whose
 *  lane is free, so a guard ask never waits behind a busy ordinary lane). Returns the triage state saved by the seam when a
 *  batch was submitted, else undefined (no ask, its lane busy, or the submission failed: logged, retried next tick, dropped
 *  after REPORT_ASK_FAILS_MAX failures in a row). Asks whose report is gone or has nothing to investigate are dropped. */
async function reportTriageSubmit(st: TriageState, reports: readonly Report[]): Promise<TriageState | undefined> {
	if (!reportsSide?.asks.length) return undefined;
	const choice = pickAsk(reportsSide.asks, reports, (lane) => !!st[laneField(lane)]);
	const remove = (ids: string[]) => { reportsSide = { ...reportsSide!, asks: reportsSide!.asks.filter((x) => !ids.includes(x)) }; saveSideLogged(); };
	if (choice.drop.length) { remove(choice.drop); for (const id of choice.drop) { settleAsk(id, null); log(`reports: triage of ${id} dropped: its report is gone or holds no alert`); } }
	if (!choice.pick) return undefined;
	const { id, batch: b } = choice.pick;
	try {
		const saved = await investigateBatch(b.items, b.waiting, st, st, b.lane);
		const sub = saved[laneField(b.lane)]?.id;
		remove([id]);
		if (sub !== undefined) { reportsSide = { ...reportsSide!, subs: { ...reportsSide!.subs, [String(sub)]: id } }; saveSideLogged(); }
		reportAskFails = 0;
		log(`reports: ${id} sent to triage (${b.items.length} alert(s), ${b.lane} lane)`);
		return saved;
	} catch (e: any) {
		reportAskFails++;
		log(`reports: triage of ${id} not submitted (${reportAskFails}/${REPORT_ASK_FAILS_MAX}): ${String(e?.message ?? e).slice(0, 160)}`);
		if (reportAskFails >= REPORT_ASK_FAILS_MAX) { remove([id]); settleAsk(id, null); reportAskFails = 0; noteDropped(id); log(`reports: triage of ${id} dropped: submission kept failing; its alerts go to normal triage`); }
		return undefined;
	}
}

/** A report's triage answer, posted by the seam: its CAUSE lines (cleaned as the Watch-feed report is) go to the next
 *  reports step, which keeps only the lines checkCause accepts. A run that did not finish gives no cause. */
function reportAnswer(reportId: string, subId: unknown, r: any, conv?: string) {
	const lines = r?.status === "done" && r?.answer ? causeLines(printableLines(scrubAll(String(r.answer)))) : null;
	// Roadmap 3.3: the citations are read from the WHOLE cleaned answer (the model may cite in EVIDENCE or CAUSE); only ids and
	// the two fixed words are kept.
	if (r?.status === "done" && r?.answer) reportCited.set(reportId, citations(printableLines(scrubAll(String(r.answer)))));
	// Task 5: the investigation behind the answer, named as a contradiction draft's source.
	const sub = Number(subId);
	if (typeof conv === "string" && conv) reportCitedSource.set(reportId, { conversation: conv, ...(Number.isSafeInteger(sub) && sub > 0 ? { submission: sub } : {}) });
	reportAnswers.set(reportId, lines);
	settleAsk(reportId, lines);
	if (reportsSide) { const { [String(subId)]: _gone, ...subs } = reportsSide.subs; reportsSide = { ...reportsSide, subs }; saveSideLogged(); }
}

setInterval(() => { triageTick().catch(() => {}); }, 60_000).unref();
// Roadmap 3.6 (Task 5): explain, unasked, what is new and untriaged (background class; at most 30 a day, never 00:30-03:00).
setInterval(() => { explainEngine?.preExplainTick().catch((e: any) => log(`explain: pre-explaining failed: ${String(e?.message ?? e).slice(0, 120)}`)); }, 60_000).unref();

// ---- Roadmap 3.3 Task 5: the incident memory's computed figures (memory-insight.ts) ---------------------------------------
// Every MEMORY_INSIGHT_MS: the current entries (GET /v1/memory), the alert ledger, the reports state and the entries' plan
// records give each entry its fix check, the possibly-obsolete flag and the reports that contradicted it. The Memory tab and
// the triage context read the last result. A fix that may NOT hold raises ONE supersede draft of its entry for the owner's
// Touch ID per entry and fix time (memory-insight.ts fileFixHoldSuggestions: its refusal rules, keys in MEMORY_DRAFT_KEYS,
// shared with the reports tick's contradiction drafts, so a restart does not file one again); nothing else is done: no push,
// no alert, no ledger change, no plan. A failed computation keeps the previous result and logs one line.
const MEMORY_INSIGHT_MS = 10 * 60_000;
const MEMORY_DRAFT_KEYS = "/data/memory-drafts.json";
const memoryKeys = draftKeysAt(MEMORY_DRAFT_KEYS);
/** Contradictions waiting for a supersede draft (reports-wire.ts fileContradictions; in memory). */
const contraPending = new Map<string, PendingContradiction>();
let memoryInsightNow: import("./ui.ts").MemoryInsightSnapshot | null = null;
async function memoryInsightTick() {
	const cfg = { url: BROKER_URL, token: BROKER_TOKEN, timeoutMs: 15_000 };
	const f = memoryFacts(await brokerGet(cfg, "memory"));
	if (f.error) throw new Error("the memory answer was malformed");
	const ledger = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
	let reports: unknown = null;
	try { reports = loadReports(REPORTS_STATE, () => undefined).reports; } catch { reports = null; }
	const plans = await readPlanFacts(f.entries.flatMap((e) => e.plans), (v) => brokerGet(cfg, v), PLAN_READS_ALL_MAX, memoryPlanCache);
	const now = Date.now();
	// Coverage starts when reports were switched on (the side file's since), or later at the oldest report kept.
	const byId = entryInsights(f.entries, { ledger, reports, plans, now, coveredFrom: reportsCoveredFrom() });
	memoryInsightNow = { at: now, byId };
	await fileFixHoldSuggestions(f.entries, byId, reports, { keys: memoryKeys, post: (body) => brokerPost(cfg, "memory/drafts", body), log, now, open: { count: f.drafts_open } });
}
/** When the incident reports started (the side file's `since`, loaded once), or undefined before the reports step ran. The
 *  insight tick and the digest use the same floor (fix round 1, minor 4). */
function reportsCoveredFrom(): number | undefined {
	if (reportsSide) return reportsSide.since;
	try { return loadSide(REPORTS_SIDE, () => undefined, Date.now()).since; } catch { return undefined; }
}
setTimeout(() => { memoryInsightTick().catch((e) => log(`memory: computed figures not refreshed: ${String(e?.message ?? e).slice(0, 160)}`)); }, 90_000).unref();
setInterval(() => { memoryInsightTick().catch((e) => log(`memory: computed figures not refreshed: ${String(e?.message ?? e).slice(0, 160)}`)); }, MEMORY_INSIGHT_MS).unref();
// Phase 11: approved plans with no waiting tool (console, sbx, MCP) that could not start at approval time (operation lock).
setInterval(() => { startApprovedHarnessPlans({ url: BROKER_URL, token: BROKER_TOKEN }, (m) => log(`harness plans: ${m}`), startOnce).catch(() => {}); }, 60_000).unref();

// F02: a request listener must never let a rejection escape. node:http does not observe the promise an async listener
// returns, so a throw outside the try below (once: `new URL()` of the raw request target, which rejects "GET //" and
// "GET //x:y/" before any authentication) became an unhandled rejection that ended the whole agent process (Node's
// default), for one unauthenticated request. This wrapper is the backstop for any future statement outside the try:
// it logs the failure and ends only that response (a 500 when nothing was sent yet, otherwise the socket is destroyed).
// Deliberately not a process-wide unhandledRejection handler: that would also keep the process running after real faults.
function guarded(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
	return (req: IncomingMessage, res: ServerResponse) => {
		handler(req, res).catch((e: any) => {
			log(`request handler failed: ${String(e?.message ?? e).slice(0, 200)}`);
			if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; } // an ended response is left to finish
			try { send(res, 500, { error: "internal error" }); } catch { res.destroy(); }
		});
	};
}

createServer(guarded(async (req, res) => {
	const t0 = Date.now();
	let status = 200;
	// Parsed inside the try (F02), so a target that is not a valid URL path is answered 400 instead of throwing.
	// Nothing about the request is disclosed or acted on before authentication; 400 is the same for everyone.
	let url: URL | undefined;
	try {
		try { url = new URL(req.url ?? "/", "http://agent"); }
		catch { status = 400; return send(res, 400, { error: "bad request target" }); }
		if (url.pathname === "/healthz") return send(res, 200, { ok: true }); // for Docker's healthcheck; no data
		// Login, static files and the login-code route decide their own access (ui.ts).
		const bearer = authed(req);
		if (await ui.handle(req, res, url, bearer)) return;
		// Everything else needs the bearer token (CLI, MCP) or a UI session cookie; a cookie-
		// authenticated request that changes something must also carry the UI's CSRF header.
		if (!bearer && !(await ui.hasSession(req) && ui.csrfOk(req))) { status = 401; return send(res, 401, { error: "not signed in (bearer token or UI session required)" }); }
		if (url.pathname === "/mcp") {
			// Bearer token only: a browser session must never be able to drive the MCP endpoint.
			if (!bearer) { status = 401; return send(res, 401, { error: "bearer token required" }); }
			return await mcp.handle(req, res);
		}
		if (await ui.handleAuthed(req, res, url, !!bearer)) return;
		let m: RegExpMatchArray | null;
		if (req.method === "GET" && url.pathname === "/api/status") {
			// busy (Wave 1.4): a submission is queued or placed in ANY conversation (owner messages, triage), from the
			// harness's own records, so it survives restarts; the eval runner waits while it is true. The duties' own model
			// calls (log sweep) are not submissions and are not counted. If the harness cannot be inspected (storage offline)
			// `busy` is left out rather than failing the whole route (cli.ts status and set-model.sh read it too); the
			// runner stops on a missing flag, so an unknown state is never read as idle.
			let busy: boolean | undefined;
			try { busy = (await harness.inspect(context)).submissions.length > 0; } catch { busy = undefined; }
			// RSI R0 Task 9: `speed` (the self duty's figures, speed.ts; numbers and class names only, as MCP agent_status gives
			// them) so the nightly eval job's morning LOG line can give the live owner and triage p90 with the agent token. Left out
			// (never failing the route) if it cannot be computed, as `busy` is: the runner, cli.ts status and set-model.sh read this route.
			let speed: unknown;
			try { speed = speedView(scheduler, Date.now()); } catch { speed = undefined; }
			return send(res, 200, { model: MODEL_ID, llm: OLLAMA_URL, broker: BROKER_URL, phase: AGENT_PHASE, read_only: false, writes: "owner-approved plans only", approval_ttl_s: APPROVAL_TTL_S, conversations: { ops: root.id, ...statusNames(await namesMap(), await archivedMap()) }, ...(busy === undefined ? {} : { busy }), ...(speed === undefined ? {} : { speed }) });
		}
		if (req.method === "GET" && url.pathname === "/api/conversations") {
			return send(res, 200, { ops: root.id, ...(await namesMap()) });
		}
		// Archiving (archive.ts): the console's list with last activity and archive state, and the owner's manual
		// archive/restore of any ticked conversations. GET /api/conversations keeps its names → ids shape (CLI, MCP).
		if (req.method === "GET" && url.pathname === "/api/conversations/list") {
			const ids: Record<string, number> = { ops: Number(root.id), ...(await namesMap()) };
			// I2: archived conversations show their stored last_active (conversationList falls back to it); only the others'
			// entries are read, so the list's cost does not grow with archived incident conversations.
			const arch = await archivedMap();
			return send(res, 200, { auto_days: AUTO_ARCHIVE_DAYS, protected: ARCHIVE_PROTECTED, conversations: conversationList(ids, arch, await lastActiveAll(Object.keys(ids).filter((n) => !Object.hasOwn(arch, n)))) });
		}
		if (req.method === "POST" && url.pathname === "/api/conversations/archive") {
			const ids: Record<string, number> = { ops: Number(root.id), ...(await namesMap()) };
			let r: { action: "archive" | "restore"; names: string[] };
			try { r = parseArchiveRequest(await readBody(req), Object.keys(ids)); } catch (e: any) { throw e instanceof HttpError ? e : new HttpError(400, String(e?.message ?? e)); }
			const changed = await setArchived(r.names, r.action, "owner");
			return send(res, 200, { action: r.action, changed });
		}
		if (req.method === "POST" && (m = url.pathname.match(new RegExp(`^/api/conversations/${NAME}/messages$`)))) {
			const body = await readBody(req);
			if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "text is required");
			const refused = askRefusal(m[1]); // I3: the console and the CLI cannot write to an incident-* conversation
			if (refused) throw new HttpError(403, refused);
			await restoreOnUse(m[1]);
			const conv = await conversationByName(m[1], true);
			const draft: any = { type: "input", content: body.text };
			if (typeof body.request_id === "string") draft.requestId = body.request_id.slice(0, 120);
			const sub = await conv!.submit(draft, context);
			trackOwnerSubmission(sub);
			log(`submit ${m[1]} submission ${sub.id}`);
			// Atlas Task 18: the reply also carries the send's own state and, once pi-durable has placed it, its transcript entry
			// (send-request.ts; read after settle, so a wait_s answer has the newest). The console settles a send only on that entry.
			const out = await settle(conv, sub, Math.min(Number(body.wait_s ?? 0) || 0, 600));
			return send(res, 200, { ...out, ...(await submittedView(sub, context)) });
		}
		if (req.method === "GET" && (m = url.pathname.match(/^\/api\/submissions\/(\d+)$/))) {
			const sub: any = await harness.submission(posInt(m[1], "submission id") as any, context);
			if (!sub) throw new HttpError(404, "no such submission");
			// The handle has only id/status/wait/abort: the conversation id is in its stored record.
			// (Passing undefined here once reached SQLite as an unbindable parameter, which pi-durable
			// treats as a storage failure that closes the Harness: found by the phase 3 gate.)
			const record: any = await sub.status(context);
			const conv = await harness.conversation(posInt(record.conversationId, "conversation id") as any, context);
			if (!conv) throw new HttpError(404, "submission's conversation not found");
			return send(res, 200, await settle(conv, sub, Math.min(Number(url.searchParams.get("wait_s") ?? 0) || 0, 600)));
		}
		if (req.method === "GET" && (m = url.pathname.match(new RegExp(`^/api/conversations/${NAME}/entries$`)))) {
			const conv: any = await conversationByName(m[1], false);
			if (!conv) throw new HttpError(404, `no conversation called ${m[1]}`);
			const afterRaw = url.searchParams.get("after") ?? "0";
			const after = afterRaw === "0" ? 0 : posInt(afterRaw, "after");
			const limit = Math.min(posInt(url.searchParams.get("limit") ?? "50", "limit"), 200);
			const page: any = await conv.entries({ order: "ascending", ...(after ? { minEntryId: after + 1 } : {}) }, limit, undefined, context);
			return send(res, 200, { conversation: m[1], entries: page.items.map(simplify) });
		}
		// Roadmap 3.6: POST /api/explain {key, again?}, GET /api/explain?since=, GET /api/explain/<key>, POST .../rate|ask|lesson.
		{ const out = await explainRoute(req, url); if (out !== undefined) return send(res, 200, out); }
		status = 404; send(res, 404, { error: "not found" });
	} catch (e: any) {
		status = e instanceof HttpError ? e.status : 500;
		// A handler that already sent its headers (the console's event stream, ui.ts) cannot be given an error
		// response: writeHead would throw ERR_HTTP_HEADERS_SENT here, inside the catch (F02). End that response only.
		// A response the handler already ended is left to finish (REVIEW-4): destroying it dropped its buffered bytes.
		if (res.headersSent) { log(`request failed after its headers were sent: ${String(e?.message ?? e).slice(0, 200)}`); if (!res.writableEnded) res.destroy(); }
		else {
			// An oversize body (readBody): ask the client to close, and destroy the request once the answer is out, so the
			// rest of the body is not read at all. Destroying before the answer would reset the connection instead.
			if (e?.close) { res.setHeader("connection", "close"); res.once("finish", () => req.destroy()); }
			send(res, status, { error: e instanceof HttpError ? e.message : String(e?.message ?? e) });
		}
	} finally {
		// The raw target is never logged (it is caller-chosen and unbounded); an unparsable one is named as such.
		// H03 (E064): once headers are out, the status really sent is logged. Routes answered by mcp.ts and ui.ts write
		// their own responses and never set `status`, so the /mcp 413 and every console route were logged as 200.
		const shown = res.headersSent ? res.statusCode : status;
		if (url?.pathname !== "/healthz") log(`${req.method} ${url ? url.pathname : "(unparsable request target)"} ${shown} ${Date.now() - t0}ms`);
	}
})).listen(PORT, "0.0.0.0", () => log(`vmh000 agent (phase ${AGENT_PHASE}: changes need the owner's passkey approval, sandbox work within quota runs by policy; TTL ${APPROVAL_TTL_S} s) on :${PORT}; model ${MODEL_ID} via ${OLLAMA_URL}; broker ${BROKER_URL}; store ${DB}`));

// The digest timer (digest-wire.ts), after the duties: every minute it builds the latest due daily or weekly digest that has
// no file yet (a missed one after downtime included; never a window starting before the store's first-start marker, Ruling O). The first tick waits a minute so the broker and the store have settled.
log(digestLine(DIGEST));
if (DIGEST === "on") setTimeout(() => { const go = () => { digests.tick().catch((e: any) => log(`digest: tick failed: ${String(e?.message ?? e).slice(0, 120)}`)); }; go(); setInterval(go, 60_000); }, 60_000);

// The archive sweep: first 2 minutes after start (the store is settled by then), then hourly.
setTimeout(() => { archiveSweep(); setInterval(archiveSweep, 60 * 60_000); }, 2 * 60_000);
// RSI R0: world snapshots older than 180 days, or beyond 2 GiB (oldest first), are pruned hourly (world.ts pruneWorld).
setTimeout(() => {
	const prune = () => { pruneWorld(WORLD_DIR).then((n) => { if (n) log(`world: pruned ${n} old snapshot(s)`); }, (e: any) => log(`world: prune failed: ${String(e?.message ?? e).slice(0, 120)}`)); };
	prune(); setInterval(prune, 60 * 60_000);
}, 3 * 60_000);

// The idle compactor (compactor.ts; Wave 1 speed task 2). Candidates: "ops" and the named conversations that are the
// owner's (isIdleCompactName: never watch, triage or incident-*) and not archived, with their last use and newest summary
// from the newest 8 entries (a summary older than that has newer use after it anyway); the context size (the committed
// context, an expensive read) is asked by the compactor only for conversations that pass every other rule. compact() is
// pi-durable's public Conversation.compact() (a manual compaction task), awaited to its end with harness.waitForTask for
// at most 10 minutes (then one log line, the marker cleared, the task left running); the id is marked meanwhile so its
// summary request takes the background class.
log(idleCompactLine(IDLE_COMPACT, IDLE_COMPACT_SETTINGS));
log(incidentsLine(INCIDENTS));
log(reportsLine(REPORTS));
if (IDLE_COMPACT) startIdleCompactor({
	conversations: async () => {
		const map = await namesMap(), archived = await archivedMap();
		const names = ["ops", ...Object.keys(map).filter((n) => Object.hasOwn(map, n) && n !== "ops")]
			.filter((n) => isIdleCompactName(n) && !Object.hasOwn(archived, n));
		const out: IdleListing[] = [];
		for (const n of names) {
			try {
				const conv: any = await conversationByName(n, false);
				if (!conv) continue;
				const page: any = await conv.entries({ order: "descending" }, 8, undefined, context);
				const lastUsedAt = lastActivity(page?.items ?? []);
				if (lastUsedAt === undefined) continue; // unknown last use: never compacted on a guess
				const lastCompactedAt = lastCompaction(page?.items ?? []);
				out.push({ id: String(conv.id), name: n, lastUsedAt, ...(lastCompactedAt === undefined ? {} : { lastCompactedAt }) });
			} catch { /* one unreadable conversation is skipped; the others are still candidates */ }
		}
		return out;
	},
	contextTokens: async (idText) => {
		const id = posInt(idText, "conversation id");
		const conv: any = id === Number(root.id) ? root : await harness.conversation(id as any, context);
		if (!conv) throw new Error("no such conversation");
		return contextTokens(((await conv.context(context)) as any)?.messages ?? []);
	},
	compact: async (idText) => {
		const id = posInt(idText, "conversation id");
		const conv: any = id === Number(root.id) ? root : await harness.conversation(id as any, context);
		if (!conv) return { compacted: false };
		idleCompactingIds.add(id);
		try {
			const task = await conv.compact(undefined, context);
			const settled: any = await withTimeLimit(harness.waitForTask(task, context), IDLE_COMPACT_DEFAULTS.waitMs, `compaction task ${String(task)}`);
			const o = settled?.state?.outcome;
			if (o?.status !== "completed") throw new Error(`compaction ${String(o?.status ?? "ended")}${o?.error?.message ? `: ${o.error.message}` : o?.reason ? `: ${o.reason}` : ""}`);
			return { compacted: o.result?.submissionId !== undefined || o.result?.entryId !== undefined };
		} finally { idleCompactingIds.delete(id); }
	},
	// Extra guard only. What really protects an open owner or triage run is the scheduler's idle check (the run's own model
	// calls keep idleFor(owner, triage) under the idle limit); it fails only if one tool call lasts longer than that limit,
	// which an open owner submission covers here. triageBusy is true only for the seconds of a triage tick (the triage
	// investigation no longer blocks inside it), so that term guards a tick, not a running investigation.
	ownerBusy: () => openOwnerSubs.size > 0 || triageBusy,
}, scheduler, { ...IDLE_COMPACT_DEFAULTS, ...IDLE_COMPACT_SETTINGS, log: (m) => log(m) });

for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, async () => { log(`${sig}: closing`); await harness.close(context); process.exit(0); });
