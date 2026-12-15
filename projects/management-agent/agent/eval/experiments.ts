// experiments.ts: the RSI R1 experiments' off switches (design docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md
// section 10: "an off switch that needs no code change (`eval/experiments.json`, read by the nightly; absent = the defaults)").
// Task 4 only READS the file: no experiment logic lives here yet (E1-E5 are built in later tasks and consult these values).
//
// The file is `<eval dir>/experiments.json`, a JSON object. Known keys and their types:
//   e1  boolean                     lessons written from failures (E1)
//   e2  boolean                     case variants (E2)
//   e3  "concurrent" | "serial"     the lab lane (E3); "serial" is its off position
//   e4  boolean                     clef predicts the verdict (E4)
//   e5  boolean                     the weekly leave-one-out (E5)
// A missing key takes its default. Other keys (a later task's reasons, the E3 start night `e3_start`, notes) are ignored by readExperiments, so a later
// task can keep its own fields in the same file. A file that is not JSON, not an object, or holds a known key with the wrong
// type or value is BAD: then every experiment is off (fail closed: a typo must never switch an experiment on), and the caller's
// `note` is told once, in one line. An absent file is not bad: every experiment takes its default.
// Reads the one file. Its writers (each changes only its own keys, atomically, and never touches a BAD file): switchOffE2 below
// (RSI R1 Task 9: E2's own off rule) and, for E3 (RSI R1 Task 10), stepBackE3 (the automatic step back) and markE3DecisionDue
// (the "decision due" said once). The E3 start night `e3_start` ("YYYY-MM-DD") is set BY THE OWNER at deploy; nothing writes it.
import fs from "node:fs";
import path from "node:path";

export type Experiments = { e1: boolean; e2: boolean; e3: "concurrent" | "serial"; e4: boolean; e5: boolean };

/** The file's name inside the eval folder. */
export const EXPERIMENTS_FILE = "experiments.json";
/** The defaults when the file is absent (or a key is missing): every experiment on, the lab lane concurrent (spec section 10). */
export const EXPERIMENT_DEFAULTS: Readonly<Experiments> = Object.freeze({ e1: true, e2: true, e3: "concurrent", e4: true, e5: true });
/** Every experiment off: what a bad file gives. */
export const EXPERIMENTS_OFF: Readonly<Experiments> = Object.freeze({ e1: false, e2: false, e3: "serial", e4: false, e5: false });

const BOOL_KEYS = ["e1", "e2", "e4", "e5"] as const;

/**
 * The experiments' switches from `<evalDir>/experiments.json` (see the header). `note` receives ONE line when the file is bad
 * (never its contents: the file is hand-edited and could hold anything); nothing is said for an absent or good file.
 */
export function readExperiments(evalDir: string, note?: (m: string) => void): Experiments {
	const file = path.join(evalDir, EXPERIMENTS_FILE);
	let text: string;
	try { text = fs.readFileSync(file, "utf8"); }
	catch (e: any) {
		if (e?.code === "ENOENT") return { ...EXPERIMENT_DEFAULTS };
		note?.(`experiments: ${EXPERIMENTS_FILE} cannot be read (${String(e?.code ?? "error")}); every experiment is off tonight`);
		return { ...EXPERIMENTS_OFF };
	}
	const bad = (why: string): Experiments => { note?.(`experiments: ${EXPERIMENTS_FILE} ${why}; every experiment is off tonight`); return { ...EXPERIMENTS_OFF }; };
	let v: any;
	try { v = JSON.parse(text); } catch { return bad("is not JSON"); }
	if (!v || typeof v !== "object" || Array.isArray(v)) return bad("is not a JSON object");
	const out: Experiments = { ...EXPERIMENT_DEFAULTS };
	for (const k of BOOL_KEYS) {
		if (v[k] === undefined) continue;
		if (typeof v[k] !== "boolean") return bad(`has ${k} that is not true or false`);
		out[k] = v[k];
	}
	if (v.e3 !== undefined) {
		if (v.e3 !== "concurrent" && v.e3 !== "serial") return bad("has e3 that is not \"concurrent\" or \"serial\"");
		out.e3 = v.e3;
	}
	return out;
}

/** The key switchOffE2 writes beside `e2` (why and when): readExperiments ignores it. */
export const E2_OFF_KEY = "e2_off";

/**
 * RSI R1 Task 9 (E2, spec: "below 50 %, variants are switched off"): set `"e2": false` in `<evalDir>/experiments.json` with
 * `e2_off: { reason, at }`, keeping every other key as it is. Written atomically (temporary file in the same folder, mode 600,
 * renamed into place). Never touches a file that is BAD for readExperiments (every experiment is already off then, and a
 * hand-edited file is the owner's to repair) or that already has e2 false. Returns true when it wrote. An absent file is
 * created holding only these two keys (the other experiments keep their defaults).
 */
export function switchOffE2(evalDir: string, reason: string, now: Date): boolean {
	return patchExperiments(evalDir, (v) => {
		if (v.e2 === false) return false;
		v.e2 = false;
		v[E2_OFF_KEY] = { reason: oneLine(reason), at: now.toISOString() };
		return true;
	});
}

/** Control characters out, cut to 300 characters: the reasons written into the file are fixed words, cleaned again here. */
const oneLine = (x: string) => String(x).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 300);

/**
 * The shared writer: read the file (an absent one is `{}`), let `change` edit the object in place (it returns false for "nothing
 * to write"), and write it back atomically (temporary file in the same folder, mode 600, renamed into place), every other key kept
 * as it was. Never touches a file that is BAD for readExperiments (every experiment is already off then, and a hand-edited file is
 * the owner's to repair). Returns true when it wrote.
 */
function patchExperiments(evalDir: string, change: (v: Record<string, unknown>) => boolean): boolean {
	const file = path.join(evalDir, EXPERIMENTS_FILE);
	let v: Record<string, unknown> = {};
	if (fs.existsSync(file)) {
		let bad = false;
		readExperiments(evalDir, () => { bad = true; });
		if (bad) return false;
		try { v = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return false; }
	}
	if (!change(v)) return false;
	fs.mkdirSync(evalDir, { recursive: true, mode: 0o700 });
	const tmp = path.join(evalDir, `.${EXPERIMENTS_FILE}.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
	fs.chmodSync(tmp, 0o600);
	fs.renameSync(tmp, file);
	return true;
}

// ---- E3: the lab lane's week (RSI R1 Task 10; spec "E3. The lab lane, measured" and its 2026-12-15 correction) -------------
// The lab lane is the LAB model's own work (E1's candidate writing and model selection). For E3_WEEK_NIGHTS nights from the
// owner's `e3_start` it may run CONCURRENTLY with the baseline (when `e3` is "concurrent"); every other night it is serial (after
// the trial step). The nightly steps back BY ITSELF (stepBackE3) when a concurrent night measured the live p90 more than 25 % over
// its pre-deploy median or memory over 75 % of RAM; after the week it says "decision due" ONCE (markE3DecisionDue) and never
// decides anything.

/** The owner's start night ("YYYY-MM-DD", the nightly's night = its start date). Absent or malformed: no E3 week. */
export const E3_START_KEY = "e3_start";
/** Written beside `"e3": "serial"` by the automatic step back: `{ reason, night, at }` (an owner's own "serial" has none). */
export const E3_OFF_KEY = "e3_off";
/** The night the "decision due" clause was said (so it is said once, even when a night after the week was missed). */
export const E3_DUE_KEY = "e3_due_said";
/** The E3 week's length in nights (plan Global Constraints: "E3: 7 nights"). */
export const E3_WEEK_NIGHTS = 7;

const NIGHT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whole calendar days from night `a` to night `b` (local dates; a DST day of 23 or 25 hours still counts as one). null when either
 *  is not a real "YYYY-MM-DD" date. */
export function nightsBetween(a: string, b: string): number | null {
	const d = (x: string) => {
		const m = NIGHT_RE.exec(x);
		if (!m) return null;
		const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
		return t.getFullYear() === Number(m[1]) && t.getMonth() === Number(m[2]) - 1 && t.getDate() === Number(m[3]) ? t.getTime() : null;
	};
	const ta = d(a), tb = d(b);
	return ta === null || tb === null ? null : Math.round((tb - ta) / 86_400_000);
}

export type E3State = {
	/** the switch as readExperiments gives it ("serial" for a bad file) and E1's (the lab lane is E1's work) */
	setting: "concurrent" | "serial"; e1: boolean;
	/** the file is BAD for readExperiments (every experiment off); its one line is said by the trial step's mode check, not here */
	bad: boolean;
	/** the owner's start night, or null (absent, malformed, or a bad file) */ start: string | null;
	/** none: no start night; before: tonight is before it; week: inside the 7 nights (index 0-6); after: past them */
	phase: "none" | "before" | "week" | "after"; index: number | null;
	/** the automatic step back, when one was written */ off: { reason: string; night: string } | null;
	/** the night "decision due" was said, or null */ dueSaid: string | null;
};

/** E3's state for a night from `<evalDir>/experiments.json` (read only). A bad file: setting serial, no start (nothing runs concurrently). */
export function readE3(evalDir: string, night: string, note?: (m: string) => void): E3State {
	let bad = false;
	// The bad-file line is NOT passed on: the trial step's mode check says it once a night (a second copy would repeat it).
	const ex = readExperiments(evalDir, () => { bad = true; });
	let v: any = {};
	if (!bad) { try { v = JSON.parse(fs.readFileSync(path.join(evalDir, EXPERIMENTS_FILE), "utf8")); } catch { v = {}; } }
	const start = typeof v?.[E3_START_KEY] === "string" && nightsBetween(v[E3_START_KEY], v[E3_START_KEY]) === 0 ? v[E3_START_KEY] as string : null;
	if (!bad && v?.[E3_START_KEY] !== undefined && !start) note?.(`experiments: ${E3_START_KEY} is not a YYYY-MM-DD date; no E3 week`);
	const n = start ? nightsBetween(start, night) : null;
	const phase: E3State["phase"] = n === null ? "none" : n < 0 ? "before" : n < E3_WEEK_NIGHTS ? "week" : "after";
	const o = v?.[E3_OFF_KEY];
	const off = o && typeof o === "object" && typeof o.reason === "string" && typeof o.night === "string" ? { reason: oneLine(o.reason), night: oneLine(o.night).slice(0, 10) } : null;
	return { setting: ex.e3, e1: ex.e1, bad, start, phase, index: phase === "week" ? n : null, off,
		dueSaid: typeof v?.[E3_DUE_KEY] === "string" ? oneLine(v[E3_DUE_KEY]).slice(0, 10) : null };
}

/** The automatic step back: `"e3": "serial"` with `e3_off: { reason, night, at }`, every other key kept. Not written when e3 is
 *  already serial (an owner's choice or an earlier step back stays as it is) or the file is bad. Returns true when it wrote. */
export function stepBackE3(evalDir: string, reason: string, night: string, now: Date): boolean {
	return patchExperiments(evalDir, (v) => {
		if (v.e3 === "serial") return false;
		v.e3 = "serial";
		v[E3_OFF_KEY] = { reason: oneLine(reason), night: oneLine(night).slice(0, 10), at: now.toISOString() };
		return true;
	});
}

/** Record that "decision due" was said on `night` (once: false when it was already recorded, or the file is bad). */
export function markE3DecisionDue(evalDir: string, night: string): boolean {
	return patchExperiments(evalDir, (v) => {
		if (typeof v[E3_DUE_KEY] === "string") return false;
		v[E3_DUE_KEY] = oneLine(night).slice(0, 10);
		return true;
	});
}
