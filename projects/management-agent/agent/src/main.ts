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
//     POST /api/conversations/<name>/messages           {"text", "request_id"?, "wait_s"?} → submission
//     GET  /api/submissions/<id>?wait_s=N               status, and the answer once done
//     GET  /api/conversations/<name>/entries?after=ID&limit=N   simplified transcript (oldest first)
//     and the console's routes in ui.ts handleAuthed(): /api/watch, /api/approvals (approve-options, approve, deny),
//     /api/view/<what>, /api/vms/<vm>/contain|release, /api/inventory/refresh (phase 9), /api/passkeys, /api/webauthn/<op>,
//     /api/conversations/<name>/stream (event stream).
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
import { createSkills, INSTRUCTIONS } from "./skills.ts";
import { triagePrompt, type TriageAlert } from "./triage-prompt.ts";
import { INCIDENT_N_MAX, INCIDENT_PREFIX, incidentKey, incidentName, triageContext, unavailableContext } from "./triage-context.ts";
import { checkOpen, LATE_LINE, type OpenRecord } from "./triage-open.ts";
import { compactionLine, resolveCompaction } from "./compaction.ts";
import { createWrites } from "./writes.ts";
import { createDuties, Feed, notifyBody } from "./duties.ts";
import { Ledger, recurringForMcp, recurringSection, triageTakes } from "./ledger.ts";
import { createMcp } from "./mcp.ts";
import { createSandboxTools } from "./sandbox.ts";
import { brokerGet, brokerPost, openWindowFor } from "./skills.ts";
import { printableLines, registerOwnSecret, scrubAll, scrubJson, scrubShapes } from "./scrub.ts";
import { createUi, startApprovedHarnessPlans } from "./ui.ts";
import { speedView } from "./speed.ts";
import { createConversationClassifier, createScheduler, setSharedScheduler } from "./scheduler.ts";
import { LiveDoc, ProviderDoc } from "@earendil-works/pi-durable";
import { ARCHIVE_PROTECTED, AUTO_ARCHIVE_DAYS, applyArchive, askRefusal, autoArchiveCandidates, conversationList, incidentKeyOfName, lastActivity, lastCompaction, parseArchiveRequest, statusNames, type ArchiveMap } from "./archive.ts";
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
const classOfCall = createConversationClassifier({
	rootId: () => Number(root.id),
	names: () => namesMap(),
	sessionOf: async (id) => ((await harness.snapshot(ProviderDoc as any, id as any, context)) as any)?.sessionId,
	compactionsOf: async (id) => ((await harness.snapshot(LiveDoc as any, id as any, context)) as any)?.compactions,
	idleCompacting: (id) => idleCompactingIds.has(id),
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
const Duties = createDuties({ broker: { url: BROKER_URL, token: BROKER_TOKEN }, ollamaUrl: OLLAMA_URL, ollamaToken: LLM_TOKEN, scheduler, modelId: MODEL_ID, logAlerts: env("LOGSWEEP_ALERTS", "0") === "1", logWinAlerts: env("LOGSWEEP_WIN_ALERTS", "0") === "1",
	// Phase 9: inventory findings as alerts only when the owner set AGENT_INVENTORY_ALERTS=1 in model.conf (observe mode by default).
	inventoryAlerts: env("INVENTORY_ALERTS", "0") === "1", log: (m: string) => log(m), dbFile: DB,
	...(SHADOW_JUDGE_MODEL ? { shadowJudge: { model: SHADOW_JUDGE_MODEL, record: recordShadow, keepLoaded: SHADOW_KEEP } } : {}),
	ownerBusy: () => openOwnerSubs.size > 0,
	statSize: (f) => { try { return statSync(f).size; } catch { return undefined; } } }, (m) => log(m));
registry.install(Duties.extension);
log(SHADOW_JUDGE_MODEL ? `log sweep: shadow judge ${SHADOW_JUDGE_MODEL} on (asked after ${MODEL_ID}, never deciding; record ${SHADOW_FILE})` : "log sweep: no shadow judge");
// Phase 7: sandbox_list and sandbox_exec (pi-env over SSH through agent-gw; sandbox.ts).
registry.install(createSandboxTools({ url: BROKER_URL, token: BROKER_TOKEN }, (m) => log(m), ownerOfConversation));
const AGENT = { model: { provider: "ollama", modelId: MODEL_ID }, instructions: INSTRUCTIONS, maxTurns: 12 } as const;
// Wave 1.3 (task 3b): a per-incident triage conversation ("incident-*") gets at most 8 turns. It starts with the context
// block (lock, plans, LOG, hardware, previous verdict), so it needs fewer reads than the old shared "triage" conversation.
// Same tools (the registry is shared) and the same instructions; only the turn limit differs.
const INCIDENT_AGENT = { ...AGENT, maxTurns: 8 } as const;
/** The agent settings a conversation of this name is created and re-configured with. */
const agentFor = (name: string | undefined) => (typeof name === "string" && name.startsWith(INCIDENT_PREFIX) ? INCIDENT_AGENT : AGENT);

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
// Archived conversations are skipped (fix round 1, I2: incident-* ones accumulate by the thousand): each is configured
// when it is restored instead (setArchived), before anything can be sent to it.
{
	const doc = (await harness.snapshot(Names as any, context)) as any;
	const byName: Record<string, unknown> = doc?.byName ?? {};
	const archivedAtStart: Record<string, unknown> = ((await harness.snapshot(Archived as any, context)) as any)?.byName ?? {};
	// Name-aware (task 3b): an "incident-*" conversation keeps its own turn limit (INCIDENT_AGENT) across restarts.
	const targets: [string | undefined, unknown][] = [[undefined, root.id], ...Object.keys(byName).filter((k) => Object.hasOwn(byName, k) && !Object.hasOwn(archivedAtStart, k)).map((k) => [k, byName[k]] as [string, unknown])];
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
	return name && /^[a-z][a-z0-9-]{0,30}$/.test(name) ? name : undefined;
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
const ui = createUi({ harness, context, broker: { url: BROKER_URL, token: BROKER_TOKEN }, log, conversationByName, simplify, textOf });

// ---- MCP endpoint for Claude Code (phase 6, mcp.ts): the same operations as the API, no approve.
async function entriesOf(name: string, after: number, limit: number) {
	const conv: any = await conversationByName(name, false);
	if (!conv) throw new HttpError(404, `no conversation called ${name}`);
	const page: any = await conv.entries({ order: "ascending", ...(after ? { minEntryId: after + 1 } : {}) }, limit, undefined, context);
	return { conversation: name, entries: page.items.map(simplify) };
}
async function approvalsList() {
	const all = (await brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "plans")) as any[];
	const view = (p: any) => ({ id: p.id, status: p.status, summary: p.summary, created: p.created, expires: p.expires, decision: p.decision?.kind, decided: p.decision?.at });
	const pending = all.filter((x) => x.status === "pending" && Date.parse(x.expires) > Date.now());
	return { pending: pending.map(view), recent: all.filter((x) => !pending.includes(x)).slice(0, 10).map(view),
		note: "Only the owner can approve, with Touch ID in the web console at http://localhost:8470." };
}
async function watchFeed(n: number) {
	const f = ((await harness.snapshot(Feed as any, context)) as any) ?? { items: [], status: {} };
	// Roadmap 0.5: the recurring section (top 10 open fingerprints). MCP gets counts and fingerprint ids only (no pattern or
	// scope: they can quote guest text); the CLI's `ledger` and the console's /api/watch carry the patterns.
	const l = ((await harness.snapshot(Ledger as any, context)) as any) ?? { byId: {} };
	return { status: f.status, items: f.items.slice(-n).reverse(), recurring: recurringForMcp(recurringSection(l, Date.now())) };
}
const mcp = createMcp({
	log,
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
			speed: speedView(scheduler, Date.now()) };
	},
	approvals: approvalsList,
	watch: watchFeed,
	entries: entriesOf,
	activity: (vm, n) => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, `vms/${encodeURIComponent(vm)}/activity?n=${n}`),
	// Phase 11: sandbox tools for harnesses (mcp.ts sandboxView keeps guest text out). A policy-approved plan is executed at
	// once, as the agent's own tools do; a held operation lock (423) leaves it approved for the harness to retry.
	sandboxes: () => brokerGet({ url: BROKER_URL, token: BROKER_TOKEN }, "sandboxes"),
	sandboxPlan: async (owner, verb, args) => {
		const cfg = { url: BROKER_URL, token: BROKER_TOKEN };
		const p: any = await brokerPost(cfg, "plans", { verb, args, as_owner: owner, key: `mcp:${owner}:${verb}:${String(args.name ?? args.vm)}:${Date.now()}` });
		if (p?.status !== "approved") return p;
		try { return await brokerPost(cfg, `plans/${p.id}/execute`, {}); }
		catch (e: any) { return { ...p, summary: `${p.summary} (not started yet: ${String(e?.message ?? e).slice(0, 120)}; ask again with sandbox_reset or sbx)` }; }
	},
});

// ---- Investigations (PHASE8.md 8a): every new alert in the Watch feed is investigated, unattended, with read-only tools;
// the report goes back into the Watch feed (duty "triage") and a notification.
// One investigation IN FLIGHT at a time (fix round 1, I1): triageTick starts nothing new while the open investigation's
// submission is still queued or placed, including one the 15-minute wait gave up on (its run is not cancelled and keeps
// going); alerts arriving meanwhile stay pending and are batched into the next (triage-open.ts checkOpen). The same alert text is not
// investigated again within 6 hours. State in /data/triage-state.json (the agent's volume).
// Wave 1.3 (task 3b): each batch is investigated in a FRESH conversation "incident-<key>-<n>" (investigateBatch), whose
// prompt carries a small fixed context block read by code (triage-context.ts) between the constant instructions and the
// alert lines. The old shared "triage" conversation is kept (never archived automatically) but gets no new work.
const TRIAGE_STATE = "/data/triage-state.json";
const TRIAGE_WAIT_S = 15 * 60;
let triageBusy = false;
// cursor: the Watch-feed item the last plan stopped at (E060); lastAt: its time, used when that item is gone.
type TriageCursor = { at: string; duty: string; text: string };
// open: the investigation submitted and not yet reported (E061), so a restart can still post its report. n is its number of
// alerts; key and conv (task 3b) name its incident key and conversation, so a report posted after a restart still becomes
// that key's previous verdict.
// since: when it was submitted (an open run older than triage-open.ts OPEN_GIVE_UP_MS is no longer waited for); late: the
// 15-minute wait gave up on it, so its report, once it settles, starts with LATE_LINE.
type TriageOpen = OpenRecord;
// incidents (task 3b, rulings R3/R4): per incident key, the last conversation number used (n), when (at), and the SUMMARY
// line of the last report that had one (last): the "previous verdict" of the next incident with the same key.
type IncidentRecord = { n: number; at: string; last?: string };
type TriageState = { lastAt: string; seen: Record<string, string>; cursor?: TriageCursor; open?: TriageOpen; incidents?: Record<string, IncidentRecord> };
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
	const c = v.cursor;
	if (c && typeof c === "object" && typeof c.at === "string" && typeof c.duty === "string" && typeof c.text === "string") st.cursor = { at: c.at, duty: c.duty, text: c.text };
	// The open submission id reaches the Harness after a restart, so only a positive safe integer is kept (the phase 3
	// rule: an unchecked id can close the Harness). Anything else is dropped, with a log line, and triage carries on.
	const o = v.open;
	if (o !== undefined) {
		if (o && Number.isSafeInteger(o.id) && o.id >= 1) st.open = { id: o.id, n: Number.isSafeInteger(o.n) && o.n >= 0 ? o.n : 0,
			...(typeof o.key === "string" && INCIDENT_KEY_RE.test(o.key) ? { key: o.key } : {}),
			...(typeof o.conv === "string" && o.conv.startsWith(INCIDENT_PREFIX) && o.conv.length <= 41 ? { conv: o.conv } : {}),
			...(typeof o.since === "string" && Number.isFinite(Date.parse(o.since)) ? { since: o.since.slice(0, 40) } : {}),
			...(o.late === true ? { late: true } : {}) };
		// Rewritten at once without the record (REVIEW-2), or the same line was logged on every tick until the cursor moved.
		else { log("triage: state file names an open investigation that is not a valid submission id; dropped"); saveTriageState(st); }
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
	return st;
}
/** Write the state through a temporary file and a rename (atomic on one file system), so a killed container or a
 *  full volume leaves the old file or the new one, never a truncated one (E059). */
function saveTriageState(st: TriageState) {
	const tmp = `${TRIAGE_STATE}.tmp`;
	writeFileSync(tmp, JSON.stringify(st));
	renameSync(tmp, TRIAGE_STATE);
}
// Alerts per investigation. More new alerts than this wait for the next investigation (E005): they used to be dropped,
// because only the newest 8 were taken while the cursor moved past all of them.
const TRIAGE_BATCH = 8;
/** What the next investigation takes from the Watch feed `items` (oldest first), and the state to save once it has
 *  been submitted. Pure: reads nothing, writes nothing. `waiting` counts new alerts left for a later investigation. */
function triagePlan(items: any[], st: TriageState, now: number) {
	const seen: Record<string, string> = {};
	for (const [k, at] of Object.entries(st.seen)) if (!(Date.parse(at) < now - 6 * 3600_000)) seen[k] = at;
	// Where to start (E060): just after the feed item the last plan stopped at, found again by its identity. The feed is
	// appended in commit order, but a duty stamps its items BEFORE it awaits its notifications and commits (duties.ts),
	// so stamp order can differ from feed order, and a time cursor skipped an alert that was committed after a later-
	// stamped one. (Since H16 duties stamp inside the commit, so this probably no longer happens: it holds if pi-durable
	// applies commits one at a time, which was not checked. The identity cursor stays either way.) Only when that item has been trimmed
	// from the feed (it keeps 300) does the time cursor decide:
	// ">=", not ">", because all events of one duty run carry the same stamp. Alerts already investigated are
	// recognised by their text in `seen` (as before, the same text is not investigated twice within 6 hours).
	// With no cursor at all (a first start, or a state file written before the cursor existed, whose lastAt is the stamp
	// of the last alert it took) the comparison stays ">", as before: ">=" would take that alert again once its seen
	// entry had expired.
	const c = st.cursor;
	let from = -1;
	// The FIRST match, not the last (REVIEW-1): one duty run can write two identical items (same stamp, duty and text),
	// and when alerts are left waiting the cursor is the last alert taken, so a later identical copy may follow it with
	// waiting alerts in between. Starting after that copy skipped them for good; starting after the first copy only
	// re-scans items whose alerts are already in `seen`. Identical items from different runs cannot occur (new stamp).
	if (c) for (let k = 0; k < items.length; k++) if (items[k]?.at === c.at && items[k]?.duty === c.duty && items[k]?.text === c.text) { from = k; break; }
	const scan = from >= 0 ? items.slice(from + 1) : items.filter((i) => typeof i?.at === "string" && (c ? i.at >= st.lastAt : i.at > st.lastAt));
	// Roadmap 0.5 (ledger.ts triageTakes): an alert the recurring-alert ledger marked as a repeat stays in the feed but is
	// not investigated again (a doubled rate brings its own "rate doubled" alert, which is taken).
	const fresh = scan.filter((i) => typeof i?.at === "string" && triageTakes(i));
	const todo: any[] = [];
	const left: any[] = [];
	for (const i of fresh) {
		if (Object.hasOwn(seen, i.text) || todo.some((t) => t.text === i.text) || left.some((t) => t.text === i.text)) continue;
		(todo.length < TRIAGE_BATCH ? todo : left).push(i);
	}
	for (const i of todo) seen[i.text] = i.at;
	// The cursor never moves past an alert left waiting (it stops at the last alert taken, which comes before them in
	// the feed); otherwise it moves past everything looked at. lastAt, the fallback, is kept no later than any of them.
	const stop = left.length ? todo.at(-1) : scan.at(-1);
	const cursor: TriageCursor | undefined = stop && typeof stop.at === "string" ? { at: stop.at, duty: String(stop.duty), text: String(stop.text) } : st.cursor;
	const lastAt = [cursor?.at ?? st.lastAt, ...left.map((i) => i.at)].sort()[0];
	const next: TriageState = { ...st, lastAt, seen, ...(cursor ? { cursor } : {}) };
	return { todo, waiting: left.length, next, changed: JSON.stringify(next) !== JSON.stringify(st) };
}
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
async function postTriageReport(r: any, subId: unknown, opts: { late?: boolean; conv?: string } = {}): Promise<string | undefined> {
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
 * THE SEAM (task 3b; task 4b calls it for its own batches, e.g. a recovery check): investigate one batch of Watch-feed
 * items in a fresh per-incident conversation and post the report. Call it only from inside triageTick (triageBusy held)
 * and only when the state has NO open investigation (checkOpen said "done", or there was none): ONE investigation is in
 * flight at a time, and a run that outlives the 15-minute wait keeps running (it is not cancelled). It never touches the
 * cursor or the seen list: those are in `after`, which the caller computes (triagePlan's `next` for new alerts; the
 * unchanged state for a batch that did not come from triagePlan).
 *
 * @param batch the items to investigate (at, duty, text; scope is read for the incident key), oldest first, at least one
 * @param waiting how many further alerts wait for a later investigation (shown as one line; 0 leaves it out)
 * @param current the state that is ON DISK NOW: rewritten unchanged first, to prove the file can be written (nothing is
 *   submitted until it can be: otherwise each tick would submit the same alerts again). A caller that investigates two
 *   batches in one tick must pass the first call's RETURN value as the second call's `current` (and base its `after` on
 *   it), or the write-proof would put back the older state and undo the first call's cursor, seen list and verdict.
 * @param after the state to keep once the batch is submitted (the incident counter and the open record are added to it)
 * @returns the state it saved last: after + counter + verdict without `open` when the run settled within TRIAGE_WAIT_S;
 *   WITH `open` (late: true) when it did not. In that case nothing is posted yet; the next ticks wait for the run
 *   (checkOpen), post its report marked late and record its verdict. A second batch must not be started while the
 *   returned state has `open`. `current` unchanged for an empty batch.
 * Side effects: creates the conversation (registered with the scheduler's classifier before its first call), submits,
 * saves the state with `open` set, waits up to TRIAGE_WAIT_S, then either posts the report and saves the state with the
 * key's verdict, or (still running) saves `open` marked late.
 * Throws when the conversation cannot be made or the submission fails (the state is then still `current`).
 */
async function investigateBatch(batch: any[], waiting: number, current: TriageState, after: TriageState): Promise<TriageState> {
	if (!batch.length) return current;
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
	let ctx: string;
	try { ctx = await triageContext({ url: BROKER_URL, token: BROKER_TOKEN }, alerts, prev); }
	catch (e: any) { log(`triage: context block failed, submitting with every section unavailable: ${String(e?.message ?? e).slice(0, 160)}`); ctx = unavailableContext(); }
	const prompt = triagePrompt(alerts, waiting, scrubShapes(ctx));
	const conv: any = await conversationByName(name, true);
	// Before the first model call, or its calls are classed "owner" until the classifier's names cache refreshes.
	classOfCall.register(name, Number(conv.id));
	const sub = await conv.submit({ type: "input", content: prompt } as any, context);
	// Saved only now that the investigation is submitted (E005): if the conversation or the submission failed, the
	// same alerts are taken again at the next tick instead of being marked seen and lost.
	const submitted: TriageState = { ...after, incidents: withIncident(after.incidents, key, { n, at: new Date().toISOString(), ...(rec?.last ? { last: rec.last } : {}) }) };
	const open: TriageOpen = { id: Number(sub.id), n: batch.length, key, conv: name, since: new Date().toISOString() };
	saveTriageState({ ...submitted, open });
	log(`triage: investigating ${batch.length} alert(s)${waiting ? ` (${waiting} more waiting)` : ""} in ${name}, submission ${sub.id}`);
	const r = await settle(conv, sub, TRIAGE_WAIT_S);
	if (r.status === "working") {
		// I1: still running after the wait. Not cancelled, so it stays the one investigation in flight: no report now,
		// and nothing new starts until it settles (or OPEN_GIVE_UP_MS passes); its report will be marked late.
		const still: TriageState = { ...submitted, open: { ...open, late: true } };
		saveTriageState(still);
		log(`triage: ${name} still running after ${TRIAGE_WAIT_S / 60} min; its report will be posted, marked late, when it settles`);
		return still;
	}
	const summary = await postTriageReport(r, sub.id, { conv: name });
	const done = withVerdict(submitted, key, summary);
	saveTriageState(done); // reported: the investigation is no longer open
	return done;
}
async function triageTick() {
	if (triageBusy || process.env.TRIAGE_OFF === "1") return;
	triageBusy = true;
	try {
		const st = triageState();
		// An open investigation: one left by a restart (E061: pi-durable resumes its run, but its report was posted only by
		// the tick that awaited it) or one the 15-minute wait gave up on (I1: its run keeps going). While its submission
		// is queued or placed, nothing new starts this tick (new alerts stay pending: the cursor does not move). Once it has
		// settled, its report is posted (marked late if the wait gave up on it) and its SUMMARY becomes its key's verdict;
		// the record is then cleared whatever happened, so a bad record cannot block triage on every tick (triage-open.ts).
		if (st.open) {
			const open = st.open;
			// Prove the state file can be written first: if clearing the record afterwards failed, every tick would post
			// the same report and notification again. Until it can be written, nothing is posted.
			saveTriageState(st);
			const outcome = await checkOpen(open, {
				status: async (id) => {
					const sub: any = await harness.submission(posInt(id, "triage submission id") as any, context);
					return sub ? String(((await sub.status(context)) as any)?.status ?? "") || undefined : undefined;
				},
				finish: async (id) => {
					const sub: any = await harness.submission(posInt(id, "triage submission id") as any, context);
					const record: any = await sub.status(context);
					const conv = await harness.conversation(posInt(record.conversationId, "conversation id") as any, context);
					if (!conv) throw new Error("its conversation is gone");
					log(`triage: finishing investigation ${id} (${open.n} alert(s))${open.late ? ", late" : ""}`);
					return settle(conv, sub, 5);
				},
				post: (r, id, o) => postTriageReport(r, id, o),
				log, now: () => Date.now(),
			});
			if (outcome.kind === "busy") return;
			const { open: _done, ...rest } = st;
			saveTriageState(withVerdict(rest, open.key, outcome.verdict));
			return;
		}
		const f = ((await harness.snapshot(Feed as any, context)) as any) ?? { items: [] };
		const plan = triagePlan(f.items as any[], st, Date.now());
		const todo = plan.todo;
		if (!todo.length) { if (plan.changed) saveTriageState(plan.next); return; }
		// The prompt text lives in triage-prompt.ts, shared with the eval harness (Wave 1.4), which re-renders it.
		await investigateBatch(todo, plan.waiting, st, plan.next);
	} catch (e: any) {
		log(`triage: ${String(e?.message ?? e).slice(0, 200)}`);
	} finally { triageBusy = false; }
}
setInterval(() => { triageTick().catch(() => {}); }, 60_000).unref();
// Phase 11: approved plans with no waiting tool (console, sbx, MCP) that could not start at approval time (operation lock).
setInterval(() => { startApprovedHarnessPlans({ url: BROKER_URL, token: BROKER_TOKEN }, (m) => log(`harness plans: ${m}`)).catch(() => {}); }, 60_000).unref();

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
		if (await ui.handleAuthed(req, res, url)) return;
		let m: RegExpMatchArray | null;
		if (req.method === "GET" && url.pathname === "/api/status") {
			// busy (Wave 1.4): a submission is queued or placed in ANY conversation (owner messages, triage), from the
			// harness's own records, so it survives restarts; the eval runner waits while it is true. The duties' own model
			// calls (log sweep) are not submissions and are not counted. If the harness cannot be inspected (storage offline)
			// `busy` is left out rather than failing the whole route (cli.ts status and set-model.sh read it too); the
			// runner stops on a missing flag, so an unknown state is never read as idle.
			let busy: boolean | undefined;
			try { busy = (await harness.inspect(context)).submissions.length > 0; } catch { busy = undefined; }
			return send(res, 200, { model: MODEL_ID, llm: OLLAMA_URL, broker: BROKER_URL, phase: AGENT_PHASE, read_only: false, writes: "owner-approved plans only", approval_ttl_s: APPROVAL_TTL_S, conversations: { ops: root.id, ...statusNames(await namesMap(), await archivedMap()) }, ...(busy === undefined ? {} : { busy }) });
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
			return send(res, 200, await settle(conv, sub, Math.min(Number(body.wait_s ?? 0) || 0, 600)));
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

// The archive sweep: first 2 minutes after start (the store is settled by then), then hourly.
setTimeout(() => { archiveSweep(); setInterval(archiveSweep, 60 * 60_000); }, 2 * 60_000);

// The idle compactor (compactor.ts; Wave 1 speed task 2). Candidates: "ops" and the named conversations that are the
// owner's (isIdleCompactName: never watch, triage or incident-*) and not archived, with their last use and newest summary
// from the newest 8 entries (a summary older than that has newer use after it anyway); the context size (the committed
// context, an expensive read) is asked by the compactor only for conversations that pass every other rule. compact() is
// pi-durable's public Conversation.compact() (a manual compaction task), awaited to its end with harness.waitForTask for
// at most 10 minutes (then one log line, the marker cleared, the task left running); the id is marked meanwhile so its
// summary request takes the background class.
log(idleCompactLine(IDLE_COMPACT, IDLE_COMPACT_SETTINGS));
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
	// An owner submission still open (its run may sit in a tool call, invisible to the scheduler) or a triage investigation
	// in progress holds the compactor back as well.
	ownerBusy: () => openOwnerSubs.size > 0 || triageBusy,
}, scheduler, { ...IDLE_COMPACT_DEFAULTS, ...IDLE_COMPACT_SETTINGS, log: (m) => log(m) });

for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, async () => { log(`${sig}: closing`); await harness.close(context); process.exit(0); });
