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
// A missing key takes its default. Other keys (a later task's reasons, the E3 start night, notes) are ignored here, so a later
// task can keep its own fields in the same file. A file that is not JSON, not an object, or holds a known key with the wrong
// type or value is BAD: then every experiment is off (fail closed: a typo must never switch an experiment on), and the caller's
// `note` is told once, in one line. An absent file is not bad: every experiment takes its default.
// Reads the one file; the only writer is switchOffE2 below (RSI R1 Task 9: E2's own off rule), which changes the e2 key alone.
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
	const file = path.join(evalDir, EXPERIMENTS_FILE);
	let v: Record<string, unknown> = {};
	if (fs.existsSync(file)) {
		let bad = false;
		readExperiments(evalDir, () => { bad = true; });
		if (bad) return false;
		try { v = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return false; }
		if (v.e2 === false) return false;
	}
	v.e2 = false;
	v[E2_OFF_KEY] = { reason: String(reason).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 300), at: now.toISOString() };
	fs.mkdirSync(evalDir, { recursive: true, mode: 0o700 });
	const tmp = path.join(evalDir, `.${EXPERIMENTS_FILE}.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
	fs.chmodSync(tmp, 0o600);
	fs.renameSync(tmp, file);
	return true;
}
