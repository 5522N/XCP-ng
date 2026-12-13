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
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "./canonical.ts";

// ---- types ------------------------------------------------------------------------------------------------------------

export type MemoryMatch = { fingerprints?: string[]; duty?: string; pattern?: string; subject?: string };
export type MemoryContent = { match: MemoryMatch; title: string; cause: string; fix: string; plans: string[]; refs: string[] };
export type MemoryKind = "entry" | "supersede" | "retract";
export type MemoryAuthor = "owner" | "claude-code";
export type MemoryEntry = MemoryContent & {
	id: string; kind: MemoryKind; target?: string; reason?: string; author: MemoryAuthor; at: string; draft?: string;
	assertion?: object; prev: string; hash: string;
};
export type DraftSource = { conversation: string; submission?: number; by: "triage" | "claude-code" };
export type DraftStatus = "open" | "confirmed" | "dismissed" | "expired";
export type MemoryDraft = MemoryContent & {
	id: string; kind: MemoryKind; target?: string; reason?: string; at: string; expires: string; source: DraftSource; status: DraftStatus;
};
export type MemoryAlert = { duty: string; text: string; fingerprint: string; subject?: string };
export type MemoryDeps = { now(): Date; scrub(t: string): string; planExists(id: string): boolean };
export type Validated = { ok: true; content: MemoryContent } | { ok: false; why: string };

/** An error with the HTTP status a route should answer (400 bad input, 404 unknown id, 409 limit or state, 500 broken file). */
export class MemoryError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; this.name = "MemoryError"; }
}

// ---- limits (Global Constraints) --------------------------------------------------------------------------------------

export const ZERO_HASH = "0".repeat(64);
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
export const REASON_MAX = 300;
export const CONVERSATION_MAX = 64;
export const DRAFTS_OPEN_MAX = 20;
export const DRAFT_TTL_MS = 14 * 24 * 3600_000;
/** The triage context section lists at most this many entries; matching() never returns more. */
export const MATCH_MAX = 5;
/** Bounds on what matching() reads, so a flood of alerts cannot make it slow (the context is cut long before this). */
export const MATCH_ALERTS_MAX = 200;
export const MATCH_TEXT_MAX = 4000;

// ---- text ------------------------------------------------------------------------------------------------------------

// C0 and C1 controls except tab and line feed (handled per field), DEL, the bidi embeddings, overrides and isolates, the
// Arabic letter mark, and invisible zero-width characters and the BOM: none belongs in a note the owner reads, and the bidi
// ones can make text read differently from what is stored.
const STRIP_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** Clean one text field: line ends folded to \n (and \u2028/\u2029 too), tabs to a space, then every control, bidi and
 *  zero-width character removed. Multi-line keeps \n (trailing spaces on a line dropped); single-line turns any line end into
 *  a space. Markup is NOT stripped or escaped: `<b>` stays as the four characters, and every surface renders it as text. */
export function cleanText(t: string, multiLine: boolean): string {
	let s = String(t).replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(STRIP_RE, "");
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

/** SHA-256 hex of an entry line without its hash. */
export function entryHash(e: Omit<MemoryEntry, "hash"> | MemoryEntry): string {
	const { hash: _h, ...rest } = e as MemoryEntry;
	return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const idNum = (id: string) => Number(id.slice(1));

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
			match.duty = m.duty;
		}
		if (m.pattern !== undefined) {
			if (match.duty === undefined) throw new MemoryError(400, "match.pattern needs match.duty");
			const p = text(m.pattern, "match.pattern", PATTERN_MAX, { required: true });
			if (p.replace(/\*/g, "").length < PATTERN_MIN_LITERAL) throw new MemoryError(400, `match.pattern needs at least ${PATTERN_MIN_LITERAL} characters besides *`);
			match.pattern = p;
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
			// No URLs: a ref is a short pointer (a LOG.md date-time, a commit hash), never a link anyone follows.
			if (/[a-z][a-z0-9+.-]*:\/\/|\b(?:https?|ftps?|file|data|javascript|mailto):|\bwww\./i.test(s)) throw new MemoryError(400, "a ref may not be a URL");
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
		let prev = ZERO_HASH;
		for (let i = 0; i < lines.length; i++) {
			const e = lines[i] as unknown as MemoryEntry;
			const where = `line ${i + 1}`;
			if (e.id !== `m${i + 1}`) return { entries, why: `${where}: id ${String(e.id)} out of order (expected m${i + 1})` };
			if (e.prev !== prev) return { entries, why: `${where} (${e.id}): broken hash link (prev does not match the line before)` };
			if (typeof e.hash !== "string" || entryHash(e) !== e.hash) return { entries, why: `${where} (${e.id}): hash does not match its content (edited by hand?)` };
			if (e.kind !== "entry" && e.kind !== "supersede" && e.kind !== "retract") return { entries, why: `${where} (${e.id}): unknown kind` };
			if (e.author !== "owner" && e.author !== "claude-code") return { entries, why: `${where} (${e.id}): unknown author` };
			if (e.kind === "entry") {
				heads.set(e.id, e.id); rootOf.set(e.id, e.id);
			} else {
				const root = typeof e.target === "string" ? rootOf.get(e.target) : undefined;
				if (!root || heads.get(root) !== e.target) return { entries, why: `${where} (${e.id}): target ${String(e.target)} is not a current entry` };
				rootOf.set(e.id, root);
				if (e.kind === "supersede") heads.set(root, e.id); else heads.delete(root);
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
	/** The current view: the latest line of each chain that is not retracted, in id order of those heads. */
	const currentOf = (entries: MemoryEntry[]): MemoryEntry[] => {
		const head = new Map<string, MemoryEntry | null>(); // root -> head (null = retracted)
		const rootOf = new Map<string, string>();
		for (const e of entries) {
			const root = e.kind === "entry" ? e.id : rootOf.get(e.target!)!;
			rootOf.set(e.id, root);
			head.set(root, e.kind === "retract" ? null : e);
		}
		return [...head.values()].filter((e): e is MemoryEntry => !!e).sort((a, b) => idNum(a.id) - idNum(b.id));
	};

	/** Append one entry. kind entry needs content; supersede needs content and a target that is a CURRENT entry; retract needs
	 *  a current target and a reason, and repeats the target's content. An owner entry carries the draft id and the passkey
	 *  assertion it was confirmed with; a Claude Code entry carries neither. Throws a MemoryError on bad input or a broken
	 *  file (nothing is written then). */
	const append = (kind: MemoryKind, content: MemoryContent | null, meta: { author: MemoryAuthor; target?: string; reason?: string; draft?: string; assertion?: object }): MemoryEntry => {
		if (kind !== "entry" && kind !== "supersede" && kind !== "retract") throw new MemoryError(400, "kind must be entry, supersede or retract");
		if (meta?.author !== "owner" && meta?.author !== "claude-code") throw new MemoryError(400, "author must be owner or claude-code");
		if (meta.author === "owner" && (typeof meta.draft !== "string" || !/^d[1-9]\d*$/.test(meta.draft) || !isObj(meta.assertion))) {
			throw new MemoryError(400, "an owner entry needs the draft id and the passkey assertion it was confirmed with");
		}
		if (meta.author === "claude-code" && (meta.assertion !== undefined || meta.draft !== undefined)) throw new MemoryError(400, "a Claude Code entry carries no draft or assertion");
		const entries = entriesOrThrow();
		const current = currentOf(entries);
		let body: MemoryContent;
		let target: string | undefined, reason: string | undefined;
		if (kind === "entry") {
			if (meta.target !== undefined || meta.reason !== undefined) throw new MemoryError(400, "a new entry has no target or reason");
			body = check(content);
		} else {
			const t = current.find((e) => e.id === meta.target);
			if (!t) throw new MemoryError(entries.some((e) => e.id === meta.target) ? 409 : 404, `${String(meta.target)} is not a current entry`);
			target = t.id;
			if (kind === "supersede") {
				body = check(content);
				if (meta.reason !== undefined) reason = text(meta.reason, "reason", REASON_MAX);
			} else {
				if (content !== null && content !== undefined) throw new MemoryError(400, "a retract carries no content");
				reason = text(meta.reason, "reason", REASON_MAX, { required: true });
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
		const full: MemoryEntry = { ...e, hash: entryHash(e) };
		ensureDir(dir);
		appendLine(entriesFile, full, io);
		return full;
	};

	const current = (): MemoryEntry[] => currentOf(entriesOrThrow());

	/** Every line of the chain that `id` belongs to (any member id), oldest first; empty for an unknown id. */
	const history = (id: string): MemoryEntry[] => {
		const entries = entriesOrThrow();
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
			duty: String(a.duty ?? ""), text: String(a.text ?? "").slice(0, MATCH_TEXT_MAX), fingerprint: String(a.fingerprint ?? ""),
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
	const search = (q: { text?: string; duty?: string; fingerprint?: string } = {}): MemoryEntry[] => {
		const t = typeof q.text === "string" && q.text.trim() ? q.text.trim().toLowerCase() : undefined;
		return current().filter((e) => {
			if (q.duty !== undefined && e.match.duty !== q.duty) return false;
			if (q.fingerprint !== undefined && !e.match.fingerprints?.includes(q.fingerprint)) return false;
			if (t !== undefined) {
				const hay = [e.title, e.cause, e.fix, e.match.pattern ?? "", e.match.subject ?? "", ...e.refs].join("\n").toLowerCase();
				if (!hay.includes(t)) return false;
			}
			return true;
		});
	};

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
			if (typeof l.set === "string") {
				const d = byId.get(l.set);
				if (!d || typeof l.status !== "string") throw new MemoryError(500, `drafts file is broken: line ${i + 1} sets an unknown draft or status`);
				d.status = l.status as DraftStatus;
			} else {
				if (typeof l.id !== "string" || !/^d[1-9]\d*$/.test(l.id) || byId.has(l.id)) throw new MemoryError(500, `drafts file is broken: line ${i + 1} is not a new draft`);
				byId.set(l.id, l as unknown as MemoryDraft);
			}
		}
		return [...byId.values()];
	};
	/** The drafts after marking every open one past its expiry as expired (written, so the change is recorded once). */
	const draftsNow = (): MemoryDraft[] => {
		const ds = loadDrafts();
		const now = deps.now();
		for (const d of ds) {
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
	const addDraft = (c: MemoryContent | null, source: DraftSource, opts: { kind?: MemoryKind; target?: string; reason?: string } = {}): MemoryDraft => {
		const kind = opts.kind ?? "entry";
		if (kind !== "entry" && kind !== "supersede" && kind !== "retract") throw new MemoryError(400, "kind must be entry, supersede or retract");
		if (!isObj(source) || (source.by !== "triage" && source.by !== "claude-code")) throw new MemoryError(400, "source.by must be triage or claude-code");
		const conversation = text(source.conversation, "source.conversation", CONVERSATION_MAX, { required: true });
		if (source.submission !== undefined && !(Number.isSafeInteger(source.submission) && source.submission >= 0)) throw new MemoryError(400, "source.submission must be a whole number");
		let body: MemoryContent;
		let target: string | undefined, reason: string | undefined;
		if (kind === "entry") {
			if (opts.target !== undefined) throw new MemoryError(400, "a new entry draft has no target");
			body = check(c);
		} else {
			const t = current().find((e) => e.id === opts.target);
			if (!t) throw new MemoryError(404, `${String(opts.target)} is not a current entry`);
			target = t.id;
			if (kind === "retract") {
				reason = text(opts.reason, "reason", REASON_MAX, { required: true });
				body = { match: t.match, title: t.title, cause: t.cause, fix: t.fix, plans: t.plans, refs: t.refs };
			} else {
				body = check(c);
				if (opts.reason !== undefined) reason = text(opts.reason, "reason", REASON_MAX);
			}
		}
		const ds = draftsNow();
		const open = ds.filter((d) => d.status === "open");
		if (open.length >= DRAFTS_OPEN_MAX) throw new MemoryError(409, `${open.length} drafts are already open (at most ${DRAFTS_OPEN_MAX})`);
		const clash = open.find((d) => d.match.fingerprints?.some((f) => body.match.fingerprints?.includes(f)));
		if (clash) throw new MemoryError(409, `draft ${clash.id} is already open for this fingerprint`);
		const now = deps.now();
		const next = ds.reduce((n, d) => Math.max(n, idNum(d.id)), 0) + 1;
		const d: MemoryDraft = {
			id: `d${next}`, kind, ...(target !== undefined ? { target } : {}), ...(reason ? { reason } : {}), ...body,
			at: now.toISOString(), expires: new Date(now.getTime() + DRAFT_TTL_MS).toISOString(),
			source: { conversation, ...(source.submission !== undefined ? { submission: source.submission } : {}), by: source.by },
			status: "open",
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
	 *  404 for an unknown id, 409 for one that is not open (an expired one included). */
	const setDraft = (id: string, status: "confirmed" | "dismissed" | "expired"): MemoryDraft => {
		if (status !== "confirmed" && status !== "dismissed" && status !== "expired") throw new MemoryError(400, "status must be confirmed, dismissed or expired");
		const d = draftsNow().find((x) => x.id === id);
		if (!d) throw new MemoryError(404, `no draft ${String(id)}`);
		if (d.status !== "open") throw new MemoryError(409, `draft ${id} is ${d.status}, not open`);
		ensureDir(dir);
		appendLine(draftsFile, { set: id, status, at: deps.now().toISOString() }, io);
		d.status = status;
		return d;
	};

	return { validate, append, current, history, matching, search, verifyFile, addDraft, openDrafts, drafts, getDraft, setDraft, entriesFile, draftsFile };
}
