// replay.ts: the behaviour-regression harness's replay tools and prompt version (Wave 1.4 Task 3).
//
// Replay gives the candidate model the agent's READ tools (same names, descriptions and parameter schemas as the live
// agent registers through createSkills) but answers every call from the recorded case, never from the broker, XO,
// dom0, the iLO or a guest. A call is answered by the first UNUSED recording with the same tool name and deeply equal
// arguments; anything else (other VM, other hours, a third call where two were recorded, a recording whose result was
// never stored) gets the fixed text NO_RECORDING and counts as unmatched (Review Focus 2). Recorded error results are
// served as errors. Write tools are never installed here.
//
// Argument equality: undefined keys are dropped (so an omitted optional argument equals an absent one), key order does
// not matter, and types are strict (6 and "6" differ: a model that sends a number as a string is not given the
// number's result). Limits: the match is on exact values, so a call the live agent would have answered the same way
// with different spelling ("Guest-A" for "guest-a") is unmatched; that is deliberate (no guessing which result fits).
import { createHash } from "node:crypto";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { Case, RecordedCall } from "./cases.ts";
import { INSTRUCTIONS } from "../src/skills.ts";
import { triagePrompt } from "../src/triage-prompt.ts";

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
 * The prompt version: the first 12 hex digits of SHA-256 over the agent's INSTRUCTIONS followed by the empty triage
 * prompt. A change to either wording gives a new version, so results scored under the old text no longer count.
 * INSTRUCTIONS embeds this site's SITE_* values, so the version is per site (stable on one Mac).
 */
export function promptVersion(): string {
	return createHash("sha256").update(INSTRUCTIONS + triagePrompt([], 0)).digest("hex").slice(0, 12);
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
	const recorded: { i: number; call: RecordedCall; args: unknown }[] = c.calls.map((call, i) => ({ i, call, args: normalise(call.args ?? {}) }));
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
