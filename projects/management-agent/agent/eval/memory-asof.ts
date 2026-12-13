// memory-asof.ts: what the incident memory held at a case's recorded time (roadmap 3.3, Task 6, ambition 6: memory-aware
// eval). PURE apart from reading the entries copy it is given: no clock, no model, no broker, no network.
//
// The eval replays each recorded triage case twice: once with the CONFIRMED MEMORY section reading "none matching" and once
// with the entries that were CURRENT at the time the case was recorded (so a lesson written after the incident can never
// leak into its replay). The input is a COPY of the broker's entries.jsonl (never the live file): `run.sh --memory <copy>`.
//
// The copy is verified like the broker verifies the live file (ids m1, m2, ... in order, each line's prev = the previous hash,
// hash = entryHash of the line): a hand-edited or torn copy fails closed with the line named, and nothing runs on it.
// The chain rules, the pattern matcher (globMatch, cleanText) and entryHash are the broker's own, imported from
// broker/memory.ts (a pure module: importing it starts nothing). This file lives under agent/eval, which runs on the Mac and
// is not part of the container image, so the "src/ never imports broker/" rule is not touched.
//
// Limits: the recorded prompt carries the alerts' duty, text and time only. The ledger fingerprint is rebuilt from duty and
// text with scope "host" (a case about one VM may therefore miss an entry that matches by fingerprint alone, never the
// reverse), and the alert subject is "host" as the live context uses when an alert has no scope. Owner cases and triage
// prompts that do not parse carry no time and are replayed without memory (both variants read "none matching").
import fs from "node:fs";
import { createHash } from "node:crypto";
import { cleanText, entryHash, globMatch, MATCH_MAX, ZERO_HASH, type MemoryEntry } from "../../broker/memory.ts";
import { fingerprint, normaliseAlert } from "../src/ledger.ts";
import { flat, MATCH_TEXT_MAX, MEMORY_CONTEXT_MAX, MEMORY_NONE, MEMORY_SECTION, memoryFacts, memorySectionLines } from "../src/memory-view.ts";

/** One alert as the matcher takes it (the broker's MemoryAlert, without a subject check beyond "host"). */
export type AsOfAlert = { at: string; duty: string; text: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const idNum = (id: string): number => Number(id.slice(1));

/**
 * The entries copy, verified. Throws an Error naming the first bad line (one line of text) for a torn last line, a line that
 * is not an entry, an id out of order, a broken hash link or a wrong hash. An empty file is an empty memory.
 */
export function loadMemoryCopy(file: string): MemoryEntry[] {
	const text = fs.readFileSync(file, "utf8");
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop(); // the file ends with a newline
	const out: MemoryEntry[] = [];
	let prev = ZERO_HASH;
	lines.forEach((line, i) => {
		const n = i + 1;
		let e: unknown;
		try { e = JSON.parse(line); } catch { throw new Error(`memory copy is broken: line ${n} is not JSON (torn or edited)`); }
		if (!isObj(e) || typeof e.id !== "string" || !/^m[1-9]\d{0,8}$/.test(e.id) || typeof e.at !== "string") throw new Error(`memory copy is broken: line ${n} is not an entry`);
		if (e.kind !== "entry" && e.kind !== "supersede" && e.kind !== "retract") throw new Error(`memory copy is broken: line ${n} has an unknown kind`);
		if (e.id !== `m${n}`) throw new Error(`memory copy is broken: line ${n} has id ${String(e.id).slice(0, 12)}, expected m${n}`);
		if (e.prev !== prev) throw new Error(`memory copy is broken: line ${n} does not follow line ${n - 1} (hash link)`);
		if (e.hash !== entryHash(e as unknown as MemoryEntry)) throw new Error(`memory copy is broken: line ${n} does not match its hash (edited)`);
		if (e.kind !== "entry" && (typeof e.target !== "string" || !out.some((o) => o.id === e.target))) throw new Error(`memory copy is broken: line ${n} names a target that does not exist`);
		out.push(e as unknown as MemoryEntry);
		prev = String(e.hash);
	});
	return out;
}

/** 12 hex digits over the copy's bytes: a run's lines are current only for the memory they were scored with. */
export function memoryHashOf(file: string): string {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);
}

/**
 * The entries that were CURRENT at `atIso`: only lines written at or before it count, then the broker's own fold (the latest
 * line of each chain that is not retracted, in id order). A time that does not parse gives none (never "everything").
 */
export function currentAsOf(all: readonly MemoryEntry[], atIso: string | null): MemoryEntry[] {
	const t = atIso === null ? NaN : Date.parse(atIso);
	if (!Number.isFinite(t)) return [];
	const head = new Map<string, MemoryEntry | null>(), rootOf = new Map<string, string>();
	for (const e of all) {
		if (!(Date.parse(e.at) <= t)) continue; // written after the case: never visible to it
		const root = e.kind === "entry" ? e.id : rootOf.get(e.target!);
		if (root === undefined) continue; // its chain started after the cut (cannot happen in a verified copy, kept for safety)
		rootOf.set(e.id, root);
		head.set(root, e.kind === "retract" ? null : e);
	}
	return [...head.values()].filter((e): e is MemoryEntry => !!e).sort((a, b) => idNum(a.id) - idNum(b.id));
}

/**
 * Of `current`, the entries that fit the alerts, as the broker's `matching` ranks them (fingerprint-exact first, then duty +
 * pattern with a subject-specific entry before a general one, newest first inside a rank), at most MATCH_MAX. The same rules
 * as broker/memory.ts `matching` (tests/eval-memory-test.ts runs both over one copy and compares them).
 */
export function matchEntries(current: readonly MemoryEntry[], alerts: readonly AsOfAlert[]): MemoryEntry[] {
	const as = alerts.map((a) => ({
		duty: String(a.duty ?? "").toLowerCase(),
		// As the live context sends it (memory-view.ts memoryMatchVerb: flattened, cut to MATCH_TEXT_MAX) and as the broker reads it.
		text: cleanText(flat(normaliseAlert(String(a.text ?? "")), MATCH_TEXT_MAX), false).replace(/ {2,}/g, " "),
		fingerprint: fingerprint(String(a.duty ?? ""), String(a.text ?? "")),
		subject: "host",
	}));
	const fps = new Set(as.map((a) => a.fingerprint));
	const ranked: { e: MemoryEntry; rank: number }[] = [];
	for (const e of current) {
		const m = e.match;
		if (m.fingerprints?.some((f) => fps.has(f))) { ranked.push({ e, rank: 0 }); continue; }
		if (m.duty === undefined || m.pattern === undefined) continue;
		const subj = m.subject?.toLowerCase();
		if (as.some((a) => a.duty === m.duty && (subj === undefined || a.subject === subj) && globMatch(m.pattern!, a.text))) ranked.push({ e, rank: subj === undefined ? 2 : 1 });
	}
	ranked.sort((a, b) => a.rank - b.rank || idNum(b.e.id) - idNum(a.e.id));
	return ranked.slice(0, MATCH_MAX).map((r) => r.e);
}

/** The newest alert time of a case, as an ISO string, or null (no alerts). The recorded prompt has minutes only, so the case
 *  is dated at the START of that minute: an entry written later in the same minute is not visible to it (the safe side). */
export function caseTime(alerts: readonly AsOfAlert[]): string | null {
	let best = NaN;
	for (const a of alerts) { const t = Date.parse(a.at); if (Number.isFinite(t) && !(t <= best)) best = t; }
	return Number.isFinite(best) ? new Date(best).toISOString() : null;
}

/** The CONFIRMED MEMORY section's value lines for a case: the entries current at its time that match its alerts, rendered by
 *  the live code (memory-view.ts), or the fixed "none matching" line. */
export function memoryLinesFor(all: readonly MemoryEntry[], alerts: readonly AsOfAlert[]): string[] {
	const hits = matchEntries(currentAsOf(all, caseTime(alerts)), alerts);
	if (!hits.length) return [MEMORY_NONE];
	const facts = memoryFacts({ current: hits });
	return facts.entries.length ? memorySectionLines(facts.entries, MEMORY_CONTEXT_MAX) : [MEMORY_NONE];
}

/**
 * A context block with its CONFIRMED MEMORY section's lines replaced by `lines`. The section is found by its exact heading;
 * a recorded block from before the section existed gets one, placed before PREVIOUS VERDICT (or at the end when there is none).
 * Every other line stays as it was. Lines are single lines of text (memory-view.ts flattens them).
 */
export function withMemorySection(context: string, lines: readonly string[]): string {
	const head = `== ${MEMORY_SECTION} ==`;
	const rows = context.split("\n");
	const isHeading = (l: string) => /^== .+ ==$/.test(l);
	const at = rows.indexOf(head);
	if (at >= 0) {
		let end = at + 1;
		while (end < rows.length && !isHeading(rows[end])) end++;
		return [...rows.slice(0, at + 1), ...lines, ...rows.slice(end)].join("\n");
	}
	const prev = rows.findIndex((l) => /^== PREVIOUS VERDICT ==$/.test(l));
	const insert = [head, ...lines];
	return (prev >= 0 ? [...rows.slice(0, prev), ...insert, ...rows.slice(prev)] : [...rows, ...insert]).join("\n");
}
