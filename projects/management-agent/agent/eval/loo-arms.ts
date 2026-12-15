// loo-arms.ts: the ARMS of experiment E5's weekly leave-one-out (RSI R1 Task 13, coordinator's rulings T13b and T13c), shared by
// the planner (eval/loo.ts) and the runner's --loo mode (eval/run.ts). Pure apart from reading the spec file and its entries copy.
//
// An ARM is one memory context of a case: the case's FULL as-of memory (exactly the CONFIRMED MEMORY section the R0 memory replay
// serves it: replay.ts memoryLinesOfCase over the verified copy) with a set R of entries removed (each removed entry's whole chain
// taken out of the copy first, as the trial engine's "without" arm does, trials.ts trialPrompts). For a case whose participants are
// P (at least 2 current entries shown in its full memory, see takesPart) the arms are, in run order:
//   "full" (R empty, run ONCE per case and reused by every removal and pair: ruling T13c),
//   "-<a>" for each participant a (single removals, by id number),
//   "-<a>-<b>" for each pair a < b of participants (both removed together: ruling T13b).
// Every arm of a case differs from the others in the CONFIRMED MEMORY section alone; memory_search reads, in EVERY arm of the case,
// the copy without the chains of ALL its participants (so no tool call can show an entry in an arm that hides it).
//
// This file is not part of run.ts SCORER_VERSION (it decides what the leave-one-out serves, never how an answer is scored, and the
// baseline, memory and trial runs never use it): adding E5 moves no stored line's scorer version.
import fs from "node:fs";
import type { MemoryEntry } from "../../broker/memory.ts";
import type { Case } from "./cases.ts";
import type { WorldSnapshot } from "../src/world.ts";
import { loadMemoryCopy, memoryHashOf } from "./memory-asof.ts";
import { memoryLinesOfCase, promptFor } from "./replay.ts";
import { chainOf, isOriginCase, lessonHash, trialPrompts, type Lesson } from "./trials.ts";

/** At most this many cases a night (the newest). */
export const LOO_CASE_MAX = 8;
/** At most this many participants per case: the memory section shows at most 5 entries (memory-view.ts MEMORY_CONTEXT_MAX), so a
 *  case never has more; the bound keeps a case at 1 + 5 + 10 = 16 arms. */
export const LOO_LESSONS_PER_CASE_MAX = 5;
const ENTRY_RE = /^m[1-9]\d{0,8}$/;
const idNum = (id: string) => Number(id.slice(1));
const byNum = (a: string, b: string) => idNum(a) - idNum(b);

/** An arm's key: "full", "-m3", "-m3-m7" (ids in number order). */
export const armKey = (removed: readonly string[]): string => (removed.length ? [...removed].sort(byNum).map((id) => `-${id}`).join("") : "full");

/** A case's arms in run order: full, the single removals, the pairs (see the header). */
export function armList(lessons: readonly string[]): string[][] {
	const ids = [...lessons].sort(byNum);
	const out: string[][] = [[]];
	for (const a of ids) out.push([a]);
	for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) out.push([ids[i], ids[j]]);
	return out;
}

/** The copy without the chains of `removed`. */
function without(entries: readonly MemoryEntry[], removed: readonly string[]): MemoryEntry[] {
	const gone = new Set<string>();
	for (const id of removed) for (const x of chainOf(entries, id)) gone.add(x);
	return entries.filter((e) => !gone.has(e.id));
}

/** The prompt of one arm: the full as-of memory of the copy without the chains of `removed`. */
export function armPrompt(c: Case, entries: readonly MemoryEntry[], world: WorldSnapshot | null, removed: readonly string[]): ReturnType<typeof promptFor> {
	return promptFor(c, memoryLinesOfCase(c, without(entries, removed), world));
}

/**
 * Does `l` take part on `c`? It is a current confirmed entry (kind entry, id m<n>), the case is not one it came from
 * (trials.ts isOriginCase), and it is SHOWN in the case's full as-of memory: the trial engine's "with" arm equals the full prompt
 * (so it was current at the case's time, not a later lesson the trial rule adds "whatever its date") and removing it changes the
 * prompt (it ranks among the shown lines). Any engine refusal is false.
 */
export function takesPart(l: Lesson, c: Case, entries: readonly MemoryEntry[], world: WorldSnapshot | null): boolean {
	if (l.kind !== "entry" || !ENTRY_RE.test(l.id)) return false;
	try {
		const full = armPrompt(c, entries, world, []).text;
		const tp = trialPrompts(l, c, entries, world);
		if (!tp.changed || tp.with !== full || armPrompt(c, entries, world, [l.id]).text === full) return false;
		return !isOriginCase(l, c, world);
	} catch { return false; }
}

/** Every arm of a case (key, removed ids, prompt) and the entries memory_search may read in all of them (see the header). */
export function caseArms(c: Case, entries: readonly MemoryEntry[], world: WorldSnapshot | null, lessons: readonly string[]): { arms: { key: string; removed: string[]; prompt: ReturnType<typeof promptFor> }[]; search: MemoryEntry[] } {
	return { arms: armList(lessons).map((r) => ({ key: armKey(r), removed: r, prompt: armPrompt(c, entries, world, r) })), search: without(entries, lessons) };
}

/**
 * The --loo file (version 1), written by eval/loo.ts and checked here field by field:
 *   { "version": 1, "kind": "loo", "night": "YYYY-MM-DD", "entries": "<verified copy of the broker's entries.jsonl>",
 *     "lessons": [<trials.ts Lesson>, ...], "cases": [{ "id": "<case id>", "lessons": ["m<n>", ...] }, ...] }
 * Lessons: current confirmed entries (kind entry, id m<n>, no target), each `hash` equal to trials.ts lessonHash over its content (an
 * entry edited since it was planned is refused) and a line of the copy. Cases: 1 to LOO_CASE_MAX distinct ids, each with 2 to
 * LOO_LESSONS_PER_CASE_MAX distinct participants from `lessons`, in run order (the planner puts the newest first). Whether each
 * participant really takes part (takesPart) and each case counts as reviewed is checked by the runner, which has the cases.
 */
export type LooSpec = { version: 1; kind: "loo"; night: string; entries: string; lessons: Lesson[]; cases: { id: string; lessons: string[] }[] };

/** Read and check a --loo file. Throws an Error with one line naming the first fault (never a case's or a lesson's text). */
export function readLooSpec(file: string): { spec: LooSpec; entries: MemoryEntry[]; memoryHash: string } {
	let t: any;
	try { t = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("the leave-one-out file is missing or not JSON"); }
	if (!t || typeof t !== "object" || Array.isArray(t) || t.version !== 1 || t.kind !== "loo") throw new Error("the leave-one-out file is not version 1 of kind loo");
	if (typeof t.night !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t.night) || !Number.isFinite(Date.parse(`${t.night}T00:00:00Z`)) || new Date(`${t.night}T00:00:00Z`).toISOString().slice(0, 10) !== t.night) throw new Error("night must be a date such as 2026-12-19");
	if (typeof t.entries !== "string" || !t.entries) throw new Error("entries must name the entries copy");
	if (!Array.isArray(t.lessons) || t.lessons.length < 2 || t.lessons.length > 200) throw new Error("lessons must list at least two entries");
	const entries = loadMemoryCopy(t.entries);
	const ids = new Set<string>();
	for (const l of t.lessons) {
		if (!l || typeof l !== "object" || typeof l.id !== "string" || !ENTRY_RE.test(l.id) || l.kind !== "entry" || l.target !== undefined) throw new Error("every lesson must be a confirmed entry m<n> of kind entry");
		if (ids.has(l.id)) throw new Error(`lesson ${l.id} is listed twice`);
		const c = l.content;
		if (!c || typeof c !== "object" || !c.match || typeof c.title !== "string" || typeof c.cause !== "string" || typeof c.fix !== "string" || !Array.isArray(c.plans) || !Array.isArray(c.refs)) throw new Error(`lesson ${l.id} content has the wrong shape`);
		if (JSON.stringify(l.match) !== JSON.stringify(c.match)) throw new Error(`lesson ${l.id} match differs from its content's match`);
		const o = l.origin;
		if (!o || !Array.isArray(o.conversations) || !Array.isArray(o.submissions) || !Array.isArray(o.alerts) || !Array.isArray(o.plans) || typeof l.originKnown !== "boolean" || typeof l.at !== "string") throw new Error(`lesson ${l.id} origin has the wrong shape`);
		if (typeof l.hash !== "string" || l.hash !== lessonHash("entry", undefined, c)) throw new Error(`lesson ${l.id} does not match its hash (changed since it was planned)`);
		if (!entries.some((e) => e.id === l.id)) throw new Error(`${l.id} is not in the entries copy`);
		ids.add(l.id);
	}
	if (!Array.isArray(t.cases) || t.cases.length < 1 || t.cases.length > LOO_CASE_MAX) throw new Error(`cases must list 1 to ${LOO_CASE_MAX} cases`);
	const seen = new Set<string>();
	for (const k of t.cases) {
		if (!k || typeof k.id !== "string" || seen.has(k.id)) throw new Error("cases must be distinct case ids");
		seen.add(k.id);
		if (!Array.isArray(k.lessons) || k.lessons.length < 2 || k.lessons.length > LOO_LESSONS_PER_CASE_MAX || new Set(k.lessons).size !== k.lessons.length || !k.lessons.every((x: unknown) => typeof x === "string" && ids.has(x)))
			throw new Error(`each case needs 2 to ${LOO_LESSONS_PER_CASE_MAX} distinct participants from the lessons`);
	}
	return { spec: t as LooSpec, entries, memoryHash: memoryHashOf(t.entries) };
}
