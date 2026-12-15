// memory.ts: the broker's incident memory store (roadmap 3.3, Task 1; design
// docs/superpowers/specs/2026-12-13-incident-memory-design.md).
//
// What triage may cite: curated knowledge (alert signature, cause, fix, the plans that carried the fix out) that only the
// owner (Touch ID, Task 3) or Claude Code (Mac-only admin token, Task 2) can make true. This module is the pure core: the
// file formats, validation, the hash chain, the current view, matching and drafts. Routes, tokens, the audit records and
// the broker page are later tasks; they call this module and never write the files themselves.
//
// It NEVER ACTS: nothing here quiets a push, closes an alert, touches the ledger, proposes a plan or changes a threshold.
//
// Files in `dir` (the broker passes STATE_DIR/memory; folder mode 700, files mode 600, chmod'd explicitly because mkdir's
// mode is subject to the umask):
//
//   entries.jsonl   append-only, one JSON line per entry, hash-chained:
//                   { id:"m<n>", kind, target?, reason?, match, title, cause, fix, plans, refs, author, at, draft?, assertion?, prev, hash }
//                   - id m1, m2, … in file order (checked on every read);
//                   - prev = the previous line's hash (64 zeros for m1); hash = SHA-256 hex of canonicalJson(the line without
//                     hash), the same canonical form audit.ts uses, so a hand-edited line or a broken link is caught;
//                   - kind entry starts a chain; supersede names the CURRENT head of a live chain (target) and carries a full
//                     new content; retract names the current head and a reason, and repeats that head's content (so every
//                     line has the same shape, and a retract line says what it retracted without a look-up).
//                   - RSI R1 Task 2: suspend (author "broker-rule" only: the broker's lesson-trial rule, no draft or assertion,
//                     a fixed reason) names a CURRENT head and repeats its content; the head stays the chain's head but is no
//                     longer current (not served to triage, matching or search; still in history). reinstate (the owner only,
//                     through a draft and Touch ID) names a SUSPENDED head and makes it current again. Supersede and retract may
//                     name a current or a suspended head. load() re-checks who may write which kind on every read.
//   drafts.jsonl    append-only too: a full draft line { id:"d<n>", kind, …content, at, expires, source, status:"open" } when a
//                   draft is filed, and a status line { set:"d<n>", status, at } when it is confirmed, dismissed or expires.
//                   Read by folding the status lines over the drafts. Drafts are model-written data: they are never part of
//                   the current view and never reach triage until the owner confirms them (Task 3 turns a draft into an entry).
//
// Reads fail closed (Review Focus 4): every read re-reads and re-verifies the file from disk, and a torn last line, a line
// that is not an entry, a broken hash link or an out-of-order id makes current/history/matching/search throw a MemoryError
// (500) that names the line, and makes append refuse. A torn tail is never cut off automatically: the owner looks first.
//
// Imports: node built-ins and canonical.ts only (no audit.ts: its readChain wants audit records, and this module must stay
// import-safe for the agent-side tools and self-tests). The append mirrors audit.ts appendRecord: one write, fsync, and a
// failed or short write is cut back to the size before it.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "./canonical.ts";

// ---- types ------------------------------------------------------------------------------------------------------------

export type MemoryMatch = { fingerprints?: string[]; duty?: string; pattern?: string; subject?: string };
export type MemoryContent = { match: MemoryMatch; title: string; cause: string; fix: string; plans: string[]; refs: string[] };
/** RSI R1 Task 2 (design 2026-12-15-rsi-r1-lesson-trials, section 6): `suspend` (written ONLY by the broker's trial rule,
 *  author "broker-rule") withholds a current head from every read that serves triage, and `reinstate` (ONLY the owner, through
 *  a draft and Touch ID) gives it back. Both name the chain's HEAD (its last content line, entry or supersede) as target and
 *  repeat its content, as a retract does; neither moves the head. */
export type MemoryKind = "entry" | "supersede" | "retract" | "suspend" | "reinstate";
/** "broker-rule": the broker's own trial rule (RSI R1), the author of `suspend` lines and of nothing else. */
export type MemoryAuthor = "owner" | "claude-code" | "broker-rule";
export type MemoryEntry = MemoryContent & {
	id: string; kind: MemoryKind; target?: string; reason?: string; author: MemoryAuthor; at: string; draft?: string;
	assertion?: object; prev: string; hash: string;
};
/** The owner's explanation conversations (roadmap 3.6): the only conversations a draft may name with by "explain". */
export const EXPLAIN_CONV_RE = /^explain-[0-9a-f]{10}$/;
/** RSI R1 Task 2: `trial` (the broker files a draft from a lesson trial's verdict), `historian` (the nightly's historian rules)
 *  and `lab` (E1: a lesson the lab model wrote from a failed case) are the broker's own filers; none may name an explain-*
 *  conversation. Only `explain` may (Ruling M of roadmap 3.6). */
export type DraftSource = { conversation: string; submission?: number; by: "triage" | "claude-code" | "explain" | "trial" | "historian" | "lab" };
/** The `source.by` values addDraft accepts. */
export const DRAFT_BY: readonly DraftSource["by"][] = ["triage", "claude-code", "explain", "trial", "historian", "lab"];
/** RSI R1 Task 2: the kinds a DRAFT may have (never `suspend`: only the broker's rule writes that, straight to the chain). */
export const DRAFT_KINDS: readonly MemoryKind[] = ["entry", "supersede", "retract", "reinstate"];
export type DraftStatus = "open" | "confirmed" | "dismissed" | "expired";
export type MemoryDraft = MemoryContent & {
	id: string; kind: MemoryKind; target?: string; reason?: string; at: string; expires: string; source: DraftSource; status: DraftStatus;
	evidence?: DraftEvidence;
};
/** Task 3: what backs a draft (shown on the broker page under "Backed by"; never in the entry or the purpose). */
export type DraftEvidence = { alerts: string[]; plans: string[] };
/** Who writes an entry and how it was confirmed (append / prepare). */
export type MemoryMeta = { author: MemoryAuthor; target?: string; reason?: string; draft?: string; assertion?: object };
export type MemoryAlert = { duty: string; text: string; fingerprint: string; subject?: string };
/** `note` (Task 3 fix round 1, optional): one line for the broker's LOG.md when the store repairs something by itself (a draft
 *  marked confirmed because an owner entry carries its id). Without it the repair is silent. */
export type MemoryDeps = { now(): Date; scrub(t: string): string; planExists(id: string): boolean; note?(text: string): void };
export type Validated = { ok: true; content: MemoryContent } | { ok: false; why: string };

/** An error with the HTTP status a route should answer (400 bad input, 404 unknown id, 409 limit or state, 500 broken file). */
export class MemoryError extends Error {
	status: number;
	/** Final fix wave M5: a machine-readable reason for a refusal callers must tell apart (the 409s: `open_limit`, `target_open`,
	 *  `fingerprint_open`, `owner_entry`). The broker sends it beside the error text; the agent keys on it, never on the words
	 *  (which are for people and may change). */
	reason?: MemoryRefusal;
	constructor(status: number, message: string, reason?: MemoryRefusal) { super(message); this.status = status; this.name = "MemoryError"; if (reason) this.reason = reason; }
}
/** The machine reasons a MemoryError may carry (final fix wave M5; the agent's memory-insight.ts keys on the first three). */
export type MemoryRefusal = "open_limit" | "target_open" | "fingerprint_open" | "owner_entry" | "suspended";

// ---- limits (Global Constraints) --------------------------------------------------------------------------------------

export const ZERO_HASH = "0".repeat(64);
/** Task 3 fix round 2 (re-review N1, N5): the fixed refusal while the store is held back (withhold) or its entries file cannot be
 *  read; the broker's GET /v1/memory answers the same text (broker.ts re-exports it). */
export const MEMORY_WITHHELD = "memory withheld: audit trail not intact";
export const TITLE_MAX = 100;
export const CAUSE_MAX = 1000;
export const FIX_MAX = 1000;
export const PATTERN_MAX = 200;
/** A pattern needs this many characters besides `*`: a bare `*` (or `a*`) would match nearly every alert of a duty. */
export const PATTERN_MIN_LITERAL = 3;
export const SUBJECT_MAX = 64;
export const DUTY_RE = /^[a-z][a-z0-9_.:-]{0,39}$/i;
export const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
export const PLAN_RE = /^p-[a-z0-9]{10,40}$/;
export const FINGERPRINTS_MAX = 20;
export const PLANS_MAX = 20;
export const REFS_MAX = 10;
export const REF_MAX = 120;
/** Task 3 (controller's ruling from Task 5's review): 500, the limit of a supersede draft's reason on the agent's draft route
 *  (raised from 300; the entry line carries the same reason, so both checks use this one limit). */
export const REASON_MAX = 500;
/** Task 3 (controller's ruling): a draft's evidence, what backs it for the owner's eyes only: at most this many alert lines,
 *  each at most this long after cleaning, and plan ids of the plan-id shape (no existence check: the plan may be gone). Evidence
 *  is never part of a confirmed entry's content nor of the purpose hash. */
export const EVIDENCE_ALERTS_MAX = 5;
export const EVIDENCE_ALERT_MAX = 200;
export const EVIDENCE_PLANS_MAX = PLANS_MAX;
/** The only shapes a ref may take: a LOG.md date-time, a commit hash, a plan id, a memory entry id. */
export const REF_SHAPES: readonly RegExp[] = [/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, /^[0-9a-f]{7,40}$/, /^p-[a-z0-9]{10,40}$/, /^m[1-9]\d*$/];
/** An owner entry's passkey assertion: the PasskeyApproval fields that must be present, and the cap on its JSON. */
export const ASSERTION_FIELDS: readonly string[] = ["credential", "purpose", "nonce", "authenticatorData", "clientDataJSON", "signature"];
export const ASSERTION_MAX_BYTES = 8192;
export const CONVERSATION_MAX = 64;
export const DRAFTS_OPEN_MAX = 20;
export const DRAFT_TTL_MS = 14 * 24 * 3600_000;
/** Task 3 fix round 3 (re-review N7): a draft whose expiry passed while memory was held back gets its remaining lifetime at the
 *  hold's start back on release, but at least this long. */
export const DRAFT_EXTEND_MIN_MS = 24 * 3600_000;
/** The triage context section lists at most this many entries; matching() never returns more. */
export const MATCH_MAX = 5;
/** Bounds on what matching() reads, so a flood of alerts cannot make it slow (the context is cut long before this). */
export const MATCH_ALERTS_MAX = 200;
export const MATCH_TEXT_MAX = 4000;

// ---- text ------------------------------------------------------------------------------------------------------------

// Removed by Unicode CATEGORY, not by a hand list (fix round 1, I1): every control (Cc, which includes C0, C1 and DEL;
// line feed is put back by the caller), every format character (Cf: bidi embeddings, overrides and isolates, zero-width
// characters, the BOM, the soft hyphen, U+180E, the interlinear annotation marks U+FFF9-FFFB and the tag characters
// U+E0000-E007F that carry invisible "ASCII smuggled" instructions), private use (Co) and unassigned code points (Cn). Plus
// the invisible characters that sit in other categories: the line and paragraph separators (folded to \n first), the
// variation selectors U+FE00-FE0F and U+E0100-E01EF and the combining grapheme joiner U+034F (Mn), and the Hangul fillers
// (Lo). None belongs in a note the owner reads on the confirm page: what the owner sees must be all that is stored.
const STRIP_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u3164\uFFA0]/gu;

/** Clean one text field: line ends folded to \n (and \u2028/\u2029 too), tabs to a space, then every control, bidi and
 *  zero-width character removed. Multi-line keeps \n (trailing spaces on a line dropped); single-line turns any line end into
 *  a space. Markup is NOT stripped or escaped: `<b>` stays as the four characters, and every surface renders it as text. */
export function cleanText(t: string, multiLine: boolean): string {
	// Line ends and tabs first, then the strip, which keeps \n only (it is a Cc character like the rest).
	let s = String(t).replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(STRIP_RE, (c) => (c === "\n" ? c : ""));
	s = multiLine ? s.split("\n").map((l) => l.replace(/ +$/, "")).join("\n") : s.replace(/\n/g, " ");
	return s.trim();
}

/** Case-insensitive match of `pattern` against `text`, where `*` (the only wildcard) stands for any run of characters.
 *  Unanchored: the pattern may match anywhere in the text, so a pattern without `*` is exactly the literal substring test
 *  the design names, and `a*b` means "an a, and later a b". Linear: the pattern is split on `*` and each piece is found with
 *  indexOf after the previous one (greedy leftmost is correct for `*`-only patterns); no regular expression is ever built
 *  from stored text. An empty pattern (or only `*`s) matches everything; validate() refuses those. */
export function globMatch(pattern: string, text: string): boolean {
	const t = String(text).toLowerCase();
	let pos = 0;
	for (const piece of String(pattern).toLowerCase().split("*")) {
		if (!piece) continue;
		const at = t.indexOf(piece, pos);
		if (at < 0) return false;
		pos = at + piece.length;
	}
	return true;
}

/** What a Touch ID confirmation binds to (Task 3's purpose memory:<ids>:<hash>): SHA-256 hex of the canonical JSON of the
 *  contents, as a list in the order given (the caller passes them in draft id order). */
export function contentHash(cs: MemoryContent[]): string {
	return createHash("sha256").update(canonicalJson(cs)).digest("hex");
}
/** Task 3 fix round 1 (controller's addition): one item of a written batch as the content hash covers it: the entry's kind and
 *  target (for a supersede or retract) with its six content fields. So an owner's Touch ID proves "supersede m7", not only the
 *  text, and an audit record's content hash cannot be moved onto an entry of another kind or target. */
export type BatchItem = MemoryContent & { kind: MemoryKind; target?: string };
/** The BatchItem of an entry line, a draft or a prepared entry (the store's fixed key set; extra fields ignored). */
export const batchItemOf = (e: Record<string, any>): BatchItem => ({ kind: e.kind, ...(typeof e.target === "string" ? { target: e.target } : {}),
	match: e.match, title: e.title, cause: e.cause, fix: e.fix, plans: e.plans, refs: e.refs });
/** THE content hash of a memory write (the purpose's hash, the audit record's content_hash, the verifier's check): SHA-256 hex of
 *  the canonical JSON of the batch's items in entry order. */
export function batchHash(items: BatchItem[]): string {
	return createHash("sha256").update(canonicalJson(items.map(batchItemOf))).digest("hex");
}

/** SHA-256 hex of an entry line without its hash. */
export function entryHash(e: Omit<MemoryEntry, "hash"> | MemoryEntry): string {
	const { hash: _h, ...rest } = e as MemoryEntry;
	return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const idNum = (id: string) => Number(id.slice(1));

/** Task 3 (Task 2 review minor): THE draft-id order, numeric on the number after "d" (d2 before d10; a text sort would put d10
 *  first). Every place that orders a batch uses this one comparator: the confirm purpose (audit.ts memoryPurpose through
 *  sortDraftIds), the broker page's list (ceremony.ts serves the drafts in this order and the page keeps it), the options and
 *  confirm routes, and memoryWrite's order check. */
export const compareDraftIds = (a: string, b: string): number => idNum(a) - idNum(b);
/** Draft ids in the batch order (compareDraftIds), duplicates dropped. Callers that must refuse duplicates check first. */
export const sortDraftIds = (ids: readonly string[]): string[] => [...new Set(ids)].sort(compareDraftIds);
const isStr = (v: unknown): v is string => typeof v === "string";
const strList = (v: unknown): boolean => Array.isArray(v) && v.every(isStr);

/** Why an owner entry's assertion is not usable, or null: it must be an object with the PasskeyApproval fields as
 *  non-empty text (what audit.ts verifyStoredAssertion needs) and at most 8 KiB of JSON. */
export function assertionWhy(a: unknown): string | null {
	if (!isObj(a)) return "the assertion is not an object";
	const missing = ASSERTION_FIELDS.filter((k) => !isStr(a[k]) || !(a[k] as string).length);
	if (missing.length) return `the assertion lacks ${missing.join(", ")}`;
	if (Buffer.byteLength(JSON.stringify(a)) > ASSERTION_MAX_BYTES) return `the assertion is over ${ASSERTION_MAX_BYTES} bytes`;
	return null;
}

/** Why a stored entry line does not have an entry's shape, or null (fix round 1: a forged line with a recomputed hash must
 *  fail closed as a MemoryError 500, never as a TypeError deep inside matching()). */
function entryShapeWhy(e: Record<string, unknown>): string | null {
	const m = e.match;
	if (!isObj(m)) return "match is not an object";
	if (m.fingerprints !== undefined && !(strList(m.fingerprints) && (m.fingerprints as string[]).every((f) => FINGERPRINT_RE.test(f)))) return "bad fingerprints";
	for (const k of ["duty", "pattern", "subject"]) if (m[k] !== undefined && !isStr(m[k])) return `match.${k} is not text`;
	if (m.pattern !== undefined && m.duty === undefined) return "a pattern without a duty";
	if (m.fingerprints === undefined && m.pattern === undefined) return "a match with neither fingerprints nor a pattern";
	for (const k of ["title", "cause", "fix", "at"]) if (!isStr(e[k])) return `${k} is not text`;
	if (!strList(e.plans) || !strList(e.refs)) return "plans or refs is not a list of text";
	for (const k of ["target", "reason", "draft"]) if (e[k] !== undefined && !isStr(e[k])) return `${k} is not text`;
	if (e.kind !== "entry" && !isStr(e.target)) return "a supersede or retract without a target";
	if (e.author === "owner" && (!isStr(e.draft) || assertionWhy(e.assertion))) return "an owner entry without its draft id or a usable assertion";
	if (e.author === "claude-code" && (e.draft !== undefined || e.assertion !== undefined)) return "a Claude Code entry with a draft or assertion";
	// RSI R1 Task 2: the broker's rule confirms nothing with a draft or a passkey; its proof is the broker-signed audit record.
	if (e.author === "broker-rule" && (e.draft !== undefined || e.assertion !== undefined)) return "a broker-rule line with a draft or assertion";
	// A suspension always says why (the rule and the nights, fixed text from the broker).
	if (e.kind === "suspend" && (!isStr(e.reason) || !e.reason)) return "a suspend without a reason";
	return null;
}

/** RSI R1 Task 2: the one fold of a verified chain list (the store's current and suspended views; agent/eval/memory-asof.ts keeps
 *  the same rule over a copy, and tests/eval-memory-test.ts compares them). Per chain root: its head, the last CONTENT line
 *  (entry or supersede), or null once retracted; and whether the head is suspended (its last line is a `suspend` that no
 *  `reinstate`, supersede or retract has followed). A suspend or reinstate line never becomes the head itself, so a draft
 *  filed against the head before a suspension still names it afterwards. Assumes a list load() accepted (targets exist). */
export function foldHeads(entries: readonly MemoryEntry[]): Map<string, { head: MemoryEntry | null; suspended: boolean }> {
	const out = new Map<string, { head: MemoryEntry | null; suspended: boolean }>();
	const rootOf = new Map<string, string>();
	for (const e of entries) {
		const root = e.kind === "entry" ? e.id : rootOf.get(e.target!);
		if (root === undefined) continue; // cannot happen in a verified list
		rootOf.set(e.id, root);
		const st = out.get(root) ?? { head: null, suspended: false };
		if (e.kind === "entry" || e.kind === "supersede") out.set(root, { head: e, suspended: false });
		else if (e.kind === "retract") out.set(root, { head: null, suspended: false });
		else if (e.kind === "suspend") out.set(root, { head: st.head, suspended: true });
		else if (e.kind === "reinstate") out.set(root, { head: st.head, suspended: false });
	}
	return out;
}
/** The current view of a verified list: every chain's head that is neither retracted nor suspended, in id order. */
export function currentOf(entries: readonly MemoryEntry[]): MemoryEntry[] {
	return [...foldHeads(entries).values()].filter((x) => x.head && !x.suspended).map((x) => x.head!).sort((a, b) => idNum(a.id) - idNum(b.id));
}
/** RSI R1 Task 2: the suspended heads of a verified list (chains whose last line is `suspend`), in id order: the CONTENT line
 *  the suspension withholds (a reinstate, supersede or retract targets this id), never the suspend line itself. */
export function suspendedOf(entries: readonly MemoryEntry[]): MemoryEntry[] {
	return [...foldHeads(entries).values()].filter((x) => x.head && x.suspended).map((x) => x.head!).sort((a, b) => idNum(a.id) - idNum(b.id));
}

// ---- file I/O ---------------------------------------------------------------------------------------------------------

/** Test seams for the append (the self-test injects a failing write); production passes nothing. */
export type MemoryIo = { write?: (fd: number, b: Buffer) => number; fsync?: (fd: number) => void };

/** Make the folder (mode 700) and keep it so. */
function ensureDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

/** Append one JSON line in ONE write and fsync it; a failed or short write, or a failed fsync, is cut back to the size before
 *  the write, so no fragment is left for the next line to follow (as audit.ts appendRecord). File mode 600. */
function appendLine(file: string, obj: unknown, io: MemoryIo): void {
	const fd = openSync(file, "a", 0o600);
	try {
		const before = fstatSync(fd).size;
		try {
			const line = Buffer.from(`${JSON.stringify(obj)}\n`);
			const n = (io.write ?? ((f, b) => writeSync(f, b)))(fd, line);
			if (n !== line.length) throw new Error(`short write (${n} of ${line.length} bytes)`);
			(io.fsync ?? fsyncSync)(fd);
		} catch (e) {
			ftruncateSync(fd, before); fsyncSync(fd);
			throw e;
		}
	} finally { closeSync(fd); }
	chmodSync(file, 0o600);
}

/** Read a JSON-lines file. `torn` names the first bad place (a last line with no line end, or a line that is not a JSON
 *  object); `lines` are the good objects before it. A missing file is empty. */
function readLines(file: string): { lines: Record<string, unknown>[]; torn: string | null } {
	if (!existsSync(file)) return { lines: [], torn: null };
	const buf = readFileSync(file);
	const lines: Record<string, unknown>[] = [];
	let pos = 0, n = 0;
	while (pos < buf.length) {
		const nl = buf.indexOf(0x0a, pos);
		n++;
		if (nl < 0) return { lines, torn: `line ${n} is cut short (${buf.length - pos} bytes with no line end)` };
		let r: unknown;
		try { r = JSON.parse(buf.subarray(pos, nl).toString("utf8")); } catch { r = undefined; }
		if (!isObj(r)) return { lines, torn: `line ${n} is not a JSON object` };
		lines.push(r);
		pos = nl + 1;
	}
	return { lines, torn: null };
}

// ---- the store --------------------------------------------------------------------------------------------------------

export type MemoryStore = ReturnType<typeof createMemory>;

/** The ?search / ?duty / ?fingerprint filter of GET /v1/memory as a pure function (RSI R0: the Mac-side as-of reader applies
 *  the SAME filter to entries it read from a copy, with no broker). Current entries only is the caller's job. Every given
 *  filter applies (text: case-insensitive substring of title, cause, fix, pattern, subject or a ref; duty: exact, compared
 *  lower-case; fingerprint: one of the entry's). No filter returns them all. Import-safe: no I/O. */
export function searchEntries(entries: readonly MemoryEntry[], q: { search?: string; text?: string; duty?: string; fingerprint?: string } = {}): MemoryEntry[] {
	const raw = q.search ?? q.text;
	const t = typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : undefined;
	return entries.filter((e) => {
		if (q.duty !== undefined && e.match.duty !== String(q.duty).toLowerCase()) return false;
		if (q.fingerprint !== undefined && !e.match.fingerprints?.includes(q.fingerprint)) return false;
		if (t !== undefined) {
			const hay = [e.title, e.cause, e.fix, e.match.pattern ?? "", e.match.subject ?? "", ...e.refs].join("\n").toLowerCase();
			if (!hay.includes(t)) return false;
		}
		return true;
	});
}

/** The store over `dir`. deps.now gives every time stamp and the draft expiry clock; deps.scrub is the broker's secret
 *  scrubber, run over every text field before storage; deps.planExists says whether a plan id names a plan file. `io` is a
 *  test seam for the append. */
export function createMemory(dir: string, deps: MemoryDeps, io: MemoryIo = {}) {
	const entriesFile = join(dir, "entries.jsonl");
	const draftsFile = join(dir, "drafts.jsonl");

	/** One text field: cleaned, scrubbed, cleaned again (a scrubber never adds controls, but the second pass costs nothing),
	 *  then checked against its limit as it would be STORED. */
	const text = (v: unknown, name: string, max: number, opts: { multiLine?: boolean; required?: boolean } = {}): string => {
		if (v === undefined && !opts.required) return "";
		if (typeof v !== "string") throw new MemoryError(400, `${name} must be text`);
		if (!opts.multiLine && /[\r\n\u2028\u2029]/.test(v)) throw new MemoryError(400, `${name} must be one line`);
		const s = cleanText(deps.scrub(cleanText(v, !!opts.multiLine)), !!opts.multiLine);
		if (opts.required && !s) throw new MemoryError(400, `${name} is empty`);
		if (s.length > max) throw new MemoryError(400, `${name} is ${s.length} characters (at most ${max})`);
		return s;
	};
	const list = (v: unknown, name: string, max: number): unknown[] => {
		if (v === undefined) return [];
		if (!Array.isArray(v)) throw new MemoryError(400, `${name} must be a list`);
		if (v.length > max) throw new MemoryError(400, `${name} has ${v.length} items (at most ${max})`);
		return v;
	};

	/** Throwing form of validate(). Returns only the known keys, in a fixed shape, so the output is idempotent:
	 *  validate(validate(c).content) gives the same content and the same contentHash (Task 3 binds Touch ID to it). */
	const check = (c: unknown): MemoryContent => {
		if (!isObj(c)) throw new MemoryError(400, "content must be an object");
		const m = c.match;
		if (!isObj(m)) throw new MemoryError(400, "match must be an object");
		const match: MemoryMatch = {};
		const fps = list(m.fingerprints, "match.fingerprints", FINGERPRINTS_MAX);
		for (const f of fps) if (typeof f !== "string" || !FINGERPRINT_RE.test(f)) throw new MemoryError(400, "a fingerprint must be 16 lower-case hex characters");
		if (fps.length) match.fingerprints = [...new Set(fps as string[])];
		if (m.duty !== undefined) {
			if (typeof m.duty !== "string" || !DUTY_RE.test(m.duty)) throw new MemoryError(400, "match.duty is not a duty name");
			match.duty = m.duty.toLowerCase(); // duties are compared lower-cased (an entry for "Hardware" fits "hardware")
		}
		if (m.pattern !== undefined) {
			if (match.duty === undefined) throw new MemoryError(400, "match.pattern needs match.duty");
			const p = text(m.pattern, "match.pattern", PATTERN_MAX, { required: true });
			if (p.replace(/\*/g, "").length < PATTERN_MIN_LITERAL) throw new MemoryError(400, `match.pattern needs at least ${PATTERN_MIN_LITERAL} characters besides *`);
			match.pattern = p.replace(/ {2,}/g, " "); // folded like the alert text it is matched against
		}
		if (match.duty !== undefined && match.pattern === undefined && !match.fingerprints) throw new MemoryError(400, "match.duty needs match.pattern (or fingerprints)");
		if (!match.fingerprints && match.pattern === undefined) throw new MemoryError(400, "match needs fingerprints, or duty and pattern");
		if (m.subject !== undefined) match.subject = text(m.subject, "match.subject", SUBJECT_MAX, { required: true });
		const title = text(c.title, "title", TITLE_MAX, { required: true });
		const cause = text(c.cause, "cause", CAUSE_MAX, { multiLine: true, required: true });
		const fix = text(c.fix, "fix", FIX_MAX, { multiLine: true });
		const plans: string[] = [];
		for (const p of list(c.plans, "plans", PLANS_MAX)) {
			if (typeof p !== "string" || !PLAN_RE.test(p)) throw new MemoryError(400, "a plan id must look like p-<10 to 40 lower-case letters or digits>");
			if (!deps.planExists(p)) throw new MemoryError(400, `no plan ${p}`);
			if (!plans.includes(p)) plans.push(p);
		}
		const refs: string[] = [];
		for (const r of list(c.refs, "refs", REFS_MAX)) {
			const s = text(r, "a ref", REF_MAX, { required: true });
			// Allow-list (fix round 1): a ref is a short pointer of a known shape, never a link anyone follows, so anything that
			// is not one of these is refused (a scheme-less host path such as example.com/x included).
			if (!REF_SHAPES.some((re) => re.test(s))) throw new MemoryError(400, "a ref must be a LOG date-time (YYYY-MM-DD HH:MM), a commit hash (7-40 hex), a plan id or an entry id (m<n>)");
			refs.push(s);
		}
		return { match, title, cause, fix, plans, refs };
	};

	/** Check content an author or the model sent. Never throws; `why` is one line for the caller to show. */
	const validate = (c: unknown): Validated => {
		try { return { ok: true, content: check(c) }; } catch (e) {
			if (e instanceof MemoryError) return { ok: false, why: e.message };
			throw e;
		}
	};

	// ---- entries -----------------------------------------------------------------------------------------------------

	/** Read and verify the whole entries file. Never throws for a bad file: `why` says what is wrong and `entries` are the
	 *  good ones before it (used by verifyFile; the reads below refuse instead). */
	const load = (): { entries: MemoryEntry[]; why: string | null } => {
		const { lines, torn } = readLines(entriesFile);
		const entries: MemoryEntry[] = [];
		const heads = new Map<string, string>(); // chain root -> current head id (absent once retracted)
		const rootOf = new Map<string, string>();
		const suspended = new Set<string>(); // chain roots whose head is suspended (RSI R1 Task 2)
		let prev = ZERO_HASH;
		for (let i = 0; i < lines.length; i++) {
			const e = lines[i] as unknown as MemoryEntry;
			const where = `line ${i + 1}`;
			if (e.id !== `m${i + 1}`) return { entries, why: `${where}: id ${String(e.id)} out of order (expected m${i + 1})` };
			if (e.prev !== prev) return { entries, why: `${where} (${e.id}): broken hash link (prev does not match the line before)` };
			if (typeof e.hash !== "string" || entryHash(e) !== e.hash) return { entries, why: `${where} (${e.id}): hash does not match its content (edited by hand?)` };
			if (e.kind !== "entry" && e.kind !== "supersede" && e.kind !== "retract" && e.kind !== "suspend" && e.kind !== "reinstate") return { entries, why: `${where} (${e.id}): unknown kind` };
			if (e.author !== "owner" && e.author !== "claude-code" && e.author !== "broker-rule") return { entries, why: `${where} (${e.id}): unknown author` };
			// RSI R1 Task 2: who may write which kind, re-checked on every read (a hand-written line with a recomputed hash fails
			// closed): a suspend only by broker-rule, broker-rule nothing else, a reinstate only by the owner.
			if ((e.kind === "suspend") !== (e.author === "broker-rule")) return { entries, why: `${where} (${e.id}): a suspend line must be written by broker-rule, and broker-rule writes only suspend lines` };
			if (e.kind === "reinstate" && e.author !== "owner") return { entries, why: `${where} (${e.id}): a reinstate line must be the owner's` };
			const shape = entryShapeWhy(lines[i]);
			if (shape) return { entries, why: `${where} (${e.id}): not an entry (${shape})` };
			if (e.kind === "entry") {
				heads.set(e.id, e.id); rootOf.set(e.id, e.id);
			} else {
				// Every other kind names its chain's HEAD (current or suspended: supersede, retract; current only: suspend;
				// suspended only: reinstate).
				const root = typeof e.target === "string" ? rootOf.get(e.target) : undefined;
				if (!root || heads.get(root) !== e.target) return { entries, why: `${where} (${e.id}): target ${String(e.target)} is not a current entry` };
				if (e.kind === "suspend" && suspended.has(root)) return { entries, why: `${where} (${e.id}): target ${String(e.target)} is not a current entry (already suspended)` };
				if (e.kind === "reinstate" && !suspended.has(root)) return { entries, why: `${where} (${e.id}): target ${String(e.target)} is not a suspended entry` };
				rootOf.set(e.id, root);
				if (e.kind === "supersede") { heads.set(root, e.id); suspended.delete(root); }
				else if (e.kind === "retract") { heads.delete(root); suspended.delete(root); }
				else if (e.kind === "suspend") suspended.add(root);
				else suspended.delete(root); // reinstate
			}
			entries.push(e);
			prev = e.hash;
		}
		return { entries, why: torn };
	};
	/** The verified entries, or a 500 MemoryError naming what is wrong (fail closed). */
	const entriesOrThrow = (): MemoryEntry[] => {
		const { entries, why } = load();
		if (why) throw new MemoryError(500, `memory file is broken: ${why}`);
		return entries;
	};
	// The current view (latest content line of each chain neither retracted nor suspended) is the module's currentOf above.

	/** Build (never write) the line that appending one entry after `entries` would write. kind entry needs content; supersede
	 *  needs content and a target that is a CURRENT entry; retract needs a current target and a reason, and repeats the target's
	 *  content. RSI R1 Task 2: supersede and retract may also name a SUSPENDED head; suspend (broker-rule only) names a current
	 *  head with a reason; reinstate (owner only) names a suspended head; both repeat the head's content. An owner entry carries the draft id and the passkey assertion it was confirmed with; a Claude Code entry carries
	 *  neither. Throws a MemoryError on bad input. Task 2 fix round 1 (I2): split out of append() so the broker can build and
	 *  check a write's audit record BEFORE anything is written (prepare / appendPrepared). */
	const build = (entries: MemoryEntry[], kind: MemoryKind, content: MemoryContent | null, meta: MemoryMeta): MemoryEntry => {
		if (kind !== "entry" && kind !== "supersede" && kind !== "retract" && kind !== "suspend" && kind !== "reinstate") throw new MemoryError(400, "kind must be entry, supersede, retract, suspend or reinstate");
		if (meta?.author !== "owner" && meta?.author !== "claude-code" && meta?.author !== "broker-rule") throw new MemoryError(400, "author must be owner, claude-code or broker-rule");
		// RSI R1 Task 2 (the same pairing load() re-checks): only the broker's rule suspends and it does nothing else; only the
		// owner reinstates (a draft confirmed with Touch ID). Claude Code's admin token can write neither.
		if ((kind === "suspend") !== (meta.author === "broker-rule")) throw new MemoryError(400, "only the broker's rule (broker-rule) writes a suspend, and it writes nothing else");
		if (kind === "reinstate" && meta.author !== "owner") throw new MemoryError(400, "only the owner reinstates an entry (a draft confirmed with Touch ID)");
		if (meta.author === "broker-rule" && (meta.assertion !== undefined || meta.draft !== undefined)) throw new MemoryError(400, "a broker-rule line carries no draft or assertion");
		if (meta.author === "owner") {
			if (typeof meta.draft !== "string" || !/^d[1-9]\d*$/.test(meta.draft)) throw new MemoryError(400, "an owner entry needs the draft id it was confirmed from");
			const aw = assertionWhy(meta.assertion);
			if (aw) throw new MemoryError(400, `an owner entry needs the passkey assertion it was confirmed with: ${aw}`);
		}
		if (meta.author === "claude-code" && (meta.assertion !== undefined || meta.draft !== undefined)) throw new MemoryError(400, "a Claude Code entry carries no draft or assertion");
		const folded = foldHeads(entries);
		/** RSI R1 Task 2: the chain heads a target may name, by state (a suspended head is not current but stays a head). */
		const heads = [...folded.values()].filter((x) => x.head).map((x) => ({ e: x.head!, suspended: x.suspended }));
		let body: MemoryContent;
		let target: string | undefined, reason: string | undefined;
		if (kind === "entry") {
			if (meta.target !== undefined || meta.reason !== undefined) throw new MemoryError(400, "a new entry has no target or reason");
			body = check(content);
		} else {
			// Supersede and retract: a head that is current OR suspended (design, Resolved item 1). Suspend: a current head only (a
			// suspended one is 409). Reinstate: a suspended head only (a current one is 409).
			const h = heads.find((x) => x.e.id === meta.target);
			const fits = !!h && (kind === "suspend" ? !h.suspended : kind === "reinstate" ? h.suspended : true);
			if (!fits) {
				const status = entries.some((e) => e.id === meta.target) ? 409 : 404;
				throw new MemoryError(status, `${String(meta.target)} is not a ${kind === "reinstate" ? "suspended" : "current"} entry`);
			}
			const t = h!.e;
			// Final review I1 (controller's ruling): Claude Code (the Mac-only admin token) supersedes or retracts only entries
			// it wrote itself. An entry the owner confirmed with Touch ID changes only by the owner's Touch ID: Claude Code files
			// a draft for the owner instead (addDraft takes any current target). Checked here, in build, so no batch or route
			// can get round it; nothing is written.
			if (meta.author === "claude-code" && t.author === "owner") {
				throw new MemoryError(409, `${t.id} was confirmed by the owner: file a draft for the owner instead`, "owner_entry");
			}
			// RSI R1 Task 2, controller's ruling T2b: a SUSPENDED head is superseded only by the owner (a draft confirmed with Touch
			// ID): a Claude Code supersede would lift the suspension without the owner. Claude Code may still retract its own
			// suspended entry (a step back). Refused 409 with the machine reason "suspended"; nothing is written.
			if (kind === "supersede" && meta.author === "claude-code" && h!.suspended) {
				throw new MemoryError(409, `${t.id} is suspended: file a draft for the owner instead`, "suspended");
			}
			target = t.id;
			if (kind === "supersede") {
				body = check(content);
				if (meta.reason !== undefined) reason = text(meta.reason, "reason", REASON_MAX);
			} else {
				// Retract, suspend and reinstate repeat the head's content (so every line has one shape and says what it names).
				if (content !== null && content !== undefined) throw new MemoryError(400, `a ${kind} carries no content`);
				// A retract and a suspend need a reason (a suspend's is the broker's fixed text); a reinstate may give one.
				reason = kind === "reinstate" && meta.reason === undefined ? undefined : text(meta.reason, "reason", REASON_MAX, { required: kind !== "reinstate" });
				body = { match: t.match, title: t.title, cause: t.cause, fix: t.fix, plans: t.plans, refs: t.refs };
			}
		}
		const prev = entries.length ? entries[entries.length - 1].hash : ZERO_HASH;
		const e: Omit<MemoryEntry, "hash"> = {
			id: `m${entries.length + 1}`, kind,
			...(target !== undefined ? { target } : {}), ...(reason ? { reason } : {}),
			...body, author: meta.author, at: deps.now().toISOString(),
			...(meta.draft !== undefined ? { draft: meta.draft } : {}),
			...(meta.assertion !== undefined ? { assertion: JSON.parse(JSON.stringify(meta.assertion)) } : {}),
			prev,
		};
		return { ...e, hash: entryHash(e) };
	};

	/** The lines a batch of appends WOULD write, in order, each built on the ones before it (a later item may supersede an
	 *  earlier one). Nothing is written. Throws a MemoryError (400/404/409 bad input; 500 a broken file). */
	const prepare = (items: { kind: MemoryKind; content: MemoryContent | null; meta: MemoryMeta }[]): MemoryEntry[] => {
		let es = entriesOrThrow();
		const out: MemoryEntry[] = [];
		for (const it of items) { const e = build(es, it.kind, it.content, it.meta); es = [...es, e]; out.push(e); }
		return out;
	};
	/** The entries file's size in bytes (0 when it does not exist yet). */
	const entriesSize = (): number => { try { return statSync(entriesFile).size; } catch { return 0; } };
	/** Write lines made by prepare(): refused (409, nothing written) unless they still follow the file's last line exactly
	 *  (ids, prev links, hashes). Lines are written one by one; if any write fails, the file is cut back to its size before
	 *  this call and the error is thrown. Returns that size (the caller may cut back to it again: truncateTo). */
	const appendPrepared = (lines: MemoryEntry[]): { before: number } => {
		const es = entriesOrThrow();
		let prev = es.length ? es[es.length - 1].hash : ZERO_HASH;
		for (let i = 0; i < lines.length; i++) {
			const l = lines[i];
			if (l.id !== `m${es.length + 1 + i}` || l.prev !== prev || entryHash(l) !== l.hash) throw new MemoryError(409, "the memory changed since the write was prepared; nothing was written");
			prev = l.hash;
		}
		ensureDir(dir);
		const before = entriesSize();
		try { for (const l of lines) appendLine(entriesFile, l, io); }
		catch (e) { truncateBytes(before); throw e; }
		return { before };
	};
	/** Append one entry (prepare + appendPrepared). Throws a MemoryError on bad input or a broken file (nothing written then). */
	const append = (kind: MemoryKind, content: MemoryContent | null, meta: MemoryMeta): MemoryEntry => {
		const [e] = prepare([{ kind, content, meta }]);
		appendPrepared([e]);
		return e;
	};
	/** Cut the entries file back to `size` bytes (never grows it), fsync'd, mode 600 kept. */
	const truncateBytes = (size: number): void => {
		const fd = openSync(entriesFile, "r+");
		try { if (fstatSync(fd).size > size) { ftruncateSync(fd, size); fsyncSync(fd); } } finally { closeSync(fd); }
		chmodSync(entriesFile, 0o600);
	};
	/**
	 * Task 2 fix round 1 (I2): keep only the first `count` entry lines of entries.jsonl (the entries an audit memory record
	 * covers) and cut off the rest, fsync'd, by the same rule as audit.ts appendRecord for the chain. Used for (a) a write whose
	 * audit record failed after its entries were appended and (b) at broker start or before a write, entries a crash left
	 * between the two fsyncs. The cut lines were never acknowledged to their caller and the audit chain never held them, so
	 * cutting them loses no proof. Throws a MemoryError 500 when the file does not hold at least `count` good lines, or the
	 * result does not verify. Returns how many lines were cut.
	 */
	const truncateTo = (count: number): number => {
		if (!Number.isSafeInteger(count) || count < 0) throw new MemoryError(400, "count must be a whole number");
		if (!existsSync(entriesFile)) { if (count === 0) return 0; throw new MemoryError(500, "memory file is broken: entries.jsonl does not exist"); }
		const buf = readFileSync(entriesFile);
		let pos = 0, n = 0;
		while (n < count) {
			const nl = buf.indexOf(0x0a, pos);
			if (nl < 0) throw new MemoryError(500, `memory file is broken: it holds fewer than ${count} whole lines`);
			pos = nl + 1; n++;
		}
		let total = 0;
		for (let i = pos; i < buf.length; i++) if (buf[i] === 0x0a) total++;
		if (pos < buf.length && buf[buf.length - 1] !== 0x0a) total++;
		if (pos === buf.length) return 0;
		truncateBytes(pos);
		const v = load();
		if (v.why || v.entries.length !== count) throw new MemoryError(500, `memory file is broken after the cut: ${v.why ?? `${v.entries.length} entries`}`);
		return total;
	};
	/**
	 * Task 2 fix round 2 (N1): copy every byte after the first `count` whole lines into `uncovered-<stamp>.jsonl` in the memory
	 * folder (a new file, mode 600, fsync'd), BEFORE truncateTo cuts them, so nothing is ever lost. Returns the file's name.
	 * Throws a MemoryError 500 when the file holds fewer than `count` whole lines, or the side file exists or cannot be written.
	 */
	const setAsideTail = (count: number, stamp: string): string => {
		if (!/^[0-9A-Za-z-]{1,40}$/.test(stamp)) throw new MemoryError(400, "bad stamp");
		const buf = readFileSync(entriesFile);
		let pos = 0;
		for (let n = 0; n < count; n++) {
			const nl = buf.indexOf(0x0a, pos);
			if (nl < 0) throw new MemoryError(500, `memory file is broken: it holds fewer than ${count} whole lines`);
			pos = nl + 1;
		}
		const name = `uncovered-${stamp}.jsonl`;
		const fd = openSync(join(dir, name), "wx", 0o600);
		try {
			const tail = buf.subarray(pos);
			if (writeSync(fd, tail) !== tail.length) throw new MemoryError(500, "short write of the set-aside file");
			fsyncSync(fd);
		} finally { closeSync(fd); }
		chmodSync(join(dir, name), 0o600);
		return name;
	};
	/** Task 2 fix round 1 (I2): the reads (current, history, matching, search, and a draft's target) see only the first `n`
	 *  entries, those an audit memory record covers; null lifts the limit. Writes always build on the whole file. */
	let readLimit: number | null = null;
	const serveUpTo = (n: number | null): void => { readLimit = n === null ? null : Math.max(0, Math.floor(n)); };
	/** Task 3 fix round 2 (re-review N1): HELD BACK while the broker does not know which entries the audit trail covers (a torn or
	 *  unreadable chain, an uncovered tail not cut: broker.ts memoryRepair's withhold and broken verdicts; and from creation until
	 *  the first repair, broker.ts memoryStoreAt). Held, reads serve at most the first serveUpTo entries (0 when none was set),
	 *  drafts are never reconciled from entries, and a draft cannot be dismissed or expired by hand (409 MEMORY_WITHHELD): an
	 *  uncovered owner entry may be cut aside later, and its draft must stay open and confirmable. A plain store (no broker, the
	 *  store's own self-test) is never held. */
	let held = false;
	/** Fix round 3 (re-review N7): the hold's start, kept in `held-since.json` (mode 600) so a hold that spans a broker restart
	 *  keeps its true start. Written when a hold begins (unless one is already recorded), removed on release. */
	const heldFile = join(dir, "held-since.json");
	const heldSince = (): number | null => {
		try { const t = Date.parse(JSON.parse(readFileSync(heldFile, "utf8"))?.at); return Number.isFinite(t) ? t : null; } catch { return null; }
	};
	/** On release: every OPEN draft whose expiry fell inside the hold gets back the lifetime it had left when the hold began, but at
	 *  least DRAFT_EXTEND_MIN_MS from now (an `extend` line each; one note naming how many). Drafts already past expiry when the
	 *  hold began are not extended (the next free read expires them). Never throws: a failure leaves them to expire as usual. */
	const release = (): void => {
		try {
			const start = heldSince();
			if (start !== null) {
				const now = deps.now().getTime();
				let n = 0;
				for (const d of loadDrafts()) {
					const exp = Date.parse(d.expires);
					if (d.status !== "open" || !(exp > start && exp <= now)) continue;
					const until = new Date(now + Math.max(exp - start, DRAFT_EXTEND_MIN_MS)).toISOString();
					ensureDir(dir);
					appendLine(draftsFile, { extend: d.id, expires: until, at: new Date(now).toISOString() }, io);
					n++;
				}
				if (n) deps.note?.(`Memory drafts extended** (broker): ${n} draft${n === 1 ? "" : "s"} whose expiry passed while memory was held back got ${n === 1 ? "its" : "their"} remaining lifetime back (at least 24 h).`);
			}
		} catch { /* the drafts expire as usual */ }
		try { rmSync(heldFile, { force: true }); } catch { /* removed at the next release */ }
	};
	const withhold = (on: boolean): void => {
		if (on && !held) {
			held = true;
			try { if (heldSince() === null) { ensureDir(dir); writeFileSync(heldFile, `${JSON.stringify({ at: deps.now().toISOString() })}\n`, { mode: 0o600 }); } } catch { /* no start recorded: nothing is extended */ }
		} else if (!on && held) { held = false; release(); }
	};
	/** The verified entries as reads see them (limited by serveUpTo; held: at most serveUpTo, 0 by default). */
	const readEntries = (): MemoryEntry[] => { const es = entriesOrThrow(); const lim = held ? (readLimit ?? 0) : readLimit; return lim === null ? es : es.slice(0, lim); };
	/** Every verified line of the file, ignoring serveUpTo (the audit verifier's reader: it must see uncovered lines). */
	const allEntries = (): MemoryEntry[] => entriesOrThrow();

	const current = (): MemoryEntry[] => currentOf(readEntries());
	/** RSI R1 Task 2: the suspended heads (covered entries only, as current()): never served to triage, kept for the owner's page
	 *  (a reinstate, retract or supersede draft shows the head it names) and the trial queue. */
	const suspended = (): MemoryEntry[] => suspendedOf(readEntries());

	/** Every line of the chain that `id` belongs to (any member id), oldest first; empty for an unknown id. */
	const history = (id: string): MemoryEntry[] => {
		const entries = readEntries();
		const rootOf = new Map<string, string>();
		for (const e of entries) rootOf.set(e.id, e.kind === "entry" ? e.id : rootOf.get(e.target!)!);
		const root = rootOf.get(id);
		return root ? entries.filter((e) => rootOf.get(e.id) === root) : [];
	};

	/** Current entries that fit the alerts being triaged, at most min(max, 5): fingerprint-exact matches first, then duty +
	 *  pattern matches (an entry with a subject only fits an alert of that subject; subject-specific ones rank before
	 *  general ones); newest first inside each rank. The subject narrows pattern matches only: a fingerprint already
	 *  includes the subject. Never acts on anything: the caller only shows the result. */
	const matching = (alerts: MemoryAlert[], max = MATCH_MAX): MemoryEntry[] => {
		const cap = Math.max(0, Math.min(Number.isFinite(max) ? Math.floor(max) : MATCH_MAX, MATCH_MAX));
		const as = (Array.isArray(alerts) ? alerts : []).slice(0, MATCH_ALERTS_MAX).filter(isObj).map((a) => ({
			// The alert text goes through the same cleaner as the stored pattern, white space folded, so a tab or a zero-width
			// character in an alert cannot stop a pattern that reads the same from fitting.
			duty: String(a.duty ?? "").toLowerCase(), text: cleanText(String(a.text ?? "").slice(0, MATCH_TEXT_MAX), false).replace(/ {2,}/g, " "),
			fingerprint: String(a.fingerprint ?? ""),
			subject: a.subject === undefined ? undefined : String(a.subject).toLowerCase(),
		}));
		const fps = new Set(as.map((a) => a.fingerprint));
		const ranked: { e: MemoryEntry; rank: number }[] = [];
		for (const e of current()) {
			const m = e.match;
			if (m.fingerprints?.some((f) => fps.has(f))) { ranked.push({ e, rank: 0 }); continue; }
			if (m.duty === undefined || m.pattern === undefined) continue;
			const subj = m.subject?.toLowerCase();
			if (as.some((a) => a.duty === m.duty && (subj === undefined || a.subject === subj) && globMatch(m.pattern!, a.text))) {
				ranked.push({ e, rank: subj === undefined ? 2 : 1 });
			}
		}
		ranked.sort((a, b) => a.rank - b.rank || idNum(b.e.id) - idNum(a.e.id));
		return ranked.slice(0, cap).map((r) => r.e);
	};

	/** Current entries only, every given filter applied (text: case-insensitive substring of title, cause, fix, pattern,
	 *  subject or a ref; duty: exact; fingerprint: one of the entry's). No filter lists them all. */
	const search = (q: { text?: string; duty?: string; fingerprint?: string } = {}): MemoryEntry[] => searchEntries(current(), q);

	/** The entries file checked line by line: ok, or the first fault; count = the good entries (before the fault). */
	const verifyFile = (): { ok: boolean; why?: string; count: number } => {
		const { entries, why } = load();
		return why ? { ok: false, why, count: entries.length } : { ok: true, count: entries.length };
	};

	// ---- drafts ------------------------------------------------------------------------------------------------------

	/** Every draft ever filed with its folded status. A bad drafts file fails closed like the entries file. */
	const loadDrafts = (): MemoryDraft[] => {
		const { lines, torn } = readLines(draftsFile);
		if (torn) throw new MemoryError(500, `drafts file is broken: ${torn}`);
		const byId = new Map<string, MemoryDraft>();
		for (let i = 0; i < lines.length; i++) {
			const l = lines[i];
			if (typeof l.extend === "string") {
				// Fix round 3 (re-review N7): a release's extension of an OPEN draft's expiry; a later time only. Anything else is ignored.
				const d = byId.get(l.extend);
				if (!d) throw new MemoryError(500, `drafts file is broken: line ${i + 1} extends an unknown draft`);
				if (d.status === "open" && isStr(l.expires) && Date.parse(l.expires) > Date.parse(d.expires)) d.expires = l.expires;
			} else if (typeof l.set === "string") {
				const d = byId.get(l.set);
				if (!d) throw new MemoryError(500, `drafts file is broken: line ${i + 1} sets an unknown draft`);
				// Only open -> confirmed | dismissed | expired is a real move. Anything else (a hand edit reopening a dismissed
				// draft, an unknown status, a second move) makes the draft read as expired: it can then never be confirmed.
				// Task 3 fix round 1 (review I2): expired -> confirmed is real too: a draft whose entry was written while an expiry line
				// slipped in (the owner's assertion was verified while it was open) is reconciled to confirmed.
				const ok = (d.status === "open" && (l.status === "confirmed" || l.status === "dismissed" || l.status === "expired")) || (d.status === "expired" && l.status === "confirmed");
				d.status = ok ? (l.status as DraftStatus) : "expired";
			} else {
				if (typeof l.id !== "string" || !/^d[1-9]\d*$/.test(l.id) || byId.has(l.id)) throw new MemoryError(500, `drafts file is broken: line ${i + 1} is not a new draft`);
				// Task 3: evidence, when present, must be { alerts: text[], plans: text[] } (a hand edit of another shape fails closed).
				const ev = l.evidence;
				const evBad = ev !== undefined && !(isObj(ev) && strList(ev.alerts) && strList(ev.plans));
				// RSI R1 Task 2: a draft's kind is one a draft may have (a hand-written suspend draft fails closed).
				const shape = evBad ? "bad evidence" : !DRAFT_KINDS.includes(l.kind as MemoryKind) ? "unknown kind" : entryShapeWhy({ ...l, author: "claude-code", draft: undefined, assertion: undefined });
				if (shape || !isStr(l.expires) || !Number.isFinite(Date.parse(l.expires))) throw new MemoryError(500, `drafts file is broken: line ${i + 1} (${l.id}) is not a draft (${shape ?? "bad expiry"})`);
				// A draft line is written open; one stored with any other status was edited by hand and reads as expired.
				byId.set(l.id, { ...(l as unknown as MemoryDraft), status: l.status === "open" ? "open" : "expired" });
			}
		}
		return [...byId.values()];
	};
	/** Task 3 fix round 1 (review I2): the draft ids an OWNER entry carries, from the COVERED entries only. Fix round 2 (re-review
	 *  N1, N5): null ("not known") while the store is held back or the entries file cannot be read: then nothing is reconciled and
	 *  dismissing is refused, never decided from an uncovered or unreadable file. */
	const ownedDraftIds = (): Set<string> | null => {
		if (held) return null;
		try { return new Set(readEntries().filter((e) => e.author === "owner" && typeof e.draft === "string").map((e) => e.draft as string)); } catch { return null; }
	};
	/** The drafts after (1) marking confirmed every draft an owner entry already came from but whose status line is missing (a
	 *  confirm whose status write failed, or an expiry written between its check and its write): the entry is the truth; one
	 *  status line each, once, and one note; then (2) marking every open one past its expiry as expired (written, so the change is
	 *  recorded once). `reconcile` false skips (1) (setDraft's own read: it writes the confirmed line itself). */
	const draftsNow = (reconcile = true): MemoryDraft[] => {
		const ds = loadDrafts();
		const now = deps.now();
		const owned = reconcile ? ownedDraftIds() : null;
		if (owned) {
			const fixed: string[] = [];
			for (const d of ds) {
				if (owned.has(d.id) && (d.status === "open" || d.status === "expired")) {
					ensureDir(dir);
					appendLine(draftsFile, { set: d.id, status: "confirmed", at: now.toISOString() }, io);
					d.status = "confirmed"; fixed.push(d.id);
				}
			}
			if (fixed.length) deps.note?.(`Memory drafts reconciled** (broker): ${fixed.join(", ")} marked confirmed: an owner entry already carries ${fixed.length === 1 ? "its id" : "their ids"} (its status line was missing).`);
		}
		// Fix round 3 (re-review N7): no draft expires by the clock while memory is held back (its confirm may be waiting on the
		// hold); the lifetime lost inside the hold is given back on release.
		for (const d of held ? [] : ds) {
			if (d.status === "open" && Date.parse(d.expires) <= now.getTime()) {
				ensureDir(dir);
				appendLine(draftsFile, { set: d.id, status: "expired", at: now.toISOString() }, io);
				d.status = "expired";
			}
		}
		return ds;
	};

	/** File a draft for the owner's Touch ID (Task 3). opts.kind supersede or retract names a CURRENT entry as target
	 *  (a retract draft needs a reason; its content repeats the target's, and `c` may be null). Refused with 409 when 20
	 *  drafts are open or another open draft has one of the same fingerprints; 400 on bad input. Never reaches triage. */
	/** Task 3: a draft's evidence cleaned and checked (400 over the limits), or undefined when none was given. */
	const evidenceOf = (v: unknown): DraftEvidence | undefined => {
		if (v === undefined || v === null) return undefined;
		if (!isObj(v)) throw new MemoryError(400, "evidence must be an object { alerts, plans }");
		const alerts = list(v.alerts, "evidence.alerts", EVIDENCE_ALERTS_MAX).map((a) => text(a, "an evidence alert", EVIDENCE_ALERT_MAX, { required: true }));
		const plans: string[] = [];
		for (const p of list(v.plans, "evidence.plans", EVIDENCE_PLANS_MAX)) {
			if (typeof p !== "string" || !PLAN_RE.test(p)) throw new MemoryError(400, "an evidence plan id must look like p-<10 to 40 lower-case letters or digits>");
			if (!plans.includes(p)) plans.push(p);
		}
		return { alerts, plans };
	};
	const addDraft = (c: MemoryContent | null, source: DraftSource, opts: { kind?: MemoryKind; target?: string; reason?: string; evidence?: unknown } = {}): MemoryDraft => {
		const kind = opts.kind ?? "entry";
		// RSI R1 Task 2: a draft may also be a reinstate (of a suspended head); never a suspend (only the broker's rule writes one).
		if (!DRAFT_KINDS.includes(kind)) throw new MemoryError(400, "kind must be entry, supersede, retract or reinstate");
		if (!isObj(source) || !DRAFT_BY.includes(source.by)) throw new MemoryError(400, "source.by must be triage, claude-code, explain, trial, historian or lab");
		const conversation = text(source.conversation, "source.conversation", CONVERSATION_MAX, { required: true });
		// Explain this (roadmap 3.6, Ruling M): "explain" belongs to the owner's explanation conversations only, and those
		// conversations never file as triage, so the page's "from an explanation" label cannot be claimed or dodged.
		const isExplainConv = EXPLAIN_CONV_RE.test(conversation);
		if (source.by === "explain" && !isExplainConv) throw new MemoryError(400, "source.by explain needs an explain-<10 hex> conversation");
		if (source.by === "triage" && isExplainConv) throw new MemoryError(400, "an explain-<10 hex> conversation cannot file as triage");
		// RSI R1 Task 2: the broker's own filers (trial, historian, lab) never name an explanation conversation either.
		if ((source.by === "trial" || source.by === "historian" || source.by === "lab") && isExplainConv) throw new MemoryError(400, `an explain-<10 hex> conversation cannot file as ${source.by}`);
		if (source.submission !== undefined && !(Number.isSafeInteger(source.submission) && source.submission >= 0)) throw new MemoryError(400, "source.submission must be a whole number");
		let body: MemoryContent;
		let target: string | undefined, reason: string | undefined;
		if (kind === "entry") {
			if (opts.target !== undefined) throw new MemoryError(400, "a new entry draft has no target");
			body = check(c);
		} else {
			// RSI R1 Task 2: supersede and retract drafts may name a current or a suspended head; a reinstate draft a suspended one
			// only (a current or retracted entry 409, an unknown id 404). Read from the COVERED entries, as current() is.
			const es = readEntries();
			const cur = currentOf(es), sus = suspendedOf(es);
			const t = (kind === "reinstate" ? sus : [...cur, ...sus]).find((e) => e.id === opts.target);
			if (!t) {
				if (kind === "reinstate" && es.some((e) => e.id === opts.target)) throw new MemoryError(409, `${String(opts.target)} is not a suspended entry`);
				throw new MemoryError(404, `${String(opts.target)} is not a current entry`);
			}
			target = t.id;
			if (kind === "retract" || kind === "reinstate") {
				if (kind === "reinstate" && c !== null && c !== undefined) throw new MemoryError(400, "a reinstate draft carries no content (it repeats the suspended entry)");
				reason = kind === "reinstate" && opts.reason === undefined ? undefined : text(opts.reason, "reason", REASON_MAX, { required: kind === "retract" });
				body = { match: t.match, title: t.title, cause: t.cause, fix: t.fix, plans: t.plans, refs: t.refs };
			} else {
				body = check(c);
				if (opts.reason !== undefined) reason = text(opts.reason, "reason", REASON_MAX);
			}
		}
		const evidence = evidenceOf(opts.evidence);
		const ds = draftsNow();
		const open = ds.filter((d) => d.status === "open");
		if (open.length >= DRAFTS_OPEN_MAX) throw new MemoryError(409, `${open.length} drafts are already open (at most ${DRAFTS_OPEN_MAX})`, "open_limit");
		// Task 3 (controller's ruling): ONE open supersede draft per target, whoever filed it.
		if (kind === "supersede" && open.some((d) => d.kind === "supersede" && d.target === target)) throw new MemoryError(409, `a supersede draft for ${target} is already open`, "target_open");
		// RSI R1 Task 2: and ONE open reinstate draft per suspended head.
		if (kind === "reinstate" && open.some((d) => d.kind === "reinstate" && d.target === target)) throw new MemoryError(409, `a reinstate draft for ${target} is already open`, "target_open");
		// Ruling T2a: the broker files a retract AND a reinstate draft for a suspended head (the owner chooses one); a reinstate
		// draft and another draft naming the SAME target do not clash on the fingerprint (it is the same entry's). Every other
		// pair is judged as before (a retract and a supersede of one target still clash when they share a fingerprint).
		const exempt = (d: MemoryDraft) => target !== undefined && d.target === target && (d.kind === "reinstate") !== (kind === "reinstate");
		const clash = open.find((d) => !exempt(d) && d.match.fingerprints?.some((f) => body.match.fingerprints?.includes(f)));
		if (clash) throw new MemoryError(409, `draft ${clash.id} is already open for this fingerprint`, "fingerprint_open");
		const now = deps.now();
		const next = ds.reduce((n, d) => Math.max(n, idNum(d.id)), 0) + 1;
		const d: MemoryDraft = {
			id: `d${next}`, kind, ...(target !== undefined ? { target } : {}), ...(reason ? { reason } : {}), ...body,
			at: now.toISOString(), expires: new Date(now.getTime() + DRAFT_TTL_MS).toISOString(),
			source: { conversation, ...(source.submission !== undefined ? { submission: source.submission } : {}), by: source.by },
			status: "open", ...(evidence ? { evidence } : {}),
		};
		ensureDir(dir);
		appendLine(draftsFile, d, io);
		return d;
	};

	/** Open drafts, oldest first, after expiring the old ones. */
	const openDrafts = (): MemoryDraft[] => draftsNow().filter((d) => d.status === "open");
	/** Every draft with its status (expired ones marked first). */
	const drafts = (): MemoryDraft[] => draftsNow();
	/** One draft by id (expired ones marked first), or undefined. */
	const getDraft = (id: string): MemoryDraft | undefined => draftsNow().find((d) => d.id === id);

	/** Move an OPEN draft to confirmed, dismissed or expired (a draft never comes back to open, nor leaves a final status):
	 *  404 for an unknown id, 409 for one that is not open (an expired one included). Task 3 fix round 1 (review I2): a draft an
	 *  owner entry already came from is never dismissed or expired (409 "already confirmed into an entry"), and may still be
	 *  confirmed when it expired between its confirm's check and its status line. */
	const setDraft = (id: string, status: "confirmed" | "dismissed" | "expired"): MemoryDraft => {
		if (status !== "confirmed" && status !== "dismissed" && status !== "expired") throw new MemoryError(400, "status must be confirmed, dismissed or expired");
		const d = draftsNow(false).find((x) => x.id === id);
		if (!d) throw new MemoryError(404, `no draft ${String(id)}`);
		const ownedSet = ownedDraftIds();
		// Fix round 2 (re-review N1, N5): while it is not known which drafts an owner entry came from, nothing is dismissed.
		if (status !== "confirmed" && ownedSet === null) throw new MemoryError(409, MEMORY_WITHHELD);
		const owned = ownedSet?.has(id) ?? false;
		if (status !== "confirmed" && owned) throw new MemoryError(409, `draft ${id} was already confirmed into an entry`);
		if (d.status !== "open" && !(status === "confirmed" && owned && d.status === "expired")) throw new MemoryError(409, `draft ${id} is ${d.status}, not open`);
		ensureDir(dir);
		appendLine(draftsFile, { set: id, status, at: deps.now().toISOString() }, io);
		d.status = status;
		return d;
	};

	return { validate, append, prepare, appendPrepared, truncateTo, setAsideTail, entriesSize, serveUpTo, withhold, isHeld: () => held, ownedDraftIds, heldFile, allEntries, current, suspended, history, matching, search, verifyFile, addDraft, openDrafts, drafts, getDraft, setDraft, entriesFile, draftsFile };
}
