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
import { appendFileSync, chmodSync, closeSync, constants as FS, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inQuietHours, nextQuietEnd, QUIET_FROM, QUIET_TO } from "./quiet-hours.ts";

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
 *  with one line, a non-JSON name. `only` (Task 4), when given, must accept a file name for it to be read. */
export function readCycleDurations(dir: string, only?: (name: string) => boolean): number[] {
	let names: string[];
	try { names = readdirSync(dir); } catch { return []; }
	const out: number[] = [];
	for (const n of names) {
		if (!n.endsWith(".json")) continue;
		// Task 4: `only` keeps one plan's files (the bios folder holds every run's cycle files side by side).
		if (only && !only(n)) continue;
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

// ---------------------------------------------------------------------------------------------------------------------
// Task 4: what the broker reads from the job, the experiment ledger, the report and the card. Pure functions (the clock and
// the metrics come in as arguments) plus small file readers and one appender for the broker's own state folder.

/** The job's push title (plans.ts pushSpec) and the hold bound of a latest-start hold: a hold set at the latest start (as
 *  early as 16:30 with the 60 min budget cap and a 180 min watch) lasts until 09:00 the next day, longer than quiet hours'
 *  own 12.5 h bound, so plans.ts honours a host_bios held_until this far after the hold (plus DST slack). */
export const BIOS_PUSH_TITLE = "BIOS experiment";
export const BIOS_HOLD_MAX_MS = 18 * 3600_000;
/** The job's script (scripts/bios-apply.sh <setting> <value> <plan id>). */
export const BIOS_SCRIPT = "bios-apply.sh";
const PLAN_RE = /^p-[a-z0-9]{10,40}$/;
/** The STEP names bios-apply.sh prints (its header: "Progress lines for the broker"). */
const STEP_NAMES = new Set(["previous", "patched", "cycle-begin", "active", "watch-begin", "watch-end", "a1-wait", "backout-begin", "stop-refused"]);
/** The ledger file in STATE_DIR/bios/ (one JSON line per finished run). */
export const BIOS_LEDGER_FILE = "experiments.jsonl";
export const biosDir = (stateDir: string) => join(stateDir, "bios");

export type BiosLine = { kind: "step"; name: string; detail: string } | { kind: "reading"; at: number; ctrl: number | null; slot: number | null };
/** One job log line as the broker reads it, or null. Only lines that START with the job's own words count (every other line
 *  of the job starts with the time, so no text from dom0, a guest or the iLO can begin a line with STEP or READING).
 *  READING <epoch> <ctrl|-> <slot|->: exactly three fields after the word; the epoch a whole positive number; a value that
 *  is "-" or not a valid temperature (validTemp) is null; anything else malformed makes the line garbage (null). */
export function parseBiosLine(line: string): BiosLine | null {
	const l = String(line ?? "").replace(/\r$/, "");
	let m = /^STEP ([a-z0-9-]{1,20})(?: (.*))?$/.exec(l);
	if (m) return STEP_NAMES.has(m[1]) ? { kind: "step", name: m[1], detail: (m[2] ?? "").slice(0, 300) } : null;
	m = /^READING (\d{1,11}) (\S+) (\S+)$/.exec(l);
	if (!m) return null;
	const at = Number(m[1]);
	if (!(at > 0)) return null;
	const val = (x: string): number | null | undefined => {
		if (x === "-") return null;
		// Final review item 8: what the job's rule accepts (lib/bios-lib.zsh bios_valid: an optionally signed plain decimal with
		// any number of decimals, e.g. an iLO reading of 67.375), bounded in length; anything else makes the line garbage.
		if (!/^-?\d{1,6}(?:\.\d{1,12})?$/.test(x)) return undefined;
		const v = Number(x);
		// Validity is judged on the value as the job judged it; only the stored value is rounded (2 decimals, for the
		// ledger and the console), so a reading the job counted is never dropped here.
		return validTemp(v) ? Math.round(v * 100) / 100 : null;
	};
	const ctrl = val(m[2]), slot = val(m[3]);
	if (ctrl === undefined || slot === undefined) return null;
	return { kind: "reading", at, ctrl, slot };
}
/** Complete lines of a log text (an unterminated last line is kept only when `final`: the job has ended). */
const completeLines = (text: string, final: boolean): string[] => {
	const t = String(text ?? "");
	const parts = t.split("\n");
	if (!final) parts.pop(); // the text after the last line break is still being written (or empty)
	return parts;
};
/** Every READING of a log text, in log order (complete lines and the last one too: a reading is one short line). */
export function readingsFromLog(text: string): Reading[] {
	const out: Reading[] = [];
	for (const l of completeLines(text, true)) { const b = parseBiosLine(l); if (b?.kind === "reading") out.push({ at: b.at, ctrl: b.ctrl, slot: b.slot }); }
	return out;
}
/** The lock kind a running job's log asks for (Ruling B): "job" after its last complete "STEP watch-begin", "maintenance"
 *  after its last complete "STEP backout-begin", null before either. Derived from the whole log at each poll (idempotent),
 *  never from an offset: a missed line can never leave a job lock over a host cycle. */
export function lockKindFromLog(text: string, final: boolean): "job" | "maintenance" | null {
	let kind: "job" | "maintenance" | null = null;
	for (const l of completeLines(text, final)) {
		const b = parseBiosLine(l);
		if (b?.kind !== "step") continue;
		if (b.name === "watch-begin") kind = "job";
		else if (b.name === "backout-begin") kind = "maintenance";
	}
	return kind;
}
export type BiosEnd = { kind: "ok" } | { kind: "backed_out"; previous: string; reason: string } | { kind: "failed"; step: string; reason: string } | null;
/** The job's final line, judged for THIS plan's setting and value (the whole line, as the other host verbs settle). */
export function parseBiosEnd(line: string, setting: string, value: string): BiosEnd {
	const l = String(line ?? "");
	if (l === `BIOS_OK ${setting} ${value}`) return { kind: "ok" };
	let m = /^BIOS_BACKED_OUT (\S+) (\S+) -> (\S+) \(([a-z-]{1,20})\)$/.exec(l);
	if (m) return m[1] === setting && m[2] === value ? { kind: "backed_out", previous: m[3].slice(0, 40), reason: m[4] } : null;
	m = /^BIOS_FAILED (\S{1,60}) ?(.*)$/.exec(l);
	if (m) return { kind: "failed", step: m[1], reason: m[2].slice(0, 400) };
	return null;
}
/** A job's final line of any kind (the exit-143 test: no such line = an external ending, resumed). */
export const BIOS_FINAL_RE = /^BIOS_(OK|BACKED_OUT|FAILED) /;

// ---- the job's state file (bios/<plan>.state.json, written atomically by bios-apply.sh bs_save) ----
export type BiosJobState = { phase: "experiment" | "watch" | "backout" | "done"; previous: string; setting: string; value: string; watch_started: number | null; backout_reason: string | null; final: string | null };
type StateRead = { ok: true; st: BiosJobState } | { ok: false; why: "missing" | "unreadable" | "invalid"; detail?: string };
/** Reads the job's state file the way the job's own bs_load does: a regular file of this user with no group or other bits,
 *  not a link, one JSON object of the job's shape naming this plan. Never throws. */
export function readBiosJobState(stateDir: string, plan: string): StateRead {
	if (!PLAN_RE.test(plan)) return { ok: false, why: "invalid", detail: "bad plan id" };
	let fd: number;
	try { fd = openSync(join(biosDir(stateDir), `${plan}.state.json`), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); } catch (e: any) {
		return e?.code === "ENOENT" ? { ok: false, why: "missing" } : { ok: false, why: "unreadable", detail: String(e?.code ?? "open failed").slice(0, 40) };
	}
	let text = "";
	try {
		const s = fstatSync(fd);
		const uid = typeof process.getuid === "function" ? process.getuid() : -1;
		if (!s.isFile() || s.uid !== uid || (s.mode & 0o077) !== 0) return { ok: false, why: "unreadable", detail: "not a private regular file of this user" };
		if (s.size > 64 * 1024) return { ok: false, why: "invalid", detail: "too large" };
		const buf = Buffer.alloc(s.size);
		let n = 0;
		while (n < buf.length) { const r = readSync(fd, buf, n, buf.length - n, n); if (r <= 0) break; n += r; }
		text = buf.toString("utf8", 0, n);
	} catch (e: any) { return { ok: false, why: "unreadable", detail: String(e?.code ?? "read failed").slice(0, 40) }; }
	finally { try { closeSync(fd); } catch { /* closed */ } }
	let r: any;
	try { r = JSON.parse(text); } catch { return { ok: false, why: "invalid", detail: "not JSON" }; }
	if (!r || typeof r !== "object" || Array.isArray(r) || r.v !== 1 || r.plan !== plan) return { ok: false, why: "invalid", detail: "another shape or plan" };
	if (!["experiment", "watch", "backout", "done"].includes(r.phase)) return { ok: false, why: "invalid", detail: "unknown phase" };
	const word = (x: unknown) => typeof x === "string" && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(x);
	if (!word(r.setting) || !word(r.value) || !word(r.previous)) return { ok: false, why: "invalid", detail: "setting, value or previous malformed" };
	const ws = r.watch_started;
	if (ws !== null && !(Number.isSafeInteger(ws) && ws > 0)) return { ok: false, why: "invalid", detail: "watch_started" };
	return { ok: true, st: { phase: r.phase, previous: r.previous, setting: r.setting, value: r.value, watch_started: ws,
		backout_reason: typeof r.backout_reason === "string" ? r.backout_reason.slice(0, 20) : null, final: typeof r.final === "string" ? r.final.slice(0, 600) : null } };
}
/** The tag of this plan's NEWEST cycle file in the bios folder (the highest "backout-<n>", else "experiment"), or null. The
 *  files are lib/cycle-state.py's, shaped as maintenance/<plan>.json (job maintenance, mode reboot); the start-guests card
 *  reads the newest (maintenance.ts readCycleStateAt). */
export const BIOS_CYCLE_TAG_RE = /^(experiment|backout-[1-9])$/;
export function biosCycleTag(stateDir: string, plan: string): string | null {
	if (!PLAN_RE.test(plan)) return null;
	let names: string[];
	try { names = readdirSync(biosDir(stateDir)); } catch { return null; }
	let best: string | null = null, n = -1;
	for (const f of names) {
		if (!f.startsWith(`${plan}.`) || !f.endsWith(".json")) continue;
		const tag = f.slice(plan.length + 1, -5);
		if (!BIOS_CYCLE_TAG_RE.test(tag)) continue;
		const k = tag === "experiment" ? 0 : Number(tag.slice(8));
		if (k > n) { n = k; best = tag; }
	}
	return best;
}

// ---- the ledger ----
/** A reading as the ledger keeps it: [epoch s, controller C or null, slot sensor C or null]. */
export type LedgerReading = [number, number | null, number | null];
export type BiosRun = {
	plan: string; setting: string; from: string | null; to: string; started: string; ended: string;
	outcome: "ok" | "backed_out" | "failed"; reason?: string; quiet_hours_backout: boolean;
	readings: LedgerReading[]; cycle_s: number[]; report: BiosReport | null;
	/** "hand": a seed run from LOG.md (HAND_RUNS), never a plan. */
	by?: "hand";
	/** True for a run that only put the previous value back (a restore, not an experiment: nothing was watched). */
	restore?: boolean;
	/** How long the value was watched (s): first to last reading; for a hand run from LOG.md's times. */
	watched_s?: number | null;
	/** Only what was recorded: fan percentages read by hand, and the inlet (null = not recorded). */
	fans_pct?: number[] | null; inlet?: number | null; note?: string;
};
/** The two hand runs of 2026-12-10 (LOG.md 12:17-12:45, local time; December, so UTC equals London time). Only what LOG.md
 *  says: Optimal set 12:17; host back and the value active 12:29; the controller 67 -> 69 -> 70 C and the slot sensor
 *  64 -> 67 C between 12:29 and 12:31 with the fans at 11/8/6 %; backed out 12:31; Increased active again 12:45. Three fans.
 *  The metrics store began 2026-12-10 22:03, after these runs: inlet, cycle times and every other figure are NOT recorded
 *  (null, never invented). The 69 C reading has no recorded time, so it is in the note, not among the readings. */
export const HAND_RUNS: readonly BiosRun[] = Object.freeze([
	{ plan: "hand-2026-12-10-optimal", by: "hand", setting: "ThermalConfig", from: "IncreasedCooling", to: "OptimalCooling", started: "2026-12-10T12:17:00Z", ended: "2026-12-10T12:31:00Z",
		outcome: "backed_out", reason: "ctrl", quiet_hours_backout: false,
		readings: [[Date.UTC(2026, 11, 10, 12, 29) / 1000, 67, 64], [Date.UTC(2026, 11, 10, 12, 31) / 1000, 70, 67]] as LedgerReading[],
		cycle_s: [], report: null, watched_s: 120, fans_pct: [11, 8, 6], inlet: null,
		note: "by hand (two Redfish PATCHes and two clean reboots): controller 67 -> 69 -> 70 C and slot sensor 64 -> 67 C in the two minutes after the host came back, fans 11/8/6 %; backed out by hand at 12:31. Times inferred: LOG.md gives the readings as 'between 12:29 and 12:31', so the first is put at 12:29 and the last at 12:31" },
	{ plan: "hand-2026-12-10-increased", by: "hand", setting: "ThermalConfig", from: "OptimalCooling", to: "IncreasedCooling", started: "2026-12-10T12:31:00Z", ended: "2026-12-10T12:45:00Z",
		outcome: "ok", restore: true, quiet_hours_backout: false, readings: [], cycle_s: [], report: null, watched_s: null, fans_pct: null, inlet: null,
		note: "restored by hand: IncreasedCooling set back after the Optimal trial, active again at 12:45 after a clean reboot; not an experiment, nothing was watched" },
] as BiosRun[]);
const ledgerFile = (stateDir: string) => join(biosDir(stateDir), BIOS_LEDGER_FILE);
/** Append one run (one JSON line) to STATE_DIR/bios/experiments.jsonl; the folder is made 700 and the file 600 when new.
 *  Throws on a write failure (the caller logs it; the plan file stays the record). */
export function appendBiosLedger(stateDir: string, run: BiosRun): void {
	const d = biosDir(stateDir);
	mkdirSync(d, { recursive: true, mode: 0o700 });
	const l = lstatSync(d);
	if (l.isSymbolicLink() || !l.isDirectory()) throw new Error("the bios folder is not a real directory");
	appendFileSync(ledgerFile(stateDir), JSON.stringify(run) + "\n", { mode: 0o600 });
	chmodSync(ledgerFile(stateDir), 0o600);
}
/** The ledger's runs, oldest first as written; a line that is not a JSON object with a plan and a target is skipped. */
export function readBiosLedger(stateDir: string): BiosRun[] {
	let text = "";
	try { text = readFileSync(ledgerFile(stateDir), "utf8"); } catch { return []; }
	const out: BiosRun[] = [];
	for (const l of text.split("\n")) {
		if (!l.trim()) continue;
		try { const r = JSON.parse(l); if (r && typeof r === "object" && typeof r.plan === "string" && typeof r.to === "string" && typeof r.started === "string") out.push(r); } catch { /* a torn line */ }
	}
	return out;
}
/** Every experiment: the hand-run seed (once, whatever the file holds) and the ledger's runs (each plan once, its last line
 *  wins), oldest first by start. */
export function biosExperiments(stateDir: string): BiosRun[] {
	const seen = new Map<string, BiosRun>();
	for (const r of HAND_RUNS) seen.set(r.plan, r);
	const hand = new Set(HAND_RUNS.map((r) => r.plan));
	for (const r of readBiosLedger(stateDir)) if (!hand.has(r.plan)) seen.set(r.plan, r);
	return [...seen.values()].sort((a, b) => a.started.localeCompare(b.started));
}
/** The cycle budget for a new start: cycleBudgetMs over the maintenance folder's clean reboot cycles plus every ledger run's
 *  measured cycle_s (seconds; the bios folder itself is not scanned, which would count those cycles twice). */
export function biosBudgetMs(stateDir: string): number {
	const fromLedger = readBiosLedger(stateDir).flatMap((r) => (Array.isArray(r.cycle_s) ? r.cycle_s : [])).filter((x) => typeof x === "number" && Number.isFinite(x) && x > 0).map((x) => x * 1000);
	return cycleBudgetMs([...readCycleDurations(join(stateDir, "maintenance")), ...fromLedger]);
}

// ---- the report ----
/** The metrics the report reads (broker.ts wires metrics.ts): points [epoch ms, value or null] of one series in [from, to]
 *  (ms), and the series names under a prefix (the fans: hw.fan.N). Pure over these two. */
export type BiosMetrics = { query: (series: string, from: number, to: number) => [number, number | null][]; names: (prefix: string) => string[] };
/** The adapter broker.ts wires: a metrics.ts store (its query and seriesNames) as BiosMetrics. One series per query, at most
 *  1000 points (the store picks the tier: raw within 48 h, 5-min rollups after), [epoch ms, value]; an error answer is []. */
export function biosMetricsFrom(ms: { query: (q: { series: string[]; from: number; to: number; maxPoints?: number }) => { series: { name: string; points: [number, number | null][] }[] }; seriesNames: (prefix?: string) => string[] }): BiosMetrics {
	return {
		query: (series, from, to) => ms.query({ series: [series], from, to, maxPoints: 1000 }).series.find((x) => x.name === series)?.points ?? [],
		names: (prefix) => ms.seriesNames(prefix),
	};
}
export type BiosStat = { peak: number | null; mean: number | null };
export type BiosWindow = { from: number; to: number; ctrl: BiosStat; slot: BiosStat; inlet: number | null; fans: Record<string, number | null> };
export type BiosReport = {
	watch: BiosWindow & { rise_ctrl: number | null; rise_slot: number | null };
	before: BiosWindow; band7: BiosWindow & { days: number };
	fan_delta: number | null; inlet_delta: number | null; verdict: string;
	/** BIOS_REPORT_SAMPLING (fixed): the watch and the before/7-day figures are not sampled alike. */
	sampling: string;
};
const r2 = (x: number) => Math.round(x * 100) / 100;
const statOf = (xs: number[]): BiosStat => (xs.length ? { peak: Math.max(...xs), mean: r2(xs.reduce((a, b) => a + b, 0) / xs.length) } : { peak: null, mean: null });
const meanOf = (xs: number[]): number | null => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const goodVals = (pts: unknown): number[] => (Array.isArray(pts) ? pts : []).map((p) => (Array.isArray(p) ? p[1] : null)).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
/** Rate of rise (C/min) over the first 10 minutes of a series of [epoch s, value]: (last value within 10 min - first) /
 *  minutes between them; null with fewer than two values or no time between them. */
function riseOf(pts: [number, number][]): number | null {
	if (pts.length < 2) return null;
	const t0 = pts[0][0], within = pts.filter(([t]) => t - t0 <= 600);
	const last = within[within.length - 1];
	const mins = (last[0] - t0) / 60;
	return mins > 0 ? r2((last[1] - pts[0][1]) / mins) : null;
}
/** The report's fixed sampling sentence: peaks of the two kinds of window are not like for like. */
export const BIOS_REPORT_SAMPLING = "Watch figures come from the job's own readings every 30 s; the before and 7-day figures come from the stored series, sampled more sparsely (the controller about every 5 min), so their peaks are not like for like.";
/** The fixed-word verdict, built in code (never by a model). A back-out says "hotter" only when the thermal rule tripped
 *  (reason ctrl or slot); every other back-out reason gets fixed words without a thermal judgement (a Stop, a lock that did
 *  not change, guests going down, an overheat episode, a value not active, failed checks, a late resume), and blind says so. */
function verdictOf(outcome: string, reason: string | undefined, hasReadings: boolean, fanDelta: number | null): string {
	if (outcome === "backed_out") {
		const r = typeof reason === "string" && /^[a-z0-9-]{1,20}$/.test(reason) ? reason : null;
		if (r === "ctrl" || r === "slot") {
			if (!hasReadings) return `backed out (${r}): no readings`;
			return fanDelta === null ? `hotter (${r}): backed out; fan change not measured` : fanDelta <= -1 ? `quieter but hotter (${r}): backed out` : `hotter and no quieter (${r}): backed out`;
		}
		if (r === "blind") return "backed out (blind): no readings";
		return r ? `backed out (${r}): no thermal verdict` : "backed out (reason not recorded): no thermal verdict";
	}
	if (!hasReadings) return "no watch readings: no verdict";
	if (outcome === "failed") return "failed: no verdict";
	if (fanDelta === null) return "within limits; fan change not measured";
	return fanDelta <= -1 ? "quieter and within limits" : fanDelta >= 1 ? "louder and within limits" : "no fan change";
}
/** The experiment report (Task 4). The watch window is the job's own readings (first to last; the controller and slot
 *  figures come from them); the BEFORE window is the same length ending at the plan's start (before the PATCH and the
 *  cycle); the 7-day band is the same clock window on each of the 7 days before. Fans (hw.fan.*) and the inlet (hw.inlet,
 *  to tell room heat from the setting) come from the metrics store for all three. A figure with no data is null, never 0.
 *  fan_delta: the mean over fans of (watch mean - before mean), in percentage points; inlet_delta likewise. */
export function buildBiosReport(run: { started: string; outcome: string; reason?: string; readings: LedgerReading[] | Reading[] }, m: BiosMetrics): BiosReport {
	const rd = (Array.isArray(run.readings) ? run.readings : []).map((x: any) => (Array.isArray(x) ? { at: x[0], ctrl: x[1], slot: x[2] } : x) as Reading)
		.filter((x) => x && typeof x.at === "number" && Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
	const startMs = Date.parse(run.started);
	const wFrom = rd.length ? rd[0].at * 1000 : startMs, wTo = rd.length ? rd[rd.length - 1].at * 1000 : startMs;
	const len = Math.max(wTo - wFrom, 10 * 60_000);
	const fanNames = (() => { try { return m.names("hw.fan.").filter((n) => /^hw\.fan\.\d{1,2}$/.test(n)).sort(); } catch { return []; } })();
	const q = (s: string, f: number, t: number): number[] => { try { return goodVals(m.query(s, f, t)); } catch { return []; } };
	const window = (f: number, t: number, ctrlSlot: boolean): BiosWindow => ({
		from: f, to: t, ctrl: ctrlSlot ? statOf(q("hw.ctrl", f, t)) : { peak: null, mean: null }, slot: ctrlSlot ? statOf(q("hw.ctrl.slot", f, t)) : { peak: null, mean: null },
		inlet: meanOf(q("hw.inlet", f, t)), fans: Object.fromEntries(fanNames.map((n) => [n, meanOf(q(n, f, t))])),
	});
	const ctrls = rd.filter((x) => validTemp(x.ctrl)).map((x) => [x.at, x.ctrl] as [number, number]);
	const slots = rd.filter((x) => validTemp(x.slot)).map((x) => [x.at, x.slot] as [number, number]);
	const w = window(wFrom, wTo, false);
	const watch = { ...w, ctrl: statOf(ctrls.map((x) => x[1])), slot: statOf(slots.map((x) => x[1])), rise_ctrl: riseOf(ctrls), rise_slot: riseOf(slots) };
	const before = window(startMs - len, startMs, true);
	// The band: every day's same window pooled (peak = the highest, mean = over all samples).
	const DAY = 86400_000, acc: Record<string, number[]> = { ctrl: [], slot: [], inlet: [] }, fanAcc: Record<string, number[]> = {};
	for (let k = 1; k <= 7; k++) {
		const f = wFrom - k * DAY, t = f + len;
		acc.ctrl.push(...q("hw.ctrl", f, t)); acc.slot.push(...q("hw.ctrl.slot", f, t)); acc.inlet.push(...q("hw.inlet", f, t));
		for (const n of fanNames) (fanAcc[n] ??= []).push(...q(n, f, t));
	}
	const band7 = { from: wFrom - 7 * DAY, to: wFrom - DAY + len, days: 7, ctrl: statOf(acc.ctrl), slot: statOf(acc.slot), inlet: meanOf(acc.inlet), fans: Object.fromEntries(fanNames.map((n) => [n, meanOf(fanAcc[n] ?? [])])) };
	const deltas = fanNames.map((n) => (typeof watch.fans[n] === "number" && typeof before.fans[n] === "number" ? (watch.fans[n] as number) - (before.fans[n] as number) : null)).filter((x): x is number => x !== null);
	const fan_delta = deltas.length && rd.length ? r2(deltas.reduce((a, b) => a + b, 0) / deltas.length) : null;
	const inlet_delta = typeof watch.inlet === "number" && typeof before.inlet === "number" ? r2(watch.inlet - before.inlet) : null;
	return { watch, before, band7, fan_delta, inlet_delta, verdict: verdictOf(run.outcome, run.reason, rd.length > 0, fan_delta), sampling: BIOS_REPORT_SAMPLING };
}

// ---- the history line and the card ----
const localDate = (iso: string) => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "date unknown"; };
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
/** "Last time …" for the card (brief's words): the last run of the same target value, its outcome, peak, fan count and inlet
 *  then, and the fan count and inlet now (`now`, from the metrics store; null = not read). null when no run of that value
 *  exists. Figures never recorded are said so ("inlet not recorded"), never guessed. */
export function biosHistory(runs: readonly BiosRun[], value: string, now: { fans: number | null; inlet: number | null }): { line: string; run: BiosRun } | null {
	const same = runs.filter((r) => r && r.to === value).sort((a, b) => a.started.localeCompare(b.started));
	const r = same[same.length - 1];
	if (!r) return null;
	const ctrlPeak = (() => { const xs = (r.readings ?? []).map((x) => x[1]).filter((v): v is number => validTemp(v)); const p = r.report?.watch?.ctrl?.peak; return typeof p === "number" ? p : xs.length ? Math.max(...xs) : null; })();
	const mins = typeof r.watched_s === "number" && Number.isFinite(r.watched_s) ? Math.round(r.watched_s / 60) : null;
	const at = ctrlPeak === null ? "peak not recorded" : `at ${ctrlPeak} C`;
	const what = r.restore ? `restored ${r.by === "hand" ? "by hand" : "by a plan"} (not an experiment: nothing was watched)`
		// A thermal back-out (ctrl, slot) reads as the brief words it; any other reason is named (it says nothing about heat).
		: r.outcome === "backed_out" ? `backed out${r.reason && r.reason !== "ctrl" && r.reason !== "slot" ? ` (${String(r.reason).slice(0, 20)})` : ""}${mins === null ? "" : ` after ${mins} min`} ${at}`
		: r.outcome === "ok" ? `kept${mins === null ? "" : ` after a ${mins} min watch`}${ctrlPeak === null ? "" : `, peak ${ctrlPeak} C`}`
		: `failed${r.reason ? ` (${String(r.reason).slice(0, 60)})` : ""}`;
	const fansThen = Array.isArray(r.fans_pct) && r.fans_pct.length ? r.fans_pct.length : r.report ? Object.values(r.report.watch.fans).filter((v) => typeof v === "number").length || null : null;
	const inletThen = typeof r.inlet === "number" ? r.inlet : typeof r.report?.watch?.inlet === "number" ? r.report.watch.inlet : null;
	const fanText = (n: number | null, none: string) => (n === null ? none : `${n} fans`);
	const inletText = (x: number | null, none: string) => (x === null ? `inlet ${none}` : `inlet ${Math.round(x)} C`);
	const who = r.by === "hand" ? "by hand" : `plan ${r.plan}`;
	return { run: r, line: `Last time (${localDate(r.started)}, ${who}): ${what}, ${fanText(fansThen, "fans not recorded")}, ${inletText(inletThen, "not recorded")}. Now: ${fanText(now.fans, "fans not read")}, ${inletText(now.inlet, "not read")}.` };
}
/** Final review item 1: the BIOS sentence of a "start guests" card after a host_bios cycle left the guests down. `tag` is the
 *  cycle file the card is for ("experiment" or "backout-<n>"); `js` the job's state file (readBiosJobState), or null when it
 *  cannot be read. The values come from that file only when they passed its word check; the job's last record is named by
 *  its final line's kind and code only (never its free text). Plain words, one paragraph, no site values. */
export function biosGuestsUpNote(tag: string, js: BiosJobState | null): string {
	const trial = js ? `the trial value ${js.value}` : "the trial value";
	const prev = js ? `the previous value ${js.previous}` : "the previous value";
	const prevName = js ? js.previous : "the previous value";
	const Prev = prev[0].toUpperCase() + prev.slice(1);
	const end = js?.final ? parseBiosEnd(js.final, js.setting, js.value) : null;
	const code = (s: string) => (/^[a-z0-9-]{1,40}$/.test(s) ? s : "a failure");
	const last = !js ? "nothing readable (its state file cannot be read)"
		: end?.kind === "ok" ? "BIOS_OK"
		: end?.kind === "backed_out" ? `BIOS_BACKED_OUT (${code(end.reason)})`
		: end?.kind === "failed" ? `BIOS_FAILED ${code(end.step)}`
		: `phase ${js.phase}, no final line`;
	// prev_restore's own words in the final line: "… was set pending again" or "… could not be set pending". Without either,
	// nothing proves the previous value is pending, and the card says so.
	const notPending = !!js?.final && /could not be set pending/i.test(js.final);
	const pendingSaid = !!js?.final && /was set pending again/i.test(js.final);
	if (tag === "experiment") {
		return `BIOS: ${trial} is probably ACTIVE on the host (the experiment's reboot was probably sent and nothing watched it). `
			+ (notPending ? `${Prev} could NOT be set pending (the job's last line says so): set it back by hand first. `
				: pendingSaid ? `${Prev} was set pending (the job's last line says so): it applies only at the next reboot. `
				: `Nothing the job recorded says whether ${prev} is pending (every path that sets it pending again records a final line, so it may well NOT be). `)
			+ (pendingSaid
				? `Before trusting the host, run a host maintenance reboot (host_maintenance reboot) to apply ${prevName}, then check the active value (bios_status). `
				: `Check the pending value first (bios_status): a reboot with the trial value still pending keeps it. Only when it reads ${prevName}, run a host maintenance reboot (host_maintenance reboot) before trusting the host. `)
			+ `The job last recorded: ${last}.`;
	}
	const n = /^backout-([1-9])$/.exec(tag)?.[1] ?? "?";
	return `BIOS: this was back-out cycle ${n}: ${prev} may already be active (the back-out's reboot was probably sent) or still only pending, and ${trial} may still be active. `
		+ `The job last recorded: ${last}. Check the active value (bios_status); if it is not ${prevName}, run a host maintenance reboot (host_maintenance reboot) before trusting the host.`;
}
/** The catalogue's back-out rule in plain words (the card). */
export function biosRuleWords(r: BackoutRule): string {
	return `back out when the controller reads ${r.ctrl_c} C or more, or the slot sensor ${r.slot_c} C or more, on ${r.consecutive} readings in a row, or nothing usable is read for ${r.blind_min} min, during a ${r.watch_min} min watch`;
}
/** The latest start today as "before HH:MM" (latestStart's rule: the worst case must END before 21:30), or the fixed text
 *  for a start that cannot happen today. */
export function biosLatestStartText(now: Date, budgetMs: number, watchMin: number): string {
	const [h, mi] = QUIET_FROM.split(":").map(Number);
	const limit = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, mi, 0, 0);
	const last = new Date(limit.getTime() - 2 * budgetMs - watchMin * 60_000);
	if (!latestStart(now, budgetMs, watchMin).ok) return "not today (quiet hours or too late): it would be held to 09:00";
	return `before ${hhmm(last)}`;
}
/** The host_bios card (one line, plain words): current and new value, the rule, the automatic back-out at any hour (owner's
 *  Ruling D), the latest start today, the last-time line, the guests. */
export function biosSummary(x: { setting: string; from: string; to: string; rule: BackoutRule; budgetMs: number; now: Date; history: string | null; guests: string[] }): string {
	const flat = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, n);
	const cycle = Math.round(x.budgetMs / 60_000);
	const guests = (Array.isArray(x.guests) ? x.guests : []).map((g) => flat(g, 60)).filter(Boolean).join(", ") || "none";
	return `BIOS COOLING EXPERIMENT: ${flat(x.setting, 40)} ${flat(x.from, 40)} -> ${flat(x.to, 40)}. The new value is set, the host reboots cleanly (every running guest down and back, about ${cycle} min), the value is proven active, then the controller is watched: ${biosRuleWords(x.rule)}. If the rule trips, the job sets ${flat(x.from, 40)} back and runs a second host reboot WITHOUT asking, at any hour (quiet hours included: the owner's ruling). It starts only if the worst case (two host cycles and the watch) can end before ${QUIET_FROM}; otherwise, and in quiet hours, it is held to ${QUIET_TO} (the console shows today's latest start). ${x.history ? flat(x.history, 300) : `Last time: no earlier run of ${flat(x.to, 40)}.`} Guests that go down: ${guests}`;
}
