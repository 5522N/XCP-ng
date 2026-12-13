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
import { createHash } from "node:crypto";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { Case, RecordedCall } from "./cases.ts";
import { INSTRUCTIONS } from "../src/skills.ts";
import { triagePrompt, type TriageAlert } from "../src/triage-prompt.ts";
import { unavailableContext } from "../src/triage-context.ts";
import type { MemoryEntry } from "../../broker/memory.ts";
import { memoryLinesFor, withMemorySection } from "./memory-asof.ts";
import { MEMORY_NONE } from "../src/memory-view.ts";

/** The context block a triage case is replayed with when its recording has none (recorded before Wave 1.3 task 3b, or
 *  one whose block does not parse): every section reads "unavailable (replay)", so the model is told plainly that the
 *  facts were not read and must come from the (recorded) tools. */
export const REPLAY_CONTEXT = unavailableContext("unavailable (replay)");

/** The fixed answer to a call no recording matches. */
export const NO_RECORDING = "no recorded result for this call (replay)";

/** A tool's public face: what the model is offered. Taken from createSkills(...).tools; their execute is never called. */
export type ToolDef = { name: string; description: string; parameters: unknown };

/** sandbox_list as the live agent offers it (src/sandbox.ts), copied as plain data: that module's factory sets up ssh,
 *  so it is never imported here. The triage prompt names this tool, so replay must offer it. Keep the description in
 *  step with sandbox.ts (tests/eval-replay-test.ts compares them). */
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
 */
export function memoryLinesOfCase(c: Case, all: readonly MemoryEntry[]): string[] {
	const p = c.kind === "triage" ? parseTriagePrompt(c.prompt) : null;
	return p ? memoryLinesFor(all, p.alerts) : [MEMORY_NONE];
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

/**
 * Replay tools for one case.
 * @param c the recorded case (its prompt starts `seen`)
 * @param toolDefs the tools to offer, by name, description and schema
 * @returns `tools` to install, `seen` (the prompt and every result text returned to the model, in order; the
 *          scorer's grounding source) and `stats()` (calls made, calls unmatched). State is per call of this function:
 *          build a fresh set for every case.
 */
export function replayTools(c: Case, toolDefs: ToolDef[]): { tools: ToolRegistration[]; seen: string[]; stats: () => { calls: number; unmatched: number } } {
	const used = new Set<number>();
	const seen: string[] = [c.prompt];
	let calls = 0, unmatched = 0;
	const recorded: { i: number; call: RecordedCall; args: unknown }[] = c.calls.map((call, i) => ({ i, call, args: normalise(coerceRecorded(call, toolDefs)) }));
	const answer = (name: string, args: unknown) => {
		calls += 1;
		const want = normalise(args ?? {});
		// A recording marked missing has no stored result: it is never served, so a call matching only it is unmatched.
		const hit = recorded.find((r) => !used.has(r.i) && !r.call.missing && r.call.name === name && deepEqual(r.args, want));
		if (!hit) {
			unmatched += 1;
			seen.push(NO_RECORDING);
			return { output: [{ type: "text" as const, text: NO_RECORDING }], isError: true };
		}
		used.add(hit.i);
		seen.push(hit.call.result);
		return { output: [{ type: "text" as const, text: hit.call.result }], ...(hit.call.isError ? { isError: true } : {}) };
	};
	const tools = toolDefs.map((d) => defineTool({
		name: d.name, description: d.description, parameters: d.parameters as any,
		replay: "safe",
		execute: async (args: any) => answer(d.name, args),
	}) as ToolRegistration);
	return { tools, seen, stats: () => ({ calls, unmatched }) };
}
