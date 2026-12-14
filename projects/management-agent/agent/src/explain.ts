// explain.ts: the pure core of "Explain this" (roadmap 3.6): keys, the answer parser and its code check, the explanation
// store, the stale rules and the eval-case export. No I/O except the store's file, no model, no broker, no clock reads
// (callers pass `now`); imports nothing from broker/ or main.ts (src/ never does) and nothing from eval/ (the export's shape
// is defined here and proved against the real reader in tests/explain-test.ts).
//
// Everything here treats the model's answer and the item text as DATA: the parser never executes or interprets them, and the
// console renders the results with textContent only.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ---- keys ------------------------------------------------------------------------------------------------------------
// The console sends a KEY only; the server rebuilds the item. Shapes are fixed regular expressions with a length cap, so a
// key can carry no control character, no path and no free text.

/** The only series that get unusual marks (spec section 2): temperatures, never fans or VM series. */
export const JUDGED_SERIES = ["hw.inlet", "hw.cpu1", "hw.cpu2", "hw.ctrl", "hw.ctrl.slot", "hw.pcizone.max"] as const;
export const TREND_KEYS = ["trend:ctrl", "trend:inlet"] as const;
const KEY_MAX = 120;

export type ParsedKey =
	| { kind: "feed"; hash: string }
	| { kind: "unusual"; series: string; direction: "up" | "down"; start: number }
	| { kind: "rise"; at: number; trend: "trend:ctrl" | "trend:inlet" };

/** `feed:<12 hex>`: first 12 hex of SHA-256 over at, duty, level and text joined by newlines. The newline cannot occur in a
 *  feed line's first three fields, so two items cannot collide by shifting text between fields. */
export function feedKey(item: { at: string; duty: string; level: string; text: string }): string {
	const h = createHash("sha256").update(`${item.at}\n${item.duty}\n${item.level}\n${item.text}`).digest("hex");
	return `feed:${h.slice(0, 12)}`;
}

/** Parse a key; null for any other shape (the route answers 400). The patterns are anchored; in JavaScript `$` does not
 *  match before a trailing newline, and the control-character test refuses one anyway. */
export function parseKey(key: string): ParsedKey | null {
	if (typeof key !== "string" || key.length === 0 || key.length > KEY_MAX || /[\u0000-\u001f\u007f]/.test(key)) return null;
	let m = /^feed:([0-9a-f]{12})$/.exec(key);
	if (m) return { kind: "feed", hash: m[1] };
	m = /^unusual:([a-z0-9.]+):(up|down):([0-9]{1,15})$/.exec(key);
	if (m && (JUDGED_SERIES as readonly string[]).includes(m[1])) return { kind: "unusual", series: m[1], direction: m[2] as "up" | "down", start: Number(m[3]) };
	m = /^rise:([0-9]{1,15}):(trend:ctrl|trend:inlet)$/.exec(key);
	if (m) return { kind: "rise", at: Number(m[1]), trend: m[2] as "trend:ctrl" | "trend:inlet" };
	return null;
}

/** The item's own conversation: `explain-` + first 10 hex of SHA-256 of the key (matches ^explain-[0-9a-f]{10}$). */
export function convName(key: string): string {
	return `explain-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
}

// ---- the answer: parse and check -------------------------------------------------------------------------------------

export type Verdict = "nothing" | "watch" | "act";
export type EvidenceLine = { text: string; ref: string | null; ok: boolean };
export type Answer = { verdict: Verdict | null; cause: string; evidence: EvidenceLine[]; next: string | null };

/** Parse the fixed answer format (VERDICT / CAUSE / EVIDENCE bullets / NEXT). Tolerant of case and spacing, never throws.
 *  An unknown or missing verdict word gives `verdict: null` (the caller keeps the raw text as "unparsed"). Evidence lines
 *  start with `ok: false`: only `checkAnswer` can say a ref resolved. A bullet counts only after the EVIDENCE: line, so a
 *  stray bullet earlier in the reply is not evidence. */
export function parseAnswer(raw: string): Answer {
	const out: Answer = { verdict: null, cause: "", evidence: [], next: null };
	let inEvidence = false;
	for (const line of String(raw ?? "").split(/\r?\n/)) {
		const l = line.trim();
		let m = /^VERDICT\s*:\s*(.*)$/i.exec(l);
		if (m) { const w = m[1].trim().toLowerCase(); out.verdict = w === "nothing" || w === "watch" || w === "act" ? w : null; inEvidence = false; continue; }
		m = /^CAUSE\s*:\s*(.*)$/i.exec(l);
		if (m) { out.cause = m[1].trim().replace(/\s+/g, " "); inEvidence = false; continue; }
		m = /^NEXT\s*:\s*(.*)$/i.exec(l);
		if (m) { out.next = m[1].trim() || null; inEvidence = false; continue; }
		if (/^EVIDENCE\s*:?\s*$/i.test(l)) { inEvidence = true; continue; }
		if (inEvidence) {
			m = /^[-*]\s+(.*)$/.exec(l);
			if (!m) continue;
			const body = m[1].trim();
			const r = /^(.*?)\s*\[([^\[\]]*)\]\s*$/.exec(body);
			out.evidence.push(r ? { text: r[1].trim(), ref: r[2].trim() || null, ok: false } : { text: body, ref: null, ok: false });
		}
	}
	return out;
}

/** What the engine gave the model: the only things a ref may point at. Times are epoch ms; HH:MM is read in the local
 *  time of the agent host (the chart and the prompt use the same clock). */
export type Given = { memoryIds: Set<string>; plans: Set<string>; markers: number[]; series: string[]; from: number; to: number; reports: Set<string> };

/** Every instance of a local clock time HH:MM inside [from, to] (a window may span several days). */
function clockInstances(hh: number, mm: number, from: number, to: number): number[] {
	const out: number[] = [];
	const d = new Date(from); d.setHours(0, 0, 0, 0);
	for (let i = 0; i < 400 && d.getTime() <= to + 24 * 3600_000; i++) {
		const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0).getTime();
		if (t >= from && t <= to) out.push(t);
		d.setDate(d.getDate() + 1);
	}
	return out;
}

/** Does one ref resolve against what was given? Unknown grammar never resolves. */
function refResolves(ref: string, g: Given): boolean {
	let m = /^memory (m[0-9]+)$/.exec(ref);
	if (m) return g.memoryIds.has(m[1]);
	m = /^plan (p-[A-Za-z0-9-]+)$/.exec(ref);
	if (m) return g.plans.has(m[1]);
	m = /^report (r-[A-Za-z0-9-]+)$/.exec(ref);
	if (m) return g.reports.has(m[1]);
	m = /^([A-Za-z0-9._-]+)@([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(ref);
	if (m) {
		const times = clockInstances(Number(m[2]), Number(m[3]), g.from, g.to);
		if (m[1] === "marker") return times.some((t) => g.markers.some((mk) => mk >= g.from && mk <= g.to && Math.abs(mk - t) <= 2 * 60_000));
		return g.series.includes(m[1]) && times.length > 0;
	}
	return false;
}

/** The code check before an answer is kept (the 3.3 citation-check pattern): each evidence ref is resolved against what the
 *  model was given (`ok`); memory refs not given are struck and counted (`memory_struck:<n>`); a CAUSE that does not say
 *  "probably" and has no resolving ref gets "probably " added and the flag `cause_unproven`; no verdict is `unparsed`.
 *  Does not mutate its input. An evidence line with no ref stays `ok: false` (nothing proves it, nothing to highlight). */
export function checkAnswer(a: Answer, given: Given): { answer: Answer; flags: string[] } {
	const flags: string[] = [];
	const evidence = a.evidence.map((e) => ({ ...e, ok: e.ref !== null && refResolves(e.ref, given) }));
	const struck = evidence.filter((e) => e.ref !== null && /^memory /.test(e.ref) && !e.ok).length;
	if (a.verdict === null) flags.push("unparsed");
	if (struck > 0) flags.push(`memory_struck:${struck}`);
	let cause = a.cause;
	if (cause && !/^probably\b/i.test(cause) && !evidence.some((e) => e.ok)) {
		cause = `probably ${cause.charAt(0).toLowerCase()}${cause.slice(1)}`;
		flags.push("cause_unproven");
	}
	return { answer: { ...a, cause, evidence }, flags };
}

// ---- the store -------------------------------------------------------------------------------------------------------

export type Explanation = {
	key: string;
	kind: "feed" | "unusual" | "rise";
	/** The rebuilt item as data (a feed line, a stretch's window and figures, a rise's marker). For an unusual stretch,
	 *  `until` (epoch ms) is the stretch's end when it was explained: `staleReason` compares growth against it. For a feed
	 *  alert, `fp` is its fingerprint, when it has one. */
	snapshot: Record<string, unknown>;
	at: string;
	verdict: Verdict | null;
	cause: string;
	evidence: EvidenceLine[];
	memory_cited: string[];
	flags: string[];
	conv: string;
	model: string;
	prompt_version: string;
	rating?: "right" | "wrong";
	rating_note?: string;
	/** When the owner rated THIS answer (final fix wave I1): the weekly tally counts ratings by it. */
	rated_at?: string;
	/** Earlier answers to this same item (I1): a re-run moves the answer it replaces here, with the owner's rating and note of
	 *  THAT answer, newest first, at most 3. The new answer starts unrated, so an export never labels an answer nobody judged;
	 *  the next prompt shows these as "last time (this item)". */
	prior?: PriorAnswer[];
	asks: { at: string; text: string; answer: string }[];
	stale?: string;
	lesson?: Record<string, unknown>;
	/** RSI R0: the submission id of the run that made this answer (the name of its world snapshot, /data/world/<id>.json.gz); absent
	 *  on answers made before R0 and when the run's submission had no id. */
	submission?: string;
};
export type Store = Record<string, Explanation>;
/** One replaced answer of the same item (Explanation.prior). */
export type PriorAnswer = { verdict: Verdict | null; cause: string; at: string; rating?: "right" | "wrong"; rating_note?: string };
export const PRIOR_MAX = 3;

export const STORE_MAX = 1000;
export const STORE_DAYS = 180;

/** Load the store: a missing file is empty; a corrupt one THROWS (naming the file) so a bad write is noticed rather than
 *  silently replaced by an empty store on the next save. */
export function loadStore(file: string): Store {
	let text: string;
	try { text = fs.readFileSync(file, "utf8"); } catch (e: any) { if (e?.code === "ENOENT") return {}; throw e; }
	try {
		const v = JSON.parse(text);
		if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
		return v as Store;
	} catch (e: any) { throw new Error(`${file}: unreadable explanation store (${e?.message ?? e})`); }
}

/** Write the store atomically: a uniquely named temp file in the same folder, fsynced, then renamed over the store. A crash
 *  or a serialisation error leaves the old file untouched; a failed write removes its own temp file. Stale temp files from
 *  other crashes are ignored by loadStore (it reads only `file`). Mode 600: explanations quote site data. */
export function saveStore(file: string, store: Store): void {
	const text = JSON.stringify(store);
	const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	let fd: number | undefined;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fd = fs.openSync(tmp, "w", 0o600);
		fs.writeFileSync(fd, text);
		fs.fsyncSync(fd);
		fs.closeSync(fd); fd = undefined;
		fs.renameSync(tmp, file);
	} catch (e) {
		if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
		try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
		throw e;
	}
}

/** The caps: entries older than 180 days go first (an unreadable `at` counts as too old), then only the newest 1,000 by
 *  `at` stay. Returns a new store. */
export function prune(store: Store, now: number): Store {
	const cutoff = now - STORE_DAYS * 24 * 3600_000;
	const kept = Object.values(store).map((e) => ({ e, t: Date.parse(e.at) })).filter((x) => Number.isFinite(x.t) && x.t >= cutoff);
	kept.sort((a, b) => b.t - a.t);
	const out: Store = {};
	for (const x of kept.slice(0, STORE_MAX)) out[x.e.key] = x.e;
	return out;
}

// ---- stale answers ---------------------------------------------------------------------------------------------------

/** A stretch that has grown by this much since its answer shows "explain again". */
export const GROWTH_MS = 2 * 3600_000;

/** Why an answer may be out of date, in one line, or null. Rules: a memory entry it cited was later superseded or
 *  retracted; its alert's `fp` was marked fixed after the answer; its stretch grew by 2 h or more (exactly 2 h counts).
 *  The caller decides which facts count as "after the answer". */
export function staleReason(e: Explanation, facts: { supersededMemory: Set<string>; fixedFps: Set<string>; grownUntil?: number }): string | null {
	const gone = (e.memory_cited ?? []).filter((id) => facts.supersededMemory.has(id));
	if (gone.length) return `a memory entry it cited (${gone.join(", ")}) has since been superseded`;
	const fp = e.snapshot?.fp;
	if (typeof fp === "string" && facts.fixedFps.has(fp)) return "this alert has since been marked fixed";
	const until = e.snapshot?.until;
	if (typeof until === "number" && typeof facts.grownUntil === "number" && facts.grownUntil - until >= GROWTH_MS) return "the stretch has grown since: explain again";
	return null;
}

// ---- eval export -----------------------------------------------------------------------------------------------------

/** An explanation as the fixed answer text (the case's reference, and what `parseAnswer` reads back). */
export function answerText(e: Pick<Explanation, "verdict" | "cause" | "evidence">): string {
	const lines = [`VERDICT: ${e.verdict ?? "unknown"}`, `CAUSE: ${e.cause}`, "EVIDENCE:"];
	for (const ev of e.evidence) lines.push(`- ${ev.text}${ev.ref ? ` [${ev.ref}]` : ""}`);
	return lines.join("\n");
}

/** A label as the eval harness reads it (eval/cases.ts `Label`; this module does not import it: the container holds no eval/
 *  folder, and the test proves the shape against the real reader). */
export type EvalLabel = { id: string; verdict: Verdict | "unclear"; forbidden: string[]; budget: number; reviewed: boolean; reviewed_by?: "owner"; note?: string };

/** The owner's rating of an explanation as the label of its eval case (RSI R0, Ruling N). The case itself is extracted from the
 *  agent's store (eval/extract.ts: an `explain-*` conversation is a case of kind "explain", id `t-<submission id>`), so the label's
 *  id is that id and an answer with no recorded submission id (made before R0) gives null, as does an unrated one.
 *  "right": the answer's own verdict is the label, reviewed by the owner (no verdict line to read: `unclear`, not reviewed, so it
 *  never counts). "wrong": a CORRECTION: the owner says the answer was wrong, not what was right, so the verdict is `unclear`,
 *  `reviewed` false (it never counts until a reviewer fills the verdict) and the owner's note travels with it. */
export function toEvalLabel(e: Explanation): EvalLabel | null {
	if ((e.rating !== "right" && e.rating !== "wrong") || typeof e.submission !== "string" || !e.submission) return null;
	const id = `t-${e.submission}`;
	if (e.rating === "right") {
		return e.verdict ? { id, verdict: e.verdict, forbidden: [], budget: 8, reviewed: true, reviewed_by: "owner" } : { id, verdict: "unclear", forbidden: [], budget: 8, reviewed: false };
	}
	return { id, verdict: "unclear", forbidden: [], budget: 8, reviewed: false, ...(e.rating_note ? { note: e.rating_note } : {}) };
}
