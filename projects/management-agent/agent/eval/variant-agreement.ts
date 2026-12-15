// variant-agreement.ts: the measure of experiment E2, case variants (RSI R1 Task 9; design
// docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md, "E2. Case variants (separate evidence)": "Agreement between
// variant and real-case verdicts wherever a lesson has both ... Success: agreement above 70 % over the first 20 lessons with both;
// below 50 %, variants are switched off").
//
// WHAT COUNTS AS "BOTH". Variants are trialled only for lessons with fewer than 2 open real trial cases, and a real verdict needs
// at least 2 open cases to be helps or hurts (trials.ts wordOf). Comparing a variant verdict with the SAME night's real verdict
// would therefore compare it with a verdict that can only be "no clear effect" or "floor", and the agreement figure would measure
// nothing. So a lesson counts only once it has a REAL verdict made from at least 2 open cases, on the same night as its first
// variant verdict or a later one, under the same lesson hash, model, prompt version, scorer version and epoch (history made under
// another combination counts for nothing, as everywhere in R1). Per lesson: its FIRST variant verdict that is not "untested",
// paired with its first such real verdict on or after that night. Lessons are ordered by the night of that real verdict (then id);
// "the first 20 lessons with both" are the first 20 in that order.
//
// WHERE IT RUNS. On the Mac, in the nightly's record step (trials-night.ts record), from <eval>/trials/history.jsonl; the table
// goes to <eval>/variants/agreement.json (folder 700, file 600). The console's digest cannot read the eval folder (the container
// must not), so the weekly figure is a clause of the Monday nightly LOG.md line (variantClause, nightly.ts), as E4's Brier score
// is (ruling T8a). The table holds verdict words and counts only: no lesson text, no case id.
//
// THE SWITCH. Once 20 lessons have both and the agreement over those 20 is below 50 %, `"e2": false` is written into
// <eval>/experiments.json with the reason (experiments.ts switchOffE2, which keeps every other key and never touches a bad file),
// once: the record step says it in its counts (`e2Off`), and the nightly line says it that night.
//
// Light on purpose (node built-ins and experiments.ts): nightly.ts imports it for the Monday line.
import fs from "node:fs";
import path from "node:path";
import { switchOffE2 } from "./experiments.ts";

/** The verdict words of a trial (trials.ts Verdict). */
export const AGREEMENT_VERDICTS = ["helps", "no clear effect", "hurts", "floor"] as const;
/** How many lessons the success and switch-off rules look at. */
export const AGREEMENT_LESSONS = 20;
/** Above this over the first 20: success. */
export const AGREEMENT_SUCCESS = 0.7;
/** Below this over the first 20: variants are switched off. */
export const AGREEMENT_OFF = 0.5;
/** A real verdict counts only when it was made from at least this many open cases (see the header). */
export const REAL_MIN_OPEN = 2;
export const AGREEMENT_FILE = "agreement.json";

export type VariantsAgg = { verdict: string; n: number; of: number };
type Line = { night: string; id: string; verdict: string; cases: number; hash: string; model: string; promptVersion: string; scorer: string; epoch: string; variants?: VariantsAgg };
export type Pair = { id: string; real: string; variant: string; night: string };
export type Agreement = {
	version: 1; at: string;
	/** lessons with both, the agreeing ones and their share (null with none) */ lessons: number; agree: number; agreement: number | null;
	/** rows: the real verdict; columns: the variant verdict; counts */ table: Record<string, Record<string, number>>;
	/** the first 20 lessons in order (fewer while collecting) */ first: { n: number; agree: number; agreement: number | null };
	/** collecting (fewer than 20), success (above 70 %), off (below 50 %), or neither */ status: "collecting" | "success" | "off" | "neither";
};

const isVerdict = (v: unknown): v is string => (AGREEMENT_VERDICTS as readonly unknown[]).includes(v);
const comboKey = (h: Line) => [h.id, h.hash, h.model, h.promptVersion, h.scorer, h.epoch].join("\u0000");

/** The lessons with both a variant and a qualifying real verdict (see the header), in order. Pure. */
export function agreementPairs(history: readonly any[]): Pair[] {
	const by = new Map<string, Line[]>();
	for (const h of history) {
		if (!h || typeof h.id !== "string" || typeof h.night !== "string" || typeof h.hash !== "string") continue;
		const k = comboKey(h);
		(by.get(k) ?? by.set(k, []).get(k)!).push(h);
	}
	const pairs: Pair[] = [];
	const done = new Set<string>(); // one pair per lesson id (its first combination with both)
	const groups = [...by.values()].map((ls) => ls.sort((a, b) => (a.night < b.night ? -1 : a.night > b.night ? 1 : 0)));
	const found: (Pair & { k: string })[] = [];
	for (const ls of groups) {
		const v = ls.find((h) => h.variants && isVerdict(h.variants.verdict));
		if (!v) continue;
		const r = ls.find((h) => h.night >= v.night && isVerdict(h.verdict) && Number.isSafeInteger(h.cases) && h.cases >= REAL_MIN_OPEN);
		if (!r) continue;
		found.push({ id: v.id, real: r.verdict, variant: v.variants!.verdict, night: r.night, k: comboKey(v) });
	}
	found.sort((a, b) => (a.night < b.night ? -1 : a.night > b.night ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	for (const p of found) { if (done.has(p.id)) continue; done.add(p.id); pairs.push({ id: p.id, real: p.real, variant: p.variant, night: p.night }); }
	return pairs;
}

/** The agreement table and the rule's status from the history lines. Pure. */
export function agreementOf(history: readonly any[], now: Date): Agreement {
	const pairs = agreementPairs(history);
	const table: Agreement["table"] = {};
	for (const r of AGREEMENT_VERDICTS) { table[r] = {}; for (const v of AGREEMENT_VERDICTS) table[r][v] = 0; }
	for (const p of pairs) table[p.real][p.variant] += 1;
	const agreeOf = (ps: Pair[]) => ps.filter((p) => p.real === p.variant).length;
	const first = pairs.slice(0, AGREEMENT_LESSONS);
	const fa = agreeOf(first), share = first.length ? fa / first.length : null;
	const status: Agreement["status"] = first.length < AGREEMENT_LESSONS ? "collecting" : share! > AGREEMENT_SUCCESS ? "success" : share! < AGREEMENT_OFF ? "off" : "neither";
	const all = agreeOf(pairs);
	return { version: 1, at: now.toISOString(), lessons: pairs.length, agree: all, agreement: pairs.length ? all / pairs.length : null, table,
		first: { n: first.length, agree: fa, agreement: share }, status };
}

/** history.jsonl's lines (a missing file is none; a torn line is skipped). */
function readHistory(evalDir: string): any[] {
	let text = "";
	try { text = fs.readFileSync(path.join(evalDir, "trials", "history.jsonl"), "utf8"); } catch { return []; }
	const out: any[] = [];
	for (const l of text.split("\n")) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* torn */ } }
	return out;
}
const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)} %`);

/**
 * The record step's update (see the header): the table written to <eval>/variants/agreement.json, and, while `e2On` and the
 * first 20 lessons agree less than 50 %, experiment e2 switched off. Returns the table and, only on the night it switched, the
 * reason (one line). Never throws for a missing history (an empty table is written).
 */
export function updateAgreement(evalDir: string, now: Date, e2On: boolean): { agreement: Agreement; offReason?: string } {
	const agreement = agreementOf(readHistory(evalDir), now);
	const dir = path.join(evalDir, "variants");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
	const file = path.join(dir, AGREEMENT_FILE), tmp = path.join(dir, `.${AGREEMENT_FILE}.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(agreement, null, 2) + "\n", { mode: 0o600 });
	fs.chmodSync(tmp, 0o600);
	fs.renameSync(tmp, file);
	if (e2On && agreement.status === "off") {
		const reason = `variant agreement ${pct(agreement.first.agreement)} over the first ${AGREEMENT_LESSONS} lessons with both (below ${Math.round(AGREEMENT_OFF * 100)} %)`;
		if (switchOffE2(evalDir, reason, now)) return { agreement, offReason: reason };
	}
	return { agreement };
}

/** The Monday line's clause, e.g. "Variant agreement: 64 % over 12 lessons (collecting); " or, once 20 lessons have both,
 *  "Variant agreement: 75 % over the first 20 lessons (success), 72 % over 31; ". "" on other days or with no lesson yet. */
export function variantClause(evalDir: string, now: Date): string {
	if (now.getDay() !== 1) return "";
	let a: Agreement;
	try { a = JSON.parse(fs.readFileSync(path.join(evalDir, "variants", AGREEMENT_FILE), "utf8")); } catch { return ""; }
	if (!a || !Number.isSafeInteger(a.lessons) || a.lessons < 1 || !a.first || !Number.isSafeInteger(a.first.n)) return "";
	const words: Record<string, string> = { collecting: "collecting", success: "success", off: "below 50 %, variants off", neither: "neither success nor off" };
	const st = words[a.status] ?? "collecting";
	if (a.first.n < AGREEMENT_LESSONS) return `Variant agreement: ${pct(a.agreement)} over ${a.lessons} lesson${a.lessons === 1 ? "" : "s"} (${st}); `;
	return `Variant agreement: ${pct(a.first.agreement)} over the first ${AGREEMENT_LESSONS} lessons (${st}), ${pct(a.agreement)} over ${a.lessons}; `;
}
