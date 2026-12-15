// match-census.ts: which current memory entries the eval's matcher can serve to a case (RSI R1 Task 1, experiment E6).
//
// The trial of a lesson (R1) replays the past cases its match selects. Before E6, memory-asof.ts rebuilt every alert's ledger
// fingerprint with scope "host", while the live ledger hashes a VM-scoped alert with its VM name and the event's subject.
// Since E6 the replay uses the fingerprint the world record kept (`fp`), else a rebuild with the alert's VM scope
// (memory-asof.ts header). This census counts, per CURRENT entry (the head of each chain in the copy, retractions applied),
// how many cases it matches, before and after that change, in one run:
//   - patternHost / host:    by pattern (subject "host") / by fingerprint, as before E6: the prompt's alerts, scope "host";
//   - pattern / fingerprint: the same as the replay serves them now: recorded fp and VM joined from the case's world
//                            snapshot (withWorldAlerts), scope from its VM list (scopeByName); a case with no snapshot
//                            stays "host";
//   - perVm:                 an ESTIMATE of what a VM scope could reach even without a recorded fp or a world: for each alert,
//                            each VM name of the case (the snapshot's VM list, else the VM records of its recorded calls)
//                            that appears in the text as a whole token, hashed as scope = that name with subject absent and
//                            with subject = that name (duties.ts diff(..., "vm")). Events whose subject is something else
//                            (guard rule, inventory problem key, autopilot runbook) cannot be rebuilt from the text.
// `fingerprint` is split by mechanism: `fingerprintFp` = cases matched through a fingerprint the world record kept (exact),
// `fingerprintRebuilt` = cases matched only through a rebuilt one.
// `perVmOnly` = the entry has fingerprints, matched no case before E6 (patternHost 0, host 0), and matches at least one case
// now (fingerprint) or by the estimate (perVm): the entries a per-VM scope brings (or could bring) into trials. It is split
// the same way: `perVmOnlyFp` (some case through a recorded fp) and `perVmOnlyRebuilt` (some case through a VM rebuild, now or
// by the estimate); an entry can be both.
// Totals also say how many cases carried a recorded fp ("fp recorded") and how many were matched by rebuild only ("rebuilt").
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
import { currentAsOf, loadMemoryCopy, matchEntries, nameInText, scopeByName, withWorldAlerts, type AsOfAlert } from "./memory-asof.ts";
import { loadCaseWorld, worldAlertsOf, worldVmNames } from "./world-replay.ts";
import { fingerprint } from "../src/ledger.ts";

export { nameInText };

/** One current entry's counts (cases, not alerts: a case with three matching alerts counts once). */
export type CensusRow = { id: string; patternHost: number; host: number; pattern: number; fingerprint: number; fingerprintFp: number; fingerprintRebuilt: number;
	perVm: number; perVmOnly: boolean; perVmOnlyFp: boolean; perVmOnlyRebuilt: boolean };

/** A parser for a triage prompt's alerts (replay.ts parseTriagePrompt, injected: replay.ts needs the SITE_* environment). */
export type AlertParser = (prompt: string) => { alerts: AsOfAlert[] } | null;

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

type Prepared = { plain: AsOfAlert[]; joined: AsOfAlert[]; scopeOf?: (a: AsOfAlert) => string; vmFps: Set<string>; fpRecorded: boolean };

/**
 * The census. `entries` is the verified copy (loadMemoryCopy); the current entries are its chain heads after every line.
 * Cases that are not triage cases, or whose prompt does not parse, have no alerts and match nothing. `worldDir` is where the
 * cases' world snapshots are. `parse` is replay.ts parseTriagePrompt (injected so this module loads without SITE_* values).
 */
export function census(cases: readonly Case[], entries: readonly MemoryEntry[], worldDir: string, parse: AlertParser): CensusRow[] {
	return censusWith(prepare(cases, worldDir, parse), entries);
}

function prepare(cases: readonly Case[], worldDir: string, parse: AlertParser): Prepared[] {
	return cases.map((c): Prepared | null => {
		const p = c.kind === "triage" ? parse(c.prompt) : null;
		if (!p || !p.alerts.length) return null;
		const { world } = loadCaseWorld(c, worldDir);
		const vmNames = worldVmNames(world);
		const joined = world ? withWorldAlerts(p.alerts, worldAlertsOf(world)) : p.alerts;
		const names = [...new Set([...vmNames.values(), ...vmNamesOf(c)])];
		const vmFps = new Set<string>();
		for (const a of p.alerts) for (const f of perVmFingerprints(a, names)) vmFps.add(f);
		return { plain: p.alerts, joined, ...(world ? { scopeOf: scopeByName(vmNames) } : {}), vmFps, fpRecorded: joined.some((a) => typeof a.fp === "string") };
	}).filter((x): x is Prepared => x !== null);
}

function censusWith(prepared: readonly Prepared[], entries: readonly MemoryEntry[]): CensusRow[] {
	const last = entries.reduce((t, e) => Math.max(t, Date.parse(e.at) || 0), 0);
	const current = currentAsOf(entries, new Date(last).toISOString());
	return current.map((e) => {
		const fe = fpOnly(e), pe = patternOnly(e);
		let patternHost = 0, host = 0, pattern = 0, fp = 0, viaFp = 0, perVm = 0;
		for (const c of prepared) {
			if (pe && matchEntries([pe], c.plain).length) patternHost++;
			if (fe && matchEntries([fe], c.plain).length) host++;
			if (pe && matchEntries([pe], c.joined, c.scopeOf).length) pattern++;
			if (fe && matchEntries([fe], c.joined, c.scopeOf).length) {
				fp++;
				// The mechanism: one of the entry's fingerprints is a fingerprint the record kept (exact), else a rebuild matched.
				if (fe.match.fingerprints!.some((f) => c.joined.some((a) => a.fp === f))) viaFp++;
			}
			if (fe && fe.match.fingerprints!.some((f) => c.vmFps.has(f))) perVm++;
		}
		const perVmOnly = !!fe && patternHost === 0 && host === 0 && (fp > 0 || perVm > 0);
		return { id: e.id, patternHost, host, pattern, fingerprint: fp, fingerprintFp: viaFp, fingerprintRebuilt: fp - viaFp, perVm, perVmOnly,
			perVmOnlyFp: perVmOnly && viaFp > 0, perVmOnlyRebuilt: perVmOnly && (fp - viaFp > 0 || perVm > 0) };
	});
}

/** The totals the task report records. `fpRecorded`: parsed triage cases whose world record carried at least one fp. */
export function censusTotals(rows: readonly CensusRow[], cases: number, triageParsed: number, fpRecorded = 0) {
	return {
		cases, triage_parsed: triageParsed, fp_recorded: fpRecorded, rebuilt: triageParsed - fpRecorded, entries_current: rows.length,
		matching_before: rows.filter((r) => r.patternHost + r.host > 0).length,
		matching_now: rows.filter((r) => r.pattern + r.fingerprint > 0).length,
		matching_none_now: rows.filter((r) => r.pattern + r.fingerprint === 0).length,
		per_vm_only: rows.filter((r) => r.perVmOnly).length,
		per_vm_only_via_fp: rows.filter((r) => r.perVmOnlyFp).length,
		per_vm_only_via_rebuild: rows.filter((r) => r.perVmOnlyRebuilt).length,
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
	// loadCaseWorld warns on stderr naming the CASE; those lines are held back here and only counted.
	let held = 0;
	const write = process.stderr.write.bind(process.stderr);
	(process.stderr as any).write = () => { held++; return true; };
	let prepared: Prepared[];
	try { prepared = prepare(cases, world, parse); } finally { (process.stderr as any).write = write; }
	if (held) err(`census: ${held} world snapshot warning(s) held back (they name cases); those cases count without a snapshot`);
	const rows = censusWith(prepared, entries);
	const totals = censusTotals(rows, cases.length, prepared.length, prepared.filter((p) => p.fpRecorded).length);
	if (json) { out(JSON.stringify({ totals, rows })); return 0; }
	out(`census: ${totals.cases} cases (${totals.triage_parsed} triage with alerts: ${totals.fp_recorded} fp recorded, ${totals.rebuilt} rebuilt), ${totals.entries_current} current entries: ${totals.matching_before} matched some case before E6, ${totals.matching_now} now, ${totals.matching_none_now} none now, ${totals.per_vm_only} only by a per-VM fingerprint (${totals.per_vm_only_via_fp} via a recorded fp, ${totals.per_vm_only_via_rebuild} via a VM rebuild)`);
	for (const r of rows) out(`${r.id} before: pattern=${r.patternHost} fingerprint=${r.host} now: pattern=${r.pattern} fingerprint=${r.fingerprint} (fp=${r.fingerprintFp} rebuilt=${r.fingerprintRebuilt}) per_vm_estimate=${r.perVm}${r.perVmOnly ? ` per_vm_only(${[r.perVmOnlyFp ? "fp" : "", r.perVmOnlyRebuilt ? "rebuild" : ""].filter(Boolean).join("+")})` : ""}`);
	return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
