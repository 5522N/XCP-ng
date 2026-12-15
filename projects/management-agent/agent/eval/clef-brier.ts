// clef-brier.ts: the scoring of E4, clef's shadow prediction of each lesson trial's verdict (RSI R1 Task 8; design
// docs/superpowers/specs/2026-12-15-rsi-r1-lesson-trials-design.md, "E4. Clef predicts the verdict (shadow)"). PURE apart from
// the history reader. Light on purpose (node built-ins only): nightly.ts imports it for the Monday LOG line.
//
// WHERE IT RUNS. The spec says "weekly in the digest", but the digest is built in the agent's container, which cannot read the Mac's
// eval folder (and must not: the folder holds site data and sealed cases). So the figure is computed on the Mac, from
// <eval>/trials/history.jsonl, and goes into the nightly's LOG.md line on Mondays (nightly.ts formatLine). History lines carry
// ids, words and probabilities only (never a case, an alert or a lesson text), so the figure leaks nothing.
//
// The score. Each trial with BOTH a prediction (clef's three probabilities) and a mappable verdict counts: helps -> better,
// hurts -> worse, no clear effect -> same. `floor` and `untested` are not outcomes of the lesson's effect and are excluded. The
// per-trial Brier score is the sum over the three options of (p - outcome)^2, outcome 1 for the realised option and 0 for the
// others (range 0 to 2; always answering 1/3 scores 0.67); the figure is the mean over the trials. Shadow only: it never gates,
// labels or reorders anything in R1.
import fs from "node:fs";
import path from "node:path";

export type ClefProbs = { better: number; same: number; worse: number };
const OUTCOME: Record<string, keyof ClefProbs | undefined> = { helps: "better", hurts: "worse", "no clear effect": "same" };
const prob = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;
/** A clef block that holds three probabilities, or null (a null answer is recorded as absent, so a bad shape is absent too). */
export function validProbs(c: any): ClefProbs | null {
	return c && prob(c.better) && prob(c.same) && prob(c.worse) ? { better: c.better, same: c.same, worse: c.worse } : null;
}

/** The Brier score of one prediction against the realised option. */
export function brierOne(p: ClefProbs, realised: keyof ClefProbs): number {
	return (["better", "same", "worse"] as const).reduce((s, k) => s + (p[k] - (k === realised ? 1 : 0)) ** 2, 0);
}

const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Brier score over the history lines of the last `nights` nights up to and including `now`'s date (7 by default: a week of
 * nightly runs). One trial per night and lesson (the last line wins). null when no trial has both a prediction and a mappable
 * verdict, so the caller prints no line.
 */
export function clefBrier(history: readonly any[], now: Date, nights = 7): { brier: number; n: number } | null {
	const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (nights - 1));
	const lo = day(from), hi = day(now);
	const last = new Map<string, any>();
	for (const h of history) if (h && typeof h.night === "string" && typeof h.id === "string" && h.night >= lo && h.night <= hi) last.set(`${h.night}\t${h.id}`, h);
	let sum = 0, n = 0;
	for (const h of last.values()) {
		const realised = OUTCOME[h.verdict], p = validProbs(h.clef);
		if (!realised || !p) continue;
		sum += brierOne(p, realised); n++;
	}
	return n > 0 ? { brier: sum / n, n } : null;
}

/** history.jsonl's lines (a missing or torn file gives what parses). */
export function readHistoryLines(evalDir: string): any[] {
	let text = "";
	try { text = fs.readFileSync(path.join(evalDir, "trials", "history.jsonl"), "utf8"); } catch { return []; }
	const out: any[] = [];
	for (const l of text.split("\n")) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* a torn line */ } }
	return out;
}

/** The Monday line's clause "Clef verdict prediction: Brier B over N trials; " (B to 2 decimals), or "" when it is not a Monday
 *  or no trial counts. */
export function clefClause(evalDir: string, now: Date): string {
	if (now.getDay() !== 1) return "";
	const r = clefBrier(readHistoryLines(evalDir), now);
	return r ? `Clef verdict prediction: Brier ${r.brier.toFixed(2)} over ${r.n} trials; ` : "";
}
