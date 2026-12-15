// match-census.ts: which current memory entries the eval's matcher can ever serve to a case (RSI R1 Task 1, experiment E6).
//
// The trial of a lesson (R1) replays the past cases its match selects. Last night 0 of 27 cases matched any of the current
// entries; one suspected reason is that memory-asof.ts rebuilds each alert's ledger fingerprint with scope "host", while
// the live ledger hashes a VM-scoped alert with its VM name (and the event's subject). This census counts, per CURRENT
// entry (the head of each chain in the copy, retractions applied), how many cases it matches:
//   - pattern:      by duty + pattern (+ subject), the way memory-asof.ts matchEntries checks rank 1/2;
//   - fingerprint:  by an exact fingerprint, as matchEntries rebuilds it today;
//   - perVm:        by a fingerprint rebuilt with a VM scope instead: for each alert, each VM name of the case (the world
//                   snapshot's VM list, else the VM records of its recorded calls) that appears in the alert text as a
//                   whole token, hashed as scope = that name with subject absent and with subject = that name (the shape of
//                   duties.ts diff(..., "vm") events). An ESTIMATE: events whose subject is something else (the guard's
//                   rule, the inventory's problem key, the autopilot's runbook) cannot be rebuilt from the text, so a
//                   per-VM entry of those duties still counts as matching nothing here.
// `perVmOnly` = the entry has fingerprints, matches no case by pattern or by today's fingerprint, and matches at least one
// case by a VM-scoped fingerprint: the entries E6's fix can bring into trials.
//
// Matching ignores time on purpose: a trial tests a lesson on past cases whatever the lesson's date (memory-asof.ts
// currentAsOf decides what a REPLAY is served; that is not the question here).
//
// Output: numbers and entry ids only. Never a case id, case text, alert text, VM name or entry text (cases and sealed
// cases hold site and guest data; the census may be run over sealed cases, so per-case results never leave it either).
// Errors are fixed words plus a file's base name at most.
//
// CLI (on the Mac, over COPIES only; replay.ts loads the agent stack, so export the SITE_* values as run.sh does):
//   node agent/eval/match-census.ts --cases <dir> [--cases <dir>...] --memory <entries.jsonl copy> --world <dir> [--json]
import fs from "node:fs";
import path from "node:path";
import type { MemoryEntry } from "../../broker/memory.ts";
import { loadCases, type Case } from "./cases.ts";
import { vmNamesOf } from "./case-facts.ts";
import { currentAsOf, loadMemoryCopy, matchEntries, type AsOfAlert } from "./memory-asof.ts";
import { loadCaseWorld, worldVmNames } from "./world-replay.ts";
import { fingerprint } from "../src/ledger.ts";

/** One current entry's counts (cases, not alerts: a case with three matching alerts counts once). */
export type CensusRow = { id: string; pattern: number; fingerprint: number; perVm: number; perVmOnly: boolean };

/** A parser for a triage prompt's alerts (replay.ts parseTriagePrompt, injected: replay.ts needs the SITE_* environment). */
export type AlertParser = (prompt: string) => { alerts: AsOfAlert[] } | null;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** True when `name` appears in `text` as a whole token: not preceded by a letter, digit, "_", "." or "-", and not
 *  followed by one of those either (a "." counts as the end of a sentence unless a name character follows it), so web-01 is
 *  not found in web-010, my-web-01 or web-01.lab but is in "failed on web-01.". Case-insensitive (alert texts and VM names are compared as typed elsewhere,
 *  but a census must not miss a name for its case). */
export function nameInText(name: string, text: string): boolean {
	if (!name) return false;
	return new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, "i").test(text);
}

/** The entry with only its fingerprints, or only its pattern part (so each can be matched alone by matchEntries). */
const fpOnly = (e: MemoryEntry): MemoryEntry | null => (e.match.fingerprints?.length ? { ...e, match: { fingerprints: e.match.fingerprints } } : null);
const patternOnly = (e: MemoryEntry): MemoryEntry | null => {
	if (e.match.duty === undefined || e.match.pattern === undefined) return null;
	return { ...e, match: { duty: e.match.duty, pattern: e.match.pattern, ...(e.match.subject !== undefined ? { subject: e.match.subject } : {}) } };
};

/** The VM-scoped fingerprints an alert could carry: for each VM name in its text, scope = name with subject absent or = name. */
function perVmFingerprints(a: AsOfAlert, names: readonly string[]): Set<string> {
	const out = new Set<string>();
	for (const n of names) {
		if (!nameInText(n, a.text)) continue;
		out.add(fingerprint(String(a.duty ?? ""), String(a.text ?? ""), n));
		out.add(fingerprint(String(a.duty ?? ""), String(a.text ?? ""), n, n));
	}
	return out;
}

/**
 * The census. `entries` is the verified copy (loadMemoryCopy); the current entries are its chain heads after every line.
 * Cases that are not triage cases, or whose prompt does not parse, have no alerts and match nothing. `worldDir` is where the
 * case's world snapshots are (a case without one uses the VM names of its recorded calls).
 */
export function census(cases: readonly Case[], entries: readonly MemoryEntry[], worldDir: string, parse: AlertParser): CensusRow[] {
	const last = entries.reduce((t, e) => Math.max(t, Date.parse(e.at) || 0), 0);
	const current = currentAsOf(entries, new Date(last).toISOString());
	// Per case once: its alerts and its VM names (the world's list first, the tape's records added).
	const prepared = cases.map((c) => {
		const p = c.kind === "triage" ? parse(c.prompt) : null;
		if (!p || !p.alerts.length) return null;
		const { world } = loadCaseWorld(c, worldDir);
		const names = [...new Set([...worldVmNames(world).values(), ...vmNamesOf(c)])];
		const vmFps = new Set<string>();
		for (const a of p.alerts) for (const f of perVmFingerprints(a, names)) vmFps.add(f);
		return { alerts: p.alerts, vmFps };
	}).filter((x): x is { alerts: AsOfAlert[]; vmFps: Set<string> } => x !== null);
	return current.map((e) => {
		const fe = fpOnly(e), pe = patternOnly(e);
		let pattern = 0, fp = 0, perVm = 0;
		for (const c of prepared) {
			if (pe && matchEntries([pe], c.alerts).length) pattern++;
			if (fe && matchEntries([fe], c.alerts).length) fp++;
			if (fe && fe.match.fingerprints!.some((f) => c.vmFps.has(f))) perVm++;
		}
		return { id: e.id, pattern, fingerprint: fp, perVm, perVmOnly: !!fe && pattern === 0 && fp === 0 && perVm > 0 };
	});
}

/** The totals the task report records. */
export function censusTotals(rows: readonly CensusRow[], cases: number, triageParsed: number) {
	return {
		cases, triage_parsed: triageParsed, entries_current: rows.length,
		matching_some_case: rows.filter((r) => r.pattern + r.fingerprint > 0).length,
		matching_none: rows.filter((r) => r.pattern + r.fingerprint === 0).length,
		per_vm_only: rows.filter((r) => r.perVmOnly).length,
	};
}

// ---- CLI ----------------------------------------------------------------------------------------------------------------

/** One line on stderr or stdout, control characters replaced. */
const line = (m: string) => m.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
const USAGE = "usage: match-census.ts --cases <dir> [--cases <dir>...] --memory <entries copy> --world <dir> [--json]";

export async function main(argv: readonly string[], out: (s: string) => void = (s) => process.stdout.write(line(s) + "\n"), err: (s: string) => void = (s) => process.stderr.write(line(s) + "\n")): Promise<number> {
	const dirs: string[] = [];
	let memory: string | undefined, world: string | undefined, json = false;
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i], v = argv[i + 1];
		if (k === "--json") { json = true; continue; }
		if ((k === "--cases" || k === "--memory" || k === "--world") && v !== undefined) {
			if (k === "--cases") dirs.push(v); else if (k === "--memory") memory = v; else world = v;
			i++; continue;
		}
		err(`census: unknown or incomplete argument; ${USAGE}`);
		return 64;
	}
	if (!dirs.length || memory === undefined || world === undefined) { err(`census: --cases, --memory and --world are required; ${USAGE}`); return 64; }
	let cases: Case[] = [];
	for (const d of dirs) {
		if (!fs.existsSync(d)) { err(`census: no cases folder ${path.basename(d)}`); return 65; }
		// A bad case file's error could quote its content: only the folder's name is said.
		try { cases = cases.concat(loadCases(d)); } catch { err(`census: a case file in ${path.basename(d)} does not load`); return 65; }
	}
	let entries: MemoryEntry[];
	// loadMemoryCopy's errors are fixed words with line numbers and ids only.
	try { entries = loadMemoryCopy(memory); } catch (e: any) { err(`census: ${String(e?.message ?? e).slice(0, 160)}`); return 65; }
	let parse: AlertParser;
	try { parse = (await import("./replay.ts")).parseTriagePrompt as AlertParser; }
	catch { err("census: replay.ts does not load (export the SITE_* values as run.sh does)"); return 65; }
	const rows = census(cases, entries, world, parse);
	const parsed = cases.filter((c) => c.kind === "triage" && !!parse(c.prompt)?.alerts.length).length;
	const totals = censusTotals(rows, cases.length, parsed);
	if (json) { out(JSON.stringify({ totals, rows })); return 0; }
	out(`census: ${totals.cases} cases (${totals.triage_parsed} triage with alerts), ${totals.entries_current} current entries: ${totals.matching_some_case} match some case, ${totals.matching_none} match none, ${totals.per_vm_only} of those only by a per-VM fingerprint`);
	for (const r of rows) out(`${r.id} pattern=${r.pattern} fingerprint=${r.fingerprint} per_vm=${r.perVm}${r.perVmOnly ? " per_vm_only" : ""}`);
	return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
