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
// The alert's scope (RSI R1 experiment E6). The recorded prompt carries the alerts' duty, text and time only. Since R1 the
// world record (world.ts) also keeps, per alert, the scope the agent held (`scope`: "host" or the VM's name), the uuid of that
// VM (`vm`) and the EXACT ledger fingerprint (`fp`); withWorldAlerts joins them onto the prompt's alerts.
// The scope is either RECORDED (the alert carries `scope` or `vm`: authoritative, never second-guessed from the text) or
// INFERRED (no recorded alert: the single as-of VM whose name appears in the text as a whole token, scopeOfAlert; else
// "host"). Many live alerts are host-scoped yet NAME a VM (the patching diff, guard issues, autopilot breakers), so an
// inferred scope only ADDS candidates and never removes what a host alert would match. Per alert, the matcher uses:
//   - fingerprints: the recorded `fp` when there is one (exactly what the live context sent the broker). Otherwise rebuilt
//     from duty and text: with scope "host" when the scope is host or only inferred, and, for a VM scope (recorded or
//     inferred), also with scope = the VM name, subject absent and subject = that name (duties.ts diff(..., "vm")).
//     KNOWN LIMIT: an event whose subject is something else (the guard's rule, the inventory's problem key, the autopilot's
//     runbook) cannot be rebuilt from its text, so an old case (no recorded fp) misses such an entry;
//   - the subject for pattern matches: the recorded scope (the live triage context sends `subject: scope`, else "host"), or,
//     for an inferred VM scope, BOTH "host" and the VM's name.
// The reverse can happen too: an inferred VM scope may also match VM-subject or VM-fingerprint entries the live context
// (which sent only "host") did not, so an old case can be served an extra candidate.
// Without a scope function (callers that have no world) every alert is "host", as before R1. Owner cases and triage prompts
// that do not parse carry no time and are replayed without memory (both variants read "none matching").
import fs from "node:fs";
import { createHash } from "node:crypto";
import { cleanText, entryHash, globMatch, MATCH_MAX, ZERO_HASH, type MemoryEntry } from "../../broker/memory.ts";
import { fingerprint, normaliseAlert } from "../src/ledger.ts";
import { flat, MATCH_TEXT_MAX, MEMORY_CONTEXT_MAX, MEMORY_NONE, MEMORY_SECTION, memoryFacts, memorySectionLines } from "../src/memory-view.ts";

/** One alert as the matcher takes it. `scope` ("host" or a VM name, as the agent held it), `vm` (that VM's uuid) and `fp`
 *  (the ledger fingerprint, 16 hex) come from the case's world record when it has them (withWorldAlerts); recorded prompts
 *  alone carry none. An alert with `scope` or `vm` has a RECORDED scope. */
export type AsOfAlert = { at: string; duty: string; text: string; scope?: string; vm?: string; fp?: string };
/** One alert of a world record (world.ts WorldAlert), as far as the matcher reads it. */
export type RecordedAlert = { duty: string; text: string; scope?: string; vm?: string; fp?: string };
/** True when the alert's scope was recorded by the agent (so the text is never scanned for it). */
const isRecorded = (a: AsOfAlert): boolean => typeof a.scope === "string" || typeof a.vm === "string";

const FP_RE = /^[0-9a-f]{16}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when `name` appears in `text` as a whole token: not preceded by a letter, digit, "_", "." or "-", and not followed by
 *  one of those either (a "." counts as the end of a sentence unless a name character follows it), so web-01 is not found in
 *  web-010, my-web-01 or web-01.lab but is in "failed on web-01.". Case-insensitive; an empty name is never found. */
export function nameInText(name: string, text: string): boolean {
	if (!name) return false;
	return new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, "i").test(text);
}

/** The uuid of the one VM called `name` in the list, or undefined (none, or two VMs share it). */
function uuidByName(name: string, vmNames: ReadonlyMap<string, string>): string | undefined {
	const hits = [...vmNames].filter(([, n]) => n === name).map(([u]) => u);
	return hits.length === 1 ? hits[0] : undefined;
}

/**
 * The scope of an alert as a VM uuid, or "host". `vmNames` is the as-of VM list (uuid -> name: world-replay.ts worldVmNames).
 * A RECORDED scope is authoritative: the record's `vm`; else its `scope` ("host", or a name resolved to the one VM that has
 * it, else "host"); the text is not scanned. Only an alert with no recorded scope (an old world record) is INFERRED: the uuid
 * of the ONE VM whose name appears in the text as a whole token (two different VMs named, or a name two VMs share: "host",
 * never a guess); else "host".
 */
export function scopeOfAlert(a: AsOfAlert, vmNames: ReadonlyMap<string, string>): string {
	if (typeof a.vm === "string" && UUID_RE.test(a.vm.toLowerCase())) return a.vm.toLowerCase();
	if (isRecorded(a)) return a.scope && a.scope !== "host" ? (uuidByName(a.scope, vmNames) ?? "host") : "host";
	const hits = new Set<string>();
	for (const [uuid, name] of vmNames) if (nameInText(name, String(a.text ?? ""))) hits.add(uuid);
	return hits.size === 1 ? [...hits][0] : "host";
}

/** The scope function matchEntries takes, for one case: its alert's scope as the ledger knows it, i.e. the VM's NAME (or
 *  "host"). A recorded `scope` is returned as recorded (the name the ledger hashed, even when the as-of list lacks it); a
 *  recorded uuid that is not in the list has no name to hash: "host" (its recorded fp still matches). */
export function scopeByName(vmNames: ReadonlyMap<string, string>): (a: AsOfAlert) => string {
	return (a) => {
		if (typeof a.scope === "string") return a.scope || "host";
		const u = scopeOfAlert(a, vmNames);
		return u === "host" ? "host" : (vmNames.get(u) ?? "host");
	};
}

/**
 * The prompt's alerts with the world record's `scope`, `vm` and `fp` joined on. main.ts builds both lists from the same batch in the
 * same order, so they are joined BY INDEX, and only when the counts are equal and every duty agrees (the texts may differ:
 * the prompt's are scrubbed and cut). Otherwise, or with no recorded alerts, the prompt's alerts are returned unchanged.
 * A recorded `fp` or `vm` of the wrong shape, or an empty `scope`, is left out.
 */
export function withWorldAlerts(alerts: readonly AsOfAlert[], recorded: readonly RecordedAlert[] | undefined): AsOfAlert[] {
	if (!recorded || recorded.length !== alerts.length || alerts.some((a, i) => String(recorded[i]?.duty) !== String(a.duty))) return alerts.map((a) => ({ ...a }));
	return alerts.map((a, i) => {
		const r = recorded[i];
		return { ...a, ...(typeof r.scope === "string" && r.scope ? { scope: r.scope } : {}),
			...(typeof r.vm === "string" && UUID_RE.test(r.vm.toLowerCase()) ? { vm: r.vm.toLowerCase() } : {}), ...(typeof r.fp === "string" && FP_RE.test(r.fp) ? { fp: r.fp } : {}) };
	});
}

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
 * `scopeOf` (RSI R1 E6) gives each alert's scope as the ledger knows it (a VM NAME, or "host": scopeByName); absent, every
 * alert is "host". See the header for how the fingerprints and the subject follow from it.
 */
export function matchEntries(current: readonly MemoryEntry[], alerts: readonly AsOfAlert[], scopeOf?: (a: AsOfAlert) => string): MemoryEntry[] {
	const fps = new Set<string>();
	const as = alerts.map((a) => {
		const duty = String(a.duty ?? ""), raw = String(a.text ?? "");
		const scope = (scopeOf ? scopeOf(a) : "host") || "host";
		// An inferred VM scope (no recorded scope; read from the text) is a guess: it ADDS the VM candidates and keeps the host ones.
		const inferred = scope !== "host" && !isRecorded(a);
		if (typeof a.fp === "string" && FP_RE.test(a.fp)) fps.add(a.fp); // the exact ledger id the agent held
		else {
			if (scope === "host" || inferred) fps.add(fingerprint(duty, raw));
			if (scope !== "host") { fps.add(fingerprint(duty, raw, scope)); fps.add(fingerprint(duty, raw, scope, scope)); }
		}
		return {
			duty: duty.toLowerCase(),
			// As the live context sends it (memory-view.ts memoryMatchVerb: flattened, cut to MATCH_TEXT_MAX) and as the broker reads it.
			text: cleanText(flat(normaliseAlert(raw), MATCH_TEXT_MAX), false).replace(/ {2,}/g, " "),
			// The live context sends the scope as the subject (triage-context.ts); the broker compares it lower-case. An inferred
			// scope tries both the host and the VM.
			subjects: inferred ? ["host", scope.toLowerCase()] : [scope.toLowerCase()],
		};
	});
	const ranked: { e: MemoryEntry; rank: number }[] = [];
	for (const e of current) {
		const m = e.match;
		if (m.fingerprints?.some((f) => fps.has(f))) { ranked.push({ e, rank: 0 }); continue; }
		if (m.duty === undefined || m.pattern === undefined) continue;
		const subj = m.subject?.toLowerCase();
		if (as.some((a) => a.duty === m.duty && (subj === undefined || a.subjects.includes(subj)) && globMatch(m.pattern!, a.text))) ranked.push({ e, rank: subj === undefined ? 2 : 1 });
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
export function memoryLinesFor(all: readonly MemoryEntry[], alerts: readonly AsOfAlert[], scopeOf?: (a: AsOfAlert) => string): string[] {
	const hits = matchEntries(currentAsOf(all, caseTime(alerts)), alerts, scopeOf);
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
