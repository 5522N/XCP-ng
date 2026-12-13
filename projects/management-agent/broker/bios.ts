// bios.ts: the broker's side of host_bios (roadmap 2.2, design docs/superpowers/specs/2026-12-13-host-bios-design.md;
// rulings A-H). A BIOS cooling experiment under one owner Touch ID: set a value, reboot the host, watch the controller for a
// while, and back out (a second reboot) if it runs hot. This file holds the PURE parts, shared with plans.ts and the job:
//
//   1. The catalogue (projects/xcpng-migration/bios-catalogue.json, tracked, reviewed, no site values): which settings may
//      change, to which values, and the back-out rule fixed per setting (not per plan). checkBiosCatalogue validates it.
//   2. The back-out rule (evalBackout): trips when EITHER the ssacli controller reading (ctrl) or the iLO slot sensor (slot)
//      is at or over its limit on `consecutive` readings of that source in a row; the watch is blind when NEITHER source gave
//      a valid reading for `blind_min` minutes (no watch, no success). scripts/bios-apply.sh carries a zsh copy of the same
//      rule; both run over projects/xcpng-migration/bios-rule-fixtures.json, so the two cannot drift apart unseen.
//   3. The time budget (cycleBudgetMs, latestStart): a start is allowed only if the worst case (cycle + watch + back-out
//      cycle) ends before the owner's 21:30 quiet-hours line; otherwise the plan is held to 09:00 like any quiet-hours plan.
//
// The lock hand-over for the watch (lockSetKind) is in broker.ts next to lockAddVms: that file owns the lock rules.
// Imports nothing from broker.ts or plans.ts (importing broker.ts starts a broker).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inQuietHours, nextQuietEnd, QUIET_FROM } from "./quiet-hours.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const BIOS_CATALOGUE_FILE = join(HERE, "../../xcpng-migration/bios-catalogue.json");
export const BIOS_RULE_FIXTURES_FILE = join(HERE, "../../xcpng-migration/bios-rule-fixtures.json");

/** The back-out rule as the catalogue pins it. Times in minutes, temperatures in degrees C. */
export type BackoutRule = { watch_min: number; ctrl_c: number; slot_c: number; consecutive: number; blind_min: number };
export type BiosEntry = { setting: string; values: string[]; backout: BackoutRule; _why?: string };
export type BiosCatalogue = { entries: Record<string, BiosEntry> };

/** The only settings the code knows how to handle; a catalogue key outside this list is refused (a new setting is a
 *  reviewed code change, not only a data change). */
const KNOWN_SETTINGS = ["ThermalConfig"];
/** A value is what the iLO's Bios/Settings takes: plain letters and digits, so nothing odd can reach a PATCH body. */
const VALUE_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
/** Allowed ranges of the rule's numbers: [min, max], whole numbers except where noted. A catalogue outside them is a typo. */
const RANGES: Record<keyof BackoutRule, [number, number]> = { watch_min: [5, 180], ctrl_c: [40, 110], slot_c: [40, 110], consecutive: [1, 10], blind_min: [1, 30] };

/** Why a parsed catalogue is not acceptable, as ONE line, or undefined when it is. */
export function checkBiosCatalogue(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "the catalogue is not an object";
	const entries = (raw as any).entries;
	if (!entries || typeof entries !== "object" || Array.isArray(entries)) return "entries is not an object";
	const keys = Object.keys(entries);
	if (!keys.length) return "no entries";
	for (const key of keys) {
		if (!KNOWN_SETTINGS.includes(key)) return `unknown setting key ${JSON.stringify(key).slice(0, 60)}`;
		const e = entries[key];
		if (!e || typeof e !== "object" || Array.isArray(e)) return `${key}: not an object`;
		for (const f of Object.keys(e)) if (!["setting", "values", "backout", "_why"].includes(f)) return `${key}: unknown field ${JSON.stringify(f).slice(0, 40)}`;
		if (e.setting !== key) return `${key}: setting must equal its key`;
		if (!Array.isArray(e.values) || !e.values.length) return `${key}: values is empty`;
		const seen = new Set<string>();
		for (const v of e.values) {
			if (typeof v !== "string" || !VALUE_RE.test(v)) return `${key}: a value is not plain letters and digits`;
			if (seen.has(v)) return `${key}: duplicate value ${v}`;
			seen.add(v);
		}
		const b = e.backout;
		if (!b || typeof b !== "object" || Array.isArray(b)) return `${key}: backout is not an object`;
		for (const f of Object.keys(b)) if (!(f in RANGES)) return `${key}: unknown backout field ${JSON.stringify(f).slice(0, 40)}`;
		for (const [f, [lo, hi]] of Object.entries(RANGES)) {
			const x = b[f];
			if (typeof x !== "number" || !Number.isInteger(x)) return `${key}: backout.${f} is not a whole number`;
			if (x < lo || x > hi) return `${key}: backout.${f} ${x} is outside ${lo}-${hi}`;
		}
	}
	return undefined;
}

/** Read and validate the catalogue; throws (one line) when the file is missing, not JSON or not valid. */
export function loadBiosCatalogue(file: string = BIOS_CATALOGUE_FILE): BiosCatalogue {
	let raw: unknown;
	try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e: any) { throw new Error(`bios catalogue unreadable (${typeof e?.code === "string" ? e.code : "not JSON"})`); }
	const why = checkBiosCatalogue(raw);
	if (why) throw new Error(`bios catalogue invalid: ${why}`);
	return raw as BiosCatalogue;
}

// ---------------------------------------------------------------------------------------------------------------------
// The back-out rule

export type Reading = { at: number; ctrl: number | null; slot: number | null };
export type BackoutVerdict = { trip: false } | { trip: true; reason: "ctrl" | "slot" | "blind"; detail: string };
/** A reading counts only when it is a finite number within 5-125 C: 0, 255, NaN and the like are a sensor saying nothing. */
export const validTemp = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 5 && x <= 125;

/** Decide whether the watch must back out. Pure. `at`, `now` and `startedAt` are epoch SECONDS (the fixtures file and the zsh
 *  copy use seconds); `startedAt` is when the watch began (the blind clock's start before any valid reading). Only readings
 *  from `startedAt` to `now` are used (older ones belong to an earlier watch), ordered by time. For each source separately, the readings that carry a valid value form a
 *  sequence (a null or invalid value between them neither resets nor counts); `consecutive` of them in a row at or over the
 *  limit trips the rule, ctrl first. Blind: no valid reading from either source for blind_min minutes, measured from the
 *  newest valid reading or, with none, from startedAt, and exactly blind_min counts. A trip is reported before blindness. */
export function evalBackout(readings: Reading[], rule: BackoutRule, now: number, startedAt: number): BackoutVerdict {
	const rs = (Array.isArray(readings) ? readings : []).filter((r) => r && typeof r.at === "number" && Number.isFinite(r.at) && r.at >= startedAt && r.at <= now).sort((a, b) => a.at - b.at);
	for (const [src, limit] of [["ctrl", rule.ctrl_c], ["slot", rule.slot_c]] as const) {
		let run = 0, peak = -Infinity;
		for (const r of rs) {
			const v = r[src];
			if (!validTemp(v)) continue; // no value from this source in this reading: neither counts nor resets
			if (v >= limit) { run++; peak = Math.max(peak, v); if (run >= rule.consecutive) return { trip: true, reason: src, detail: `${src === "ctrl" ? "controller" : "slot sensor"} at or over ${limit} C on ${rule.consecutive} readings in a row (highest ${peak} C)` }; }
			else { run = 0; peak = -Infinity; }
		}
	}
	let lastValid = startedAt;
	for (const r of rs) if ((validTemp(r.ctrl) || validTemp(r.slot)) && r.at > lastValid) lastValid = r.at;
	if (now - lastValid >= rule.blind_min * 60) return { trip: true, reason: "blind", detail: `no usable controller or slot reading for ${rule.blind_min} minutes` };
	return { trip: false };
}

// ---------------------------------------------------------------------------------------------------------------------
// The time budget

export const BUDGET_FLOOR_MS = 15 * 60_000;
export const BUDGET_DEFAULT_MS = 20 * 60_000;
export const BUDGET_MIN_SAMPLES = 3;
/** The budget never exceeds 60 min: with few samples p90 is the maximum, so one freak sample must not make every start refuse. */
export const BUDGET_CAP_MS = 60 * 60_000;

/** The time one host cycle (guests down, host reboot, guests up, checks) is budgeted at: the 90th percentile (nearest rank) of
 *  measured cycle durations in ms, at least 15 min and at most 60 min. Samples that are not finite positive numbers are dropped; with fewer than
 *  3 good ones the default is 20 min. */
export function cycleBudgetMs(history: number[]): number {
	const xs = (Array.isArray(history) ? history : []).filter((x) => typeof x === "number" && Number.isFinite(x) && x > 0).sort((a, b) => a - b);
	if (xs.length < BUDGET_MIN_SAMPLES) return BUDGET_DEFAULT_MS;
	const p90 = xs[Math.max(0, Math.ceil(0.9 * xs.length) - 1)];
	return Math.min(BUDGET_CAP_MS, Math.max(BUDGET_FLOOR_MS, p90));
}

/** Durations (ms) of host cycles that make a fair sample of one reboot cycle, from the broker's state files
 *  (STATE_DIR/maintenance/<plan>.json: JSON lines, the first is the "recorded" record, the last the final step; see
 *  scripts/lib/cycle-state.py). Counted only: job "maintenance" mode "reboot", or job "firmware" whose file shows the host
 *  came back (step host_back; an iLO-only flash never reboots the host); AND the last step is "done"; AND no line says
 *  guests_held; AND at most one "run" line (more means the cycle was interrupted and resumed, so its length includes the wait).
 *  Power-off cycles (their length includes the time the host stays off) and job "bios" (spans the watch) never count.
 *  Duration = last line's `at` minus the first line's. Skipped, never an error: a missing folder, a torn or empty file, a file
 *  with one line, a non-JSON name. */
export function readCycleDurations(dir: string): number[] {
	let names: string[];
	try { names = readdirSync(dir); } catch { return []; }
	const out: number[] = [];
	for (const n of names) {
		if (!n.endsWith(".json")) continue;
		try {
			const recs = readFileSync(join(dir, n), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
			if (recs.length < 2) continue;
			const first = recs[0], last = recs[recs.length - 1];
			const reboot = (first?.job === "maintenance" && first?.mode === "reboot") || (first?.job === "firmware" && recs.some((r) => r?.step === "host_back"));
			if (!reboot || last?.step !== "done") continue;
			if (recs.some((r) => r?.guests_held === true)) continue;
			if (recs.filter((r) => r && typeof r === "object" && "run" in r).length > 1) continue;
			const a = Date.parse(first?.at), b = Date.parse(last?.at);
			if (Number.isFinite(a) && Number.isFinite(b) && b > a) out.push(b - a);
		} catch { /* a torn or foreign file: skipped */ }
	}
	return out;
}

/** Whether a host_bios job may START at `now`: its worst-case end (the cycle, the watch and a back-out cycle: now + 2 x budget
 *  + watch) must be before 21:30 local the same day, and `now` must not itself be inside quiet hours (21:30-09:00). When it
 *  may not, holdUntil is the next 09:00 local (quiet-hours.ts nextQuietEnd), where the same check is made again. `endsBy` is
 *  the computed worst-case end either way. */
export function latestStart(now: Date, budgetMs: number, watchMin: number): { ok: boolean; endsBy: Date; holdUntil?: Date } {
	const endsBy = new Date(now.getTime() + 2 * budgetMs + watchMin * 60_000);
	const [h, m] = QUIET_FROM.split(":").map(Number);
	const limit = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
	const ok = !inQuietHours(now) && endsBy.getTime() < limit.getTime();
	return ok ? { ok, endsBy } : { ok, endsBy, holdUntil: nextQuietEnd(now) };
}
