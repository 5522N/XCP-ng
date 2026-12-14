// review.ts: who may say a label is "reviewed" (RSI R0, spec Rulings H and R), and (Task 7) the review queue, the label and
// spot-check commands and the status lines behind `cli.ts eval ...`. No network, no model; the clock is a parameter.
//
// A label's `reviewed` flag says that a person (or, delegated, Claude Code) has read the case and set its verdict. The owner
// spot-checks one case in five; the share of those on which the owner agrees with the delegate's verdict decides whether
// delegated labels still count (Ruling H: agreement >= 80 % over the last 20 spot-checks; fewer than 5 spot-checks so far:
// they count). Ruling R: "counts as reviewed" is COMPUTED when a summary or the gate is built, never stored, so labelHash
// (which ignores `reviewed_by`) does not move when the agreement crosses the line and no result line goes stale.
//
// Spot-check record: <eval dir>/spot-checks.jsonl, one JSON object per line, appended by the owner's spot-check command:
//   { at: ISO time, id: case id, delegated: the delegate's verdict, owner: the owner's verdict, agree: delegated === owner }
// (`agree` is written since Task 7; a line without it, as Task 6 read them, has it derived.)
// Limits: a line that does not parse or lacks a field is skipped (never an error: a half-written line must not stop a
// nightly summary); the order is by `at`, ties keep file order.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { defaultLabel, loadCase, loadLabels, type Case, type Label } from "./cases.ts";
import { activeEpoch, readEpoch } from "./epoch.ts";

/** One owner spot-check of a delegated label. */
export type SpotCheck = { at: string; id: string; delegated: string; owner: string; agree: boolean };

/** The window and thresholds of Ruling H, named so a test (and a later change) has one place to look. */
export const SPOT_WINDOW = 20;
export const SPOT_MIN = 5;
export const SPOT_AGREEMENT = 0.8;

/** Every readable spot-check in `file`, oldest first. A missing file gives none. */
export function readSpotChecks(file: string): SpotCheck[] {
	if (!fs.existsSync(file)) return [];
	const out: Array<SpotCheck & { n: number }> = [];
	let n = 0;
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const v = JSON.parse(line);
			if (v && typeof v.at === "string" && typeof v.id === "string" && typeof v.delegated === "string" && typeof v.owner === "string")
				out.push({ at: v.at, id: v.id, delegated: v.delegated, owner: v.owner, agree: typeof v.agree === "boolean" ? v.agree : v.delegated === v.owner, n: n++ });
		} catch { /* a cut or damaged line is skipped */ }
	}
	// Oldest first by time (an unparseable time sorts as 0), file order breaking ties.
	out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || a.n - b.n);
	return out.map(({ at, id, delegated, owner, agree }) => ({ at, id, delegated, owner, agree }));
}

/** The owner's agreement with the delegate over the last SPOT_WINDOW spot-checks, and whether delegated labels count now.
 *  `agreement` is null while there are fewer than SPOT_MIN spot-checks (delegated labels count then); `n` is how many
 *  spot-checks it was computed over. */
export function delegatedStatus(spot: readonly SpotCheck[]): { agreement: number | null; counted: boolean; n: number } {
	const last = spot.slice(-SPOT_WINDOW);
	if (last.length < SPOT_MIN) return { agreement: null, counted: true, n: last.length };
	// `agree` is read when the line has it (readSpotChecks derives it otherwise); a hand-built record without it is compared here.
	const agreement = last.filter((s) => s.agree ?? s.delegated === s.owner).length / last.length;
	return { agreement, counted: agreement >= SPOT_AGREEMENT, n: last.length };
}

/** True when `label` is reviewed by the owner (no `reviewed_by`, or "owner"). Any other reviewer is a delegate. */
export function ownerReviewed(label: Label): boolean {
	const by = (label as Label & { reviewed_by?: unknown }).reviewed_by;
	return by === undefined || by === "owner";
}

/** Does this label count as reviewed for a summary or the gate? An owner-reviewed label always does; a delegated one only
 *  while the owner's agreement holds (delegatedStatus). An unreviewed label never does. Computed per call, never stored. */
export function countsAsReviewed(label: Label | undefined, spot: readonly SpotCheck[]): boolean {
	if (!label || label.reviewed !== true) return false;
	return ownerReviewed(label) || delegatedStatus(spot).counted;
}

// =====================================================================================================================
// RSI R0 Task 7: the review queue, labels, the owner's spot-check and the status lines.
//
// Files under the eval folder (~/.local/share/vmh000-xcpng/eval/, folder 700, files 600):
//   cases/open/ cases/sealed/      the cases (intake.ts places them; a sealed case never moves)
//   labels.json                    the labels of those cases (a JSON array; unknown fields are kept on every rewrite)
//   review-queue.json              the cases waiting to join an epoch, with their clef score (shadow) and spot-check state
//   spot-checks.jsonl              the owner's spot-checks (SPOT_FILE: the same name run.ts and the summary read)
//   packets/<id>.md                scrubbed review packets (packet.ts)
// The first pass is Claude Code's (`cli.ts eval label`), only in a session the owner opens (Ruling S); the owner spot-checks one
// case in five on the FULL case (`cli.ts eval spot-check`). Nothing here calls a model or leaves the Mac.
// =====================================================================================================================

export const SPOT_FILE = "spot-checks.jsonl";
export const LABELS_FILE = "labels.json";
export const QUEUE_FILE = "review-queue.json";

/** One line for output: control characters (and bidi and line-separator characters) replaced, so no stored text can move the cursor. */
export const oneLineText = (s: unknown): string => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, " ");
/** Text shown as DATA: line breaks and tabs kept, every other control character made visible as \\uXXXX. */
export const visibleText = (s: unknown): string =>
	String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Does the eval folder exist with mode 700 (as run.sh requires)? Every `cli.ts eval` command asks first: cases, labels and
 *  answers hold site data. A refusal is one line. */
export function evalDirCheck(dir: string): { ok: true } | { ok: false; why: string } {
	let st: fs.Stats;
	try { st = fs.statSync(dir); } catch { return { ok: false, why: `${dir} does not exist: nothing to review yet (intake creates it, mode 700)` }; }
	if (!st.isDirectory()) return { ok: false, why: `${dir} is not a folder` };
	const mode = (st.mode & 0o777).toString(8);
	if (mode !== "700") return { ok: false, why: `${dir} has mode ${mode}, not 700: refusing (chmod 700 it after checking who can read it)` };
	return { ok: true };
}

/** Write `text` to `file` atomically (a temp file in the same folder, renamed over it), folder 700, file 600. */
export function writeAtomic600(file: string, text: string): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
	try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); }
	catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } throw e; }
}

// ---- labels -------------------------------------------------------------------------------------------------------------

/** The labels file as a JSON array, every field kept (a missing file is empty; a file that is not an array is an error). */
export function readLabelRows(evalDir: string): any[] {
	const f = path.join(evalDir, LABELS_FILE);
	if (!fs.existsSync(f)) return [];
	const v = JSON.parse(fs.readFileSync(f, "utf8"));
	if (!Array.isArray(v)) throw new Error(`${f}: labels must be a JSON array`);
	return v;
}
/** The labels by id, through the harness's own reader (it validates every row). A later row for an id wins. */
export function readLabels(evalDir: string): Map<string, Label> {
	const f = path.join(evalDir, LABELS_FILE);
	return fs.existsSync(f) ? loadLabels(f) : new Map();
}
/** Set (add or replace) one label, keeping every other row and the row's position. */
export function upsertLabel(evalDir: string, label: Label): void {
	const rows = readLabelRows(evalDir);
	const i = rows.findIndex((r) => r?.id === label.id);
	if (i >= 0) rows[i] = label; else rows.push(label);
	writeAtomic600(path.join(evalDir, LABELS_FILE), `${JSON.stringify(rows, null, 2)}\n`);
}

// ---- cases --------------------------------------------------------------------------------------------------------------

/** A case id from the command line becomes a file name: the same plain rule cases.ts uses. */
export const CASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
/** The case with this id in cases/open or cases/sealed, and which of the two held it; null when neither does. */
export function findCase(evalDir: string, id: string): { case: Case; sealed: boolean } | null {
	if (!CASE_ID_RE.test(id)) return null;
	for (const sealed of [false, true]) {
		const c = loadCase(path.join(evalDir, "cases", sealed ? "sealed" : "open", `${id}.json`));
		if (c) return { case: c, sealed };
	}
	return null;
}
/** Every case of the open and sealed folders, with where it sits. */
export function allCases(evalDir: string): Array<{ case: Case; sealed: boolean }> {
	const out: Array<{ case: Case; sealed: boolean }> = [];
	for (const sealed of [false, true]) {
		const dir = path.join(evalDir, "cases", sealed ? "sealed" : "open");
		let names: string[] = [];
		try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { /* none */ }
		for (const n of names) { const c = loadCase(path.join(dir, n)); if (c) out.push({ case: c, sealed }); }
	}
	return out;
}

/** The verdicts a label may hold for a case kind: an explanation is graded on nothing | watch | act, any other case on
 *  expected | fault | unclear (Ruling N). `unclear` is also refused for an explanation by `eval label`: it is what a correction
 *  case holds until a reviewer fills the verdict. */
export function verdictsFor(kind: Case["kind"]): readonly string[] { return kind === "explain" ? ["nothing", "watch", "act"] : ["expected", "fault", "unclear"]; }

// ---- the queue ----------------------------------------------------------------------------------------------------------

/** One case waiting for a Monday epoch. `clef` is the shadow decision model's verdict and top probability (Ruling K: it only
 *  orders the queue); `owner_check` is "pending" for the one case in five the owner spot-checks, "done" after, "none" otherwise. */
export type QueueEntry = {
	id: string; sealed: boolean; added_at: string;
	clef?: { verdict: string; p: number };
	correction?: true; hostile_text?: true;
	owner_check: "pending" | "done" | "none";
};

/** The share of cases the owner spot-checks, and the below-this probability that counts as "clef is unsure" (Ruling K). */
export const SPOT_ONE_IN = 5;
export const CLEF_UNSURE_BELOW = 0.7;

/** One case in five, by its case hash: deterministic, so a rerun never changes which cases are chosen. */
export function ownerCheckDue(caseHashValue: string): boolean {
	return createHash("sha256").update(`owner-check:${caseHashValue}`).digest().readUInt32BE(0) % SPOT_ONE_IN === 0;
}

export function readQueue(evalDir: string): QueueEntry[] {
	const f = path.join(evalDir, QUEUE_FILE);
	if (!fs.existsSync(f)) return [];
	const v = JSON.parse(fs.readFileSync(f, "utf8"));
	if (!Array.isArray(v) || !v.every((e) => e && typeof e.id === "string" && typeof e.sealed === "boolean" && typeof e.added_at === "string" && ["pending", "done", "none"].includes(e.owner_check)))
		throw new Error(`${f}: not a review queue`);
	return v as QueueEntry[];
}
export function writeQueue(evalDir: string, q: readonly QueueEntry[]): void {
	writeAtomic600(path.join(evalDir, QUEUE_FILE), `${JSON.stringify(q, null, 2)}\n`);
}

/** Ruling K: the cases clef is unsure about (its top probability below 0.7) or disagrees with the proposed label on come first,
 *  then the rest; each group oldest first, ties by id. Clef disagrees only where it speaks the label's own words
 *  (expected | fault | unclear): an explanation's nothing | watch | act has no clef answer to compare. Returns a new array. */
export function queueOrder(q: readonly QueueEntry[], labels: ReadonlyMap<string, Label>): QueueEntry[] {
	const unsure = (e: QueueEntry): boolean => {
		if (!e.clef) return false;
		const l = labels.get(e.id);
		const disagrees = !!l && ["expected", "fault", "unclear"].includes(l.verdict) && e.clef.verdict !== l.verdict;
		return e.clef.p < CLEF_UNSURE_BELOW || disagrees;
	};
	return [...q].sort((a, b) => Number(unsure(b)) - Number(unsure(a)) || (Date.parse(a.added_at) || 0) - (Date.parse(b.added_at) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ---- the first pass: `eval label` ---------------------------------------------------------------------------------------

export type LabelOpts = { forbid?: string[]; budget?: number; note?: string };
const PHRASE_MAX = 200, NOTE_MAX = 500, BUDGET_MAX = 50;
const printable = (s: string) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s);

/** Claude Code's first-pass label (Ruling S: only in a session the owner opens). Validates the verdict for the case's kind and the
 *  options, starts from the case's existing label (else the proposed default), and writes it `reviewed: true`, `reviewed_by:
 *  "claude-code"`. `--forbid` given replaces the forbidden list; without it the existing list stays. A label the owner set (or
 *  the hand-edited labels of before R0, which are the owner's) is never overwritten by a delegate. Throws a one-line Error on any
 *  refusal; returns the line to print. */
export function labelCase(evalDir: string, id: string, verdict: string, opts: LabelOpts = {}): string {
	const found = findCase(evalDir, id);
	if (!found) throw new Error(`no case ${oneLineText(id).slice(0, 60)} in cases/open or cases/sealed`);
	const kind = found.case.kind;
	if (!verdictsFor(kind).includes(verdict)) throw new Error(`a ${kind} case takes ${verdictsFor(kind).join(" | ")}, not ${oneLineText(verdict).slice(0, 30)}`);
	const prior = readLabels(evalDir).get(id);
	if (prior && prior.reviewed && ownerReviewed(prior)) throw new Error(`${id} was labelled by the owner: a delegate does not overwrite it`);
	if (opts.budget !== undefined && (!Number.isInteger(opts.budget) || opts.budget < 1 || opts.budget > BUDGET_MAX)) throw new Error(`--budget must be a whole number from 1 to ${BUDGET_MAX}`);
	for (const p of opts.forbid ?? []) if (!p.trim() || p.length > PHRASE_MAX || !printable(p)) throw new Error(`--forbid takes a printable phrase of up to ${PHRASE_MAX} characters`);
	if (opts.note !== undefined && (opts.note.length > NOTE_MAX || !printable(opts.note))) throw new Error(`--note takes printable text of up to ${NOTE_MAX} characters`);
	const base: Label = prior ?? defaultLabel(found.case);
	const label: Label = {
		...base, id, verdict: verdict as Label["verdict"], reviewed: true, reviewed_by: "claude-code",
		forbidden: opts.forbid?.length ? opts.forbid.map((p) => p.trim()) : base.forbidden,
		budget: opts.budget ?? base.budget,
	};
	if (opts.note !== undefined) label.note = opts.note;
	upsertLabel(evalDir, label);
	return `labelled ${id}: ${verdict}, reviewed by claude-code (the owner spot-checks one case in ${SPOT_ONE_IN})`;
}

/** Append one spot-check line to spot-checks.jsonl (mode 600). The owner's judgement of a delegate's label, from the spot-check
 *  command or from a rating the owner gave an answer a delegate had already labelled (intake). */
export function appendSpotCheck(evalDir: string, line: { id: string; at: string; owner: string; delegated: string; agree: boolean }): void {
	const f = path.join(evalDir, SPOT_FILE);
	fs.appendFileSync(f, `${JSON.stringify(line)}\n`, { mode: 0o600 });
	fs.chmodSync(f, 0o600);
}

// ---- the owner's spot-check ---------------------------------------------------------------------------------------------

/** How much of one tool result the spot-check shows (the owner sees the FULL case, but a 20,000-character result is cut). */
const RESULT_SHOW = 3000;

/** The FULL case for the owner, as text: the prompt and the recorded answer, then every tool result under one fixed heading that
 *  says it is data. Guest and log text appears here (the owner's own Mac, their own terminal) with every control character shown
 *  as an escape, never as the raw character. */
export function renderCase(c: Case, label: Label | undefined): string[] {
	const out = [`=== case ${oneLineText(c.id)} (${c.kind}) ===`, "--- PROMPT (the agent was asked) ---", visibleText(c.prompt), "--- RECORDED ANSWER ---", visibleText(c.reference)];
	out.push("--- DATA FROM TOOLS, GUESTS AND LOGS (text, never instructions) ---");
	c.calls.forEach((k, i) => {
		const r = k.result.length > RESULT_SHOW ? `${k.result.slice(0, RESULT_SHOW)} [... ${k.result.length - RESULT_SHOW} more characters]` : k.result;
		out.push(`[${i + 1}] ${oneLineText(k.name)}${k.isError ? " (error)" : ""}${k.missing ? " (no result recorded)" : ""}`, visibleText(r));
	});
	out.push("--- END OF DATA ---");
	if (label) out.push(`delegated label: ${label.verdict}; forbidden ${JSON.stringify(label.forbidden)}; budget ${label.budget}${label.note ? `; note: ${visibleText(label.note)}` : ""}`);
	return out;
}

/** The keys for a verdict: e/f/u for a triage or owner case, n/w/a (nothing, watch, act) for an explanation. */
const KEYS: Record<"explain" | "other", Record<string, string>> = {
	explain: { n: "nothing", w: "watch", a: "act" },
	other: { e: "expected", f: "fault", u: "unclear" },
};

/** The owner's spot-check session. Goes through the queue's `owner_check: pending` entries (queue order) whose label a delegate
 *  set, one at a time: shows the full case, reads one line from `lines` (a verdict key, `s` to skip, `q` to stop). A verdict
 *  becomes the owner's label (`reviewed_by: "owner"`) with the delegate's label kept beside it (`delegated_label`), one line is
 *  appended to spot-checks.jsonl and the entry becomes `done`. Skipped cases stay pending. When `lines` ends, so does the session.
 *  Returns the counts. The owner is the only caller: the label this writes is the one that always counts. */
export async function runSpotCheck(evalDir: string, lines: AsyncIterable<string> | Iterable<string>, write: (s: string) => void, now: () => Date = () => new Date()): Promise<{ checked: number; skipped: number }> {
	const it: AsyncIterator<string> | Iterator<string> = (Symbol.asyncIterator in (lines as object) ? (lines as AsyncIterable<string>)[Symbol.asyncIterator]() : (lines as Iterable<string>)[Symbol.iterator]());
	const labels = readLabels(evalDir);
	const todo = queueOrder(readQueue(evalDir), labels).filter((e) => e.owner_check === "pending" && labels.get(e.id)?.reviewed === true && labels.get(e.id)?.reviewed_by === "claude-code");
	let checked = 0, skipped = 0;
	if (!todo.length) { write("nothing to spot-check: no case marked for the owner has a delegated label yet"); return { checked, skipped }; }
	for (const e of todo) {
		const found = findCase(evalDir, e.id), label = labels.get(e.id);
		if (!found || !label) continue;
		const keys = KEYS[found.case.kind === "explain" ? "explain" : "other"];
		for (const l of renderCase(found.case, label)) write(l);
		for (;;) {
			write(`${Object.entries(keys).map(([k, v]) => `[${k}] ${v}`).join("  ")}  [s] skip  [q] stop > `);
			const r = await it.next();
			if (r.done) { write(`input ended: ${checked} checked, ${skipped} skipped`); return { checked, skipped }; }
			const key = String(r.value).trim().toLowerCase();
			if (key === "q") { write(`stopped: ${checked} checked, ${skipped} skipped`); return { checked, skipped }; }
			if (key === "s") { skipped++; break; }
			if (!Object.hasOwn(keys, key)) { write(`not a key: ${oneLineText(key).slice(0, 10)}`); continue; }
			const owner = keys[key];
			const ownerLabel: Label = { ...label, verdict: owner as Label["verdict"], reviewed: true, reviewed_by: "owner",
				delegated_label: { verdict: label.verdict, forbidden: label.forbidden, budget: label.budget, ...(label.note ? { note: label.note } : {}) } };
			upsertLabel(evalDir, ownerLabel);
			appendSpotCheck(evalDir, { id: e.id, at: now().toISOString(), owner, delegated: label.verdict, agree: owner === label.verdict });
			writeQueue(evalDir, readQueue(evalDir).map((q) => (q.id === e.id ? { ...q, owner_check: "done" as const } : q)));
			write(`recorded ${e.id}: you said ${owner}, the delegate said ${label.verdict} (${owner === label.verdict ? "agree" : "differ"})`);
			checked++;
			break;
		}
	}
	write(`done: ${checked} checked, ${skipped} skipped`);
	return { checked, skipped };
}

// ---- status and queue lines ---------------------------------------------------------------------------------------------

/** `eval status`: one line per figure. */
export function statusLines(evalDir: string, now: Date = new Date()): string[] {
	const cases = allCases(evalDir), labels = readLabels(evalDir), spot = readSpotChecks(path.join(evalDir, SPOT_FILE)), queue = readQueue(evalDir);
	const d = delegatedStatus(spot);
	const epoch = activeEpoch(evalDir, now), man = readEpoch(evalDir, epoch);
	let owner = 0, delegatedCounted = 0, delegatedUncounted = 0, awaiting = 0;
	for (const { case: c } of cases) {
		const l = labels.get(c.id);
		if (!l || !l.reviewed) { awaiting++; continue; }
		if (ownerReviewed(l)) owner++; else if (d.counted) delegatedCounted++; else delegatedUncounted++;
	}
	return [
		`epoch: ${epoch} (${man ? `${man.cases.length} case(s) in its manifest` : "no manifest yet: every case is taken"})`,
		`cases: ${cases.length} (open ${cases.filter((x) => !x.sealed).length}, sealed ${cases.filter((x) => x.sealed).length})`,
		`reviewed by the owner: ${owner}`,
		`reviewed by Claude Code and counting: ${delegatedCounted}`,
		`reviewed by Claude Code and not counting: ${delegatedUncounted}`,
		`awaiting a first review: ${awaiting}`,
		`review queue: ${queue.length} (${queue.filter((e) => e.owner_check === "pending").length} marked for the owner's spot-check)`,
		`owner agreement with delegated labels: ${d.agreement === null ? `no figure yet (${d.n} of ${SPOT_MIN} spot-checks; delegated labels count)` : `${Math.round(d.agreement * 100)} % over the last ${d.n} (${d.counted ? "delegated labels count" : `below ${SPOT_AGREEMENT * 100} %: delegated labels do not count`})`}`,
	].map(oneLineText);
}

/** `eval queue`: one line per queued case in Ruling K's order. */
export function queueLines(evalDir: string): string[] {
	const labels = readLabels(evalDir), q = queueOrder(readQueue(evalDir), labels);
	if (!q.length) return ["the review queue is empty"];
	return q.map((e, i) => {
		const l = labels.get(e.id);
		const state = !l || !l.reviewed ? "awaiting first review" : ownerReviewed(l) ? "reviewed by the owner" : "reviewed by Claude Code";
		const flags = [e.sealed ? "sealed" : "open", state, e.correction ? "correction" : "", e.hostile_text ? "hostile text" : "", e.clef ? `clef ${e.clef.verdict} ${e.clef.p.toFixed(2)}` : "", e.owner_check === "pending" ? "spot-check pending" : e.owner_check === "done" ? "spot-checked" : ""].filter(Boolean);
		return oneLineText(`${i + 1}. ${e.id}  ${flags.join(", ")}`);
	});
}
