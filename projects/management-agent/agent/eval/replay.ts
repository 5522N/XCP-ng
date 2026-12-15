// replay.ts: the behaviour-regression harness's replay tools and prompt version (Wave 1.4 Task 3).
//
// Replay gives the candidate model the agent's READ tools (same names, descriptions and parameter schemas as the live
// agent registers through createSkills) but answers every call from the recorded case, never from the broker, XO,
// dom0, the iLO or a guest. A call is answered by the first UNUSED recording with the same tool name and deeply equal
// arguments; anything else (other VM, other hours, a third call where two were recorded, a recording whose result was
// never stored) gets the fixed text NO_RECORDING and counts as unmatched (Review Focus 2). Recorded error results are
// served as errors. Write tools are never installed here.
//
// Argument equality: the harness validates and coerces a model's arguments before a tool's execute sees them (pi-ai's
// validateToolArguments: "24" becomes 24 for a number, a null optional is dropped), so the live call arrives coerced.
// The recordings hold the arguments AS THE MODEL SENT THEM (extract.ts), so each recorded call is passed through the
// same validateToolArguments with its tool's schema when the replay tools are built; a recording that does not
// validate (a tool not offered, a schema that changed) keeps its raw arguments. Then undefined keys are dropped (so an
// omitted optional argument equals an absent one), key order does not matter, and the comparison is strict on what
// remains. Limits: the match is on exact values, so a call the live agent would have answered the same way with
// different spelling ("Guest-A" for "guest-a") is unmatched; that is deliberate (no guessing which result fits).
//
// RSI R0 (spec section 2, Rulings A, B, N, O): a call the tape does not answer is no longer starved. Each call is answered by
// the first of these that can, and its source is recorded (CallRecord):
//   1. tape        the first unused recording with equal arguments (the rule above, unchanged, always first: Ruling B);
//   2. world       the case's world snapshot (world-replay.ts), through the REAL read tool (createSkills / sandbox_list built
//                  with a getter that serves the snapshot), so the text is byte for byte what the live tool would have made of
//                  that body, owner filtering included (the case kind's owner: "triage" or "explain", as live);
//   3. asof        the as-of readers (asof.ts: LOG.md, metrics.db, the memory copy), through the same real tool; a metrics
//                  answer from rollups only is "asof-rollup";
//   4. none        the fixed NO_RECORDING text (the only source that counts as unmatched).
// "stub" marks ONLY the triage stand-in memory_draft (Ruling O: it stores nothing, answers DRAFT_STUB and counts as
// answered). "code" marks a real tool's own answer made with no broker read at all (fix round 1): the explain refusal of
// guest_diag with its live text, and an argument the tool itself refuses (memory_search with no filter, vm_availability's
// days check, metrics_query's series check). Both count as answered. A real tool that throws (a recorded broker
// error, the broker's not-found text, an owner refusal) throws on here, so the harness turns it into an error result exactly
// as it does live. The explain kind is not offered memory_draft (Ruling O: an explanation never drafts).
import { createHash } from "node:crypto";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { Case, RecordedCall } from "./cases.ts";
import { createMemoryTools, createSkills, INSTRUCTIONS, type BrokerConfig, type BrokerGetter } from "../src/skills.ts";
import { createSandboxTools } from "../src/sandbox.ts";
import { EXPLAIN_OWNER } from "../src/explain-wire.ts";
import type { WorldSnapshot } from "../src/world.ts";
import { NotInWorld, worldAlertsOf, worldGetter, worldVmNames } from "./world-replay.ts";
import type { AsOfReaders } from "./asof.ts";
import { triagePrompt, type TriageAlert } from "../src/triage-prompt.ts";
import { unavailableContext } from "../src/triage-context.ts";
import type { MemoryEntry } from "../../broker/memory.ts";
import { caseTime, memoryLinesFor, scopeByName, withMemorySection, withWorldAlerts } from "./memory-asof.ts";
import { MEMORY_NONE } from "../src/memory-view.ts";

/** The context block a triage case is replayed with when its recording has none (recorded before Wave 1.3 task 3b, or
 *  one whose block does not parse): every section reads "unavailable (replay)", so the model is told plainly that the
 *  facts were not read and must come from the (recorded) tools. */
export const REPLAY_CONTEXT = unavailableContext("unavailable (replay)");

/** The fixed answer to a call no recording matches. */
export const NO_RECORDING = "no recorded result for this call (replay)";

/** A tool's public face: what the model is offered. Taken from createSkills(...).tools; their execute is never called. */
export type ToolDef = { name: string; description: string; parameters: unknown };

/** sandbox_list's definition as the live agent offers it (src/sandbox.ts), as plain data: run.ts offers it without building
 *  the sandbox tools. (Since RSI R0 replay does build sandbox_list's real tool to answer from a world snapshot, with a
 *  placeholder ssh so the factory sets up nothing: see realTool.) The triage prompt names this tool, so replay must offer it.
 *  Keep the description in step with sandbox.ts (tests/eval-replay-test.ts compares them). */
export const SANDBOX_LIST_DEF: ToolDef = {
	name: "sandbox_list",
	description: "List THIS conversation's owner's sandbox VMs (name, owner, state, address, size) and the quota use against the limits (all owners' totals included). In the main conversation (ops, the administrator) it lists every owner's sandboxes.",
	parameters: obj({}),
};

/**
 * The prompt version: the first 12 hex digits of SHA-256 over the agent's INSTRUCTIONS followed by the triage prompt
 * with no alerts and the fixed REPLAY_CONTEXT (never a live block). A change to the instructions, the triage wording or
 * the context block's headline and headings gives a new version, so results scored under the old text no longer count.
 * INSTRUCTIONS embeds this site's SITE_* values, so the version is per site (stable on one Mac).
 */
export function promptVersion(): string {
	return createHash("sha256").update(INSTRUCTIONS + triagePrompt([], 0, REPLAY_CONTEXT)).digest("hex").slice(0, 12);
}

// One alert line of a triage prompt ("- 2026-12-01 10:15Z guard: text") and the optional "(N more ...)" line. The
// duty is the shortest run of non-space characters before ": ", so a duty such as "trend:ctrl" still parses.
const ALERT_LINE = /^- (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})Z (\S+?): (.*)$/;
const MORE_LINE = /^\((\d+) more\b/;

/** A parsed triage prompt: its alerts, the waiting count and the recorded context block (null when it had none). */
export type ParsedTriage = { alerts: TriageAlert[]; more: number; context: string | null };

/**
 * The alerts (and, since Wave 1.3 task 3b, the context block) of a recorded triage prompt, read from its STRUCTURE only
 * (not its wording, so a prompt recorded under an older template still parses after the template changes). Two shapes:
 *   - since task 3b, alerts LAST: ..., a blank line, the context paragraph (its first line starts with "CONTEXT" and it
 *     has at least one "== NAME ==" heading), a blank line, a heading line that is not an alert, one or more alert lines,
 *     at most one "(N more ...)" line, end of text. A paragraph before the alerts that is not a context block gives
 *     context null (the caller uses REPLAY_CONTEXT);
 *   - before task 3b, alerts FIRST: a first line that is not an alert, then one or more alert lines, then at most one
 *     "(N more ...)" line, then a blank line; context null.
 * Anything else (a multi-line alert text, an unknown line) gives null: the caller keeps the recorded text.
 */
export function parseTriagePrompt(text: string): ParsedTriage | null {
	return parseAlertsLast(text) ?? parseAlertsFirst(text);
}

/** The alerts-last shape (task 3b), parsed from the end of the text. */
function parseAlertsLast(text: string): ParsedTriage | null {
	const lines = text.split("\n");
	let end = lines.length, more = 0;
	const k = MORE_LINE.exec(lines[end - 1] ?? "");
	if (k && Number(k[1]) > 0) { more = Number(k[1]); end--; }
	let start = end;
	while (start > 0 && ALERT_LINE.test(lines[start - 1])) start--;
	if (start === end) return null; // no alert line at the end
	const head = start - 1; // the heading line above the alerts
	if (head < 2 || !lines[head].trim() || lines[head - 1] !== "") return null;
	const alerts: TriageAlert[] = lines.slice(start, end).map((l) => { const a = ALERT_LINE.exec(l)!; return { at: `${a[1]}T${a[2]}:00.000Z`, duty: a[3], text: a[4] }; });
	// The paragraph above the heading's blank line: the context block when it looks like one.
	let top = head - 1;
	while (top > 0 && lines[top - 1] !== "") top--;
	const para = lines.slice(top, head - 1);
	const isContext = top > 0 && para.length > 1 && para[0].startsWith("CONTEXT") && para.some((l) => /^== .+ ==$/.test(l));
	return { alerts, more, context: isContext ? para.join("\n") : null };
}

/** The alerts-first shape (before task 3b). */
function parseAlertsFirst(text: string): ParsedTriage | null {
	const lines = text.split("\n");
	if (lines.length < 3 || !lines[0].trim() || ALERT_LINE.test(lines[0])) return null;
	const alerts: TriageAlert[] = [];
	let more = 0, i = 1;
	for (; i < lines.length && lines[i] !== ""; i++) {
		const a = ALERT_LINE.exec(lines[i]);
		// The time is cut to minutes by triagePrompt, so any seconds give the same text; these keep it an ISO time.
		if (a && !more) { alerts.push({ at: `${a[1]}T${a[2]}:00.000Z`, duty: a[3], text: a[4] }); continue; }
		const k = MORE_LINE.exec(lines[i]);
		if (k && alerts.length && !more && Number(k[1]) > 0) { more = Number(k[1]); continue; }
		return null;
	}
	if (i >= lines.length || !alerts.length) return null; // no blank line after the block: not the known structure
	return { alerts, more, context: null };
}

/**
 * The prompt a case is replayed with. Triage cases are re-rendered through today's triagePrompt from the alerts parsed
 * out of the recorded prompt, so a change to the triage wording (which moves the prompt version) is really tested;
 * `how` says "rendered". The context block is the recorded one when the recording has one (`context` "recorded"),
 * otherwise REPLAY_CONTEXT (`context` "placeholder": the case was recorded before the block existed, so the model sees
 * every section "unavailable (replay)"). A triage prompt that does not parse, and every owner case (the owner's own
 * words: nothing to render), keep the recorded text: `how` "recorded", no `context`.
 */
export function promptFor(c: Case, memoryLines?: readonly string[]): { text: string; how: "rendered" | "recorded"; context?: "recorded" | "placeholder" } {
	if (c.kind !== "triage") return { text: c.prompt, how: "recorded" };
	const p = parseTriagePrompt(c.prompt);
	if (!p) return { text: c.prompt, how: "recorded" };
	// Roadmap 3.3 (memory-aware eval): with `memoryLines` the context block's CONFIRMED MEMORY section is set to exactly those
	// lines, whatever the recording held there (so the two variants differ in that section alone). Without them: as before.
	const ctx = p.context ?? REPLAY_CONTEXT;
	return { text: triagePrompt(p.alerts, p.more, memoryLines ? withMemorySection(ctx, memoryLines) : ctx), how: "rendered", context: p.context !== null ? "recorded" : "placeholder" };
}

/**
 * The CONFIRMED MEMORY lines a case is replayed with in its "with memory" variant: the entries current at the case's recorded
 * time (its newest alert) that match its alerts (memory-asof.ts). A case that is not a parsed triage prompt (an owner case, an
 * odd prompt) has no recorded time and gets the fixed "none matching" line, so both variants are then the same prompt.
 * `world` (RSI R1 E6): the case's world snapshot (world-replay.ts loadCaseWorld), or null/absent. With it, each alert gets the
 * recorded ledger fingerprint and VM, and its scope from the snapshot's VM list (memory-asof.ts scopeOfAlert); without it every
 * alert is "host", as before.
 */
export function memoryLinesOfCase(c: Case, all: readonly MemoryEntry[], world?: WorldSnapshot | null): string[] {
	const p = c.kind === "triage" ? parseTriagePrompt(c.prompt) : null;
	if (!p) return [MEMORY_NONE];
	if (!world) return memoryLinesFor(all, p.alerts);
	return memoryLinesFor(all, withWorldAlerts(p.alerts, worldAlertsOf(world)), scopeByName(worldVmNames(world)));
}

/** Drop undefined values (in objects; in arrays they become null, as JSON would send them), recursively. */
function normalise(v: unknown): unknown {
	if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : normalise(x)));
	if (v && typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) out[k] = normalise(x);
		return out;
	}
	return v;
}

/** Strict deep equality of two normalised JSON-like values; object key order is ignored. */
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		const bb = b as unknown[];
		return a.length === bb.length && a.every((x, i) => deepEqual(x, bb[i]));
	}
	const ka = Object.keys(a as object), kb = Object.keys(b as object);
	if (ka.length !== kb.length) return false;
	return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual((a as any)[k], (b as any)[k]));
}

/** A recorded call's arguments as the harness would have handed them to execute: validated and coerced against the
 *  tool's schema (validateToolArguments returns a new object; the recording is not changed). No definition for the
 *  tool, or arguments that do not validate: the raw arguments, unchanged. */
export function coerceRecorded(call: RecordedCall, toolDefs: ToolDef[]): unknown {
	const raw = call.args ?? {};
	const def = toolDefs.find((d) => d.name === call.name);
	if (!def) return raw;
	try {
		return validateToolArguments({ name: def.name, description: def.description, parameters: def.parameters } as any, { type: "toolCall", id: "replay", name: call.name, arguments: raw } as any);
	} catch {
		return raw;
	}
}

/** Where a replayed call's answer came from (see the header). Only "none" is unmatched. */
export type CallSource = "tape" | "world" | "asof" | "asof-rollup" | "stub" | "code" | "none";
export const CALL_SOURCES: readonly CallSource[] = ["tape", "world", "asof", "asof-rollup", "stub", "code", "none"];
/** One call a replay answered, in call order: the tool, the arguments as the harness handed them, and the source. */
export type CallRecord = { name: string; args: unknown; source: CallSource };

/** The triage stand-in memory_draft's answer (Ruling O): nothing is stored, the call counts as answered. */
export const DRAFT_STUB = "draft recorded (replay)";

/** A dummy broker address for the real tools replay builds: their every read goes through the replay's getter, never fetch. */
const REPLAY_CFG: BrokerConfig = { url: "http://replay.invalid", token: "replay" };

/** memory_draft as the live agent offers it (createMemoryTools: name, description, schema; built without its dependencies, so
 *  its execute, which would post to the broker, is never reached here). */
export function memoryDraftDef(): ToolDef {
	const t: any = (createMemoryTools(REPLAY_CFG) as any).tools.find((x: any) => x.name === "memory_draft");
	return { name: t.name, description: t.description, parameters: t.parameters };
}

/** The owner a case's conversation acted as live (main.ts ownerOfConversation): "triage" for incident-* and the old triage
 *  conversation, "explain" for explain-*; an owner case has no recorded owner here (no world either, Ruling C), so none. */
export function ownerOfKind(kind: Case["kind"]): string | undefined {
	return kind === "triage" ? "triage" : kind === "explain" ? EXPLAIN_OWNER : undefined;
}

/**
 * The time a case's as-of answers are read at, or null (then the case gets no as-of answers: never "now"). In order: the world
 * snapshot's capture time (the investigation's start), else for a triage case its newest alert (memory-asof.ts caseTime: the
 * start of that minute), else null.
 */
export function caseAt(c: Case, world: WorldSnapshot | null | undefined): string | null {
	if (world && Number.isFinite(Date.parse(world.at))) return new Date(Date.parse(world.at)).toISOString();
	const p = c.kind === "triage" ? parseTriagePrompt(c.prompt) : null;
	return p ? caseTime(p.alerts) : null;
}

/** The answer replay gives a call nothing could answer. */
const NONE_RESULT = { output: [{ type: "text" as const, text: NO_RECORDING }], isError: true };

/** Thrown by the replay's getter when no source holds a verb (the call is then answered NO_RECORDING). */
class NotServed extends Error {}

/**
 * The getter one replayed call uses: the world snapshot first, then the as-of readers by verb (`log?entries=N`, `metrics?…`,
 * `memory?…`). `note(source)` records which one served; a verb no source holds throws NotServed.
 */
function replayGetter(world: WorldSnapshot | null, asof: AsOfReaders | null, note: (s: CallSource) => void, missed: () => void): BrokerGetter {
	const fromWorld = world ? worldGetter(world) : null;
	return async (cfg, verb, signal) => {
		if (fromWorld) {
			try { const body = await fromWorld(cfg, verb, signal); note("world"); return body; }
			catch (e) { if (!(e instanceof NotInWorld)) { note("world"); throw e; } }
		}
		if (asof) {
			const lm = /^log\?entries=(\d{1,3})$/.exec(verb);
			if (lm) { const b = asof.log(Number(lm[1])); if (b !== null) { note("asof"); return b; } }
			if (verb.startsWith("metrics?")) {
				const r = await asof.metrics(new URLSearchParams(verb.slice(8)));
				if (r) { note(r.source); return r.body; }
			}
			if (verb.startsWith("memory?")) { const b = asof.memorySearch(new URLSearchParams(verb.slice(7))); if (b !== null) { note("asof"); return b; } }
		}
		missed();
		throw new NotServed(verb);
	};
}

/**
 * The real read tool `name` (createSkills, or sandbox_list from sandbox.ts) built around `get`, acting as `owner`; undefined
 * for a tool replay has no live implementation of. Built per call, so each call's getter records its own source even when the
 * harness runs calls side by side.
 */
function realTool(name: string, get: BrokerGetter, owner: string | undefined): any {
	const ownerOf = async () => owner;
	if (name === "sandbox_list") {
		// ssh is given (a placeholder) so the factory never sets up keys or files; sandbox_list never uses it.
		const ext: any = createSandboxTools(REPLAY_CFG, () => {}, ownerOf, { ssh: { key: "/nonexistent", config: "/nonexistent", wrapper: "/nonexistent" }, get });
		return ext.tools.find((t: any) => t.name === name);
	}
	return (createSkills(REPLAY_CFG, { ownerOf, get }) as any).tools.find((t: any) => t.name === name);
}

/**
 * Replay tools for one case.
 * @param c the recorded case (its prompt starts `seen`)
 * @param toolDefs the read tools to offer, by name, description and schema. A triage case is offered memory_draft too (the
 *        stand-in, Ruling O); an explain case never is.
 * @param opts.world the case's world snapshot (world-replay.ts loadCaseWorld), or null
 * @param opts.asof the case's as-of readers (asof.ts, at caseAt), or null
 * @returns `tools` to install, `seen` (the prompt and every result text returned to the model, in order; the scorer's
 *          grounding source), `records` (each call's name, arguments and source) and `stats()` (calls made, calls unmatched =
 *          answered NO_RECORDING, and the count per source). State is per call of this function: build a fresh set per case.
 */
export function replayTools(c: Case, toolDefs: ToolDef[], opts: { world?: WorldSnapshot | null; asof?: AsOfReaders | null } = {}): {
	tools: ToolRegistration[]; seen: string[]; records: CallRecord[];
	stats: () => { calls: number; unmatched: number; sources: Record<CallSource, number> };
} {
	const world = opts.world ?? null, asof = opts.asof ?? null;
	const owner = ownerOfKind(c.kind);
	const offered = c.kind === "explain" ? toolDefs.filter((d) => d.name !== "memory_draft")
		: c.kind === "triage" && !toolDefs.some((d) => d.name === "memory_draft") ? [...toolDefs, memoryDraftDef()] : toolDefs;
	const used = new Set<number>();
	const seen: string[] = [c.prompt];
	const records: CallRecord[] = [];
	const recorded: { i: number; call: RecordedCall; args: unknown }[] = c.calls.map((call, i) => ({ i, call, args: normalise(coerceRecorded(call, offered)) }));
	const answer = async (name: string, args: unknown, api: any) => {
		// The record's place is taken when the call ARRIVES (call order, even when calls run side by side); its source is set
		// once the answer is known.
		const rec: CallRecord = { name, args: normalise(args ?? {}), source: "none" };
		records.push(rec);
		const record = (source: CallSource) => { rec.source = source; };
		const want = normalise(args ?? {});
		// 1. Triage's memory_draft stand-in (Ruling O): never the broker, never a recording.
		if (name === "memory_draft" && c.kind === "triage") {
			record("stub"); seen.push(DRAFT_STUB);
			return { output: [{ type: "text" as const, text: DRAFT_STUB }] };
		}
		// 2. Tape. A recording marked missing has no stored result: it is never served.
		const hit = recorded.find((r) => !used.has(r.i) && !r.call.missing && r.call.name === name && deepEqual(r.args, want));
		if (hit) {
			used.add(hit.i); record("tape"); seen.push(hit.call.result);
			return { output: [{ type: "text" as const, text: hit.call.result }], ...(hit.call.isError ? { isError: true } : {}) };
		}
		// agent_speed reads the scheduler in this process, not the broker: the snapshot keeps its figures under the verb
		// "agent_speed", served in the live tool's own form (JSON, one-space indent, no scrubbing: numbers and class names only).
		if (name === "agent_speed") {
			const r = world?.verbs["agent_speed"];
			if (r && r.ok) { const text = JSON.stringify(r.body, null, 1); record("world"); seen.push(text); return { output: [{ type: "text" as const, text }] }; }
			record("none"); seen.push(NO_RECORDING); return NONE_RESULT;
		}
		// 3. The real tool over the world snapshot, then the as-of readers.
		let source: CallSource | undefined, notServed = false;
		const tool = realTool(name, replayGetter(world, asof, (s) => { source ??= s; }, () => { notServed = true; }), owner);
		if (!tool) { record("none"); seen.push(NO_RECORDING); return NONE_RESULT; }
		try {
			const out = await tool.execute(args, { ...(api ?? {}), conversationId: "replay" });
			if (notServed) { record("none"); seen.push(NO_RECORDING); return NONE_RESULT; }
			record(source ?? "code");
			seen.push((out?.output ?? []).map((p: any) => (p?.type === "text" ? String(p.text ?? "") : "")).join(""));
			return out;
		} catch (e: any) {
			if (notServed) { record("none"); seen.push(NO_RECORDING); return NONE_RESULT; }
			// An answered error (a recorded broker error, the broker's not-found text, an owner refusal): thrown on, so the harness
			// makes the same error result it makes live.
			record(source ?? "code");
			seen.push(String(e?.message ?? e));
			throw e;
		}
	};
	const tools = offered.map((d) => defineTool({
		name: d.name, description: d.description, parameters: d.parameters as any,
		replay: "safe",
		execute: async (args: any, api: any) => answer(d.name, args, api),
	}) as ToolRegistration);
	const stats = () => {
		const sources = Object.fromEntries(CALL_SOURCES.map((k) => [k, 0])) as Record<CallSource, number>;
		for (const r of records) sources[r.source] += 1;
		return { calls: records.length, unmatched: sources.none, sources };
	};
	return { tools, seen, records, stats };
}
