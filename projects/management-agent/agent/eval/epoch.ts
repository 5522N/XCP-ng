// epoch.ts: the eval's epochs (RSI R0, spec section 4 and Ruling Q). An epoch is a fixed case set: new cases join the
// active set on Mondays at 01:00 local, and results are only compared inside one epoch (the results file is
// `<model>__<prompt version>__e<epoch>.jsonl`). Folder layout under the eval folder (~/.local/share/vmh000-xcpng/eval/,
// folders 700, files 600, never in the repository):
//   cases/open/   cases/sealed/   epochs/<YYYY-MM-DD>.json   results/   results/sealed/
// An epoch manifest is { epoch, cases: [{ id, hash, sealed }], labels: <label set hash> }. The date in the file name is the
// Monday the epoch started. No manifest yet (a fresh install, a hand run): the epoch is simply the latest Monday, and the
// runner then takes every case it is given.
// Pure apart from reading and writing the epoch folder; the clock is a parameter.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export type EpochCase = { id: string; hash: string; sealed: boolean };
export type EpochManifest = { epoch: string; cases: EpochCase[]; labels: string };

const EPOCH_RE = /^\d{4}-\d{2}-\d{2}$/;
/** The hour (local) at which a Monday's epoch begins. */
export const EPOCH_START_HOUR = 1;
/** The sealing rule (spec section 4): the first byte of SHA-256 over the case hash is below this. */
export const SEALED_BELOW = 86;

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The local Monday 01:00 on or before `now`, as YYYY-MM-DD: the epoch a fresh install is in. */
export function latestMonday(now: Date): string {
	const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), EPOCH_START_HOUR, 0, 0, 0);
	// getDay(): 0 Sunday .. 6 Saturday; days since Monday.
	d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
	if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 7); // Monday before 01:00: the previous week's epoch is still active
	return ymd(d);
}

/** The active epoch: the newest manifest in `<evalDir>/epochs/` that has started (its date at 01:00 local is not after
 *  `now`), else latestMonday(now). An unreadable folder counts as no manifests. */
export function activeEpoch(evalDir: string, now: Date = new Date()): string {
	let names: string[] = [];
	try { names = fs.readdirSync(path.join(evalDir, "epochs")); } catch { /* none yet */ }
	let best: string | null = null;
	for (const n of names) {
		const e = n.replace(/\.json$/, "");
		if (n !== `${e}.json` || !EPOCH_RE.test(e)) continue;
		const [y, m, d] = e.split("-").map(Number);
		if (new Date(y, m - 1, d, EPOCH_START_HOUR, 0, 0, 0).getTime() > now.getTime()) continue;
		if (best === null || e > best) best = e;
	}
	return best ?? latestMonday(now);
}

/** The manifest of `epoch`, or null when there is none or it does not have the manifest shape. */
export function readEpoch(evalDir: string, epoch: string): EpochManifest | null {
	if (!EPOCH_RE.test(epoch)) return null;
	try {
		const v = JSON.parse(fs.readFileSync(path.join(evalDir, "epochs", `${epoch}.json`), "utf8"));
		const ok = v && v.epoch === epoch && typeof v.labels === "string" && Array.isArray(v.cases)
			&& v.cases.every((c: any) => c && typeof c.id === "string" && typeof c.hash === "string" && typeof c.sealed === "boolean");
		return ok ? (v as EpochManifest) : null;
	} catch { return null; }
}

/** Write a manifest (folder 700, file 600). */
export function writeEpoch(evalDir: string, m: EpochManifest): void {
	if (!EPOCH_RE.test(m.epoch)) throw new Error(`bad epoch ${JSON.stringify(m.epoch)}`);
	const dir = path.join(evalDir, "epochs");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
	const file = path.join(dir, `${m.epoch}.json`);
	fs.writeFileSync(file, JSON.stringify(m, null, 2) + "\n", { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}

/** Is a case sealed? Deterministic and secret-free (Ruling E): the first byte of SHA-256 over its case hash is below 86
 *  (about a third). Intake applies it once per new case; a sealed case never moves to open. */
export function isSealedHash(caseHash: string): boolean {
	return createHash("sha256").update(caseHash).digest()[0] < SEALED_BELOW;
}

/** The next occurrence of HH:MM (24-hour, local) strictly after `now`: --until's deadline. Throws on any other form. */
export function untilDeadline(now: Date, hhmm: string): Date {
	const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
	if (!m) throw new Error("--until needs a 24-hour time such as 07:30");
	const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]), 0, 0);
	if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
	return d;
}
