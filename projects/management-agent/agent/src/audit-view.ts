// audit-view.ts: the agent's ONE reading of the broker's GET /v1/audit (roadmap 3.2, the signed, hash-chained audit trail;
// spec docs/superpowers/specs/2026-12-13-approval-ceremony-design.md, "Audit chain", rulings F-I). PURE: no clock (callers
// pass the window), no I/O, no model; importing it starts nothing. It imports NOTHING from broker/: the container holds only
// src/ and web/ (Dockerfile), so a broker import here would stop the agent at start. Only cli.ts (on the Mac) imports
// broker/audit.ts, for `cli.ts audit verify`.
//
// Who reads it: the MCP tool agent_audit (mcp.ts auditMcpView), the console's Audit tab (ui.ts consoleAudit, then
// web/audit.js), `cli.ts audit` (the console's view again: auditFacts is a fixed point) and the digest's wiring
// (digest-wire.ts auditDigestFacts, then digest.ts's audit section).
//
// The broker's shape (broker/audit.ts createAudit().view): { key, appending, note?, notes[], head: { seq, hash } | null, count,
// torn, records: [{ seq, at, plan, verb, digest, summary, outcome, exit, final_line, finished_at, late, approval: { via,
// origin?, passkey_id?, rule?, by? }, hash }] (newest first, at most 20, NO assertion blobs), verify?: { ok: true, head, counts,
// anchors } | { ok: false, seq, why, kind?, approval_failures? } } (verify only with ?verify=1). Since the final review (I2b)
// a failure says its kind: "integrity" (seq, prev, hash, broker signatures or anchors are broken; the walk stopped there) or,
// since the approval follow-up (F1), one of the two approval kinds, with hash links, broker signatures and anchors intact:
// "proof-failed" (some approvals are NOT proven: what a rewrite by someone holding the broker's audit key leaves) or
// "key-missing" (some cannot be checked: their passkey is no longer registered or retired). approval_failures { count,
// key_missing, proof_failed, first: [{ seq, why, kind }] }. The broker of the final review sent "approval" (no split): read as
// such. An older broker sends no kind: the failure then reads as before. F3: counts.retired (approvals proven only by a
// retired passkey) and retired_error (the retired passkey file could not be read).
//
// Text safety (AGENTS.md rule 4): the mapping is FIELD BY FIELD into fixed shapes. Numbers must be finite, times must parse,
// plan ids, verbs and outcomes must match their pattern, hashes are cut to their first 16 (head) or 8 (digest) hex. Free text
// (a plan's summary, which quotes agent-supplied arguments; a policy rule's text; the broker's notes and a verify failure's
// reason) is flattened to one line and cut. A record's final_line can carry guest text (the broker scrubbed and cut it): the
// console and the CLI show it as text, the MCP view gives its LENGTH only.
//
// Two facts an older light view does not carry (broker audit.ts view() kept only via, origin, passkey_id, rule, by); a newer
// broker sends them on the record's `approval` (or, in this module's own rows, on the row), and those are preferred:
//   * refused: an approval kept on a plan the broker refused at run time. When the broker sends a boolean `refused`, it is
//     used as given. Only when it is ABSENT is it inferred: the verifier allows `refused` only on a denied record, and
//     approvalOf() gives a plain denial `via: "none"`, so a DENIED record whose approval is passkey or policy is a refused one.
//   * rule_id: the policy path's id (sandbox-quota, window, containment, restore-rotation, autopilot), kept when it has that
//     shape; without it only the rule's text is shown.
//
// Roadmap 3.3, final review I3: incident memory records (outcome "memory", verb "memory", no plan). An owner's batch is a
// passkey approval (the owner's Touch ID on the broker page); a Claude Code write is approval via "claude-code" (the Mac-only
// admin token; the broker's signature is its proof), named "Claude Code (admin token)", never "unknown". The broker's light
// record carries `memory: { author, first, last, count }` (no entry text); each surface says "memory write m<first>-m<last>
// (N entries) by …". The verify counts gain memory, memory_owner and claude_code, and the broker says whether it compared
// entries.jsonl with the records (memory_file "checked" or "not checked").

/** The broker's words when it has no audit view to give (an answer of another shape): neutral, for every reader. */
export const UNAVAILABLE = "the broker could not give the audit trail now";
/** Where the owner approves (roadmap 3.2, the broker-served ceremony). Every surface links or names this; nothing here approves. */
export const BROKER_APPROVE = "http://localhost:8471/approve/";
/** The broker's passkey page (register, add, test). */
export const BROKER_PASSKEYS = "http://localhost:8471/approve/passkeys";
/** How many records the broker's light view returns (broker.ts: audit.view(20, …)). The digest's day count says "at least"
 *  when every one of them is inside its window. */
export const VIEW_RECORDS = 20;

/** How a plan was approved, as each surface names it. `refused`: an approval the broker refused to run on (nothing ran). */
/** RSI R1 Task 2: "broker-rule" is the broker's trial rule suspending a lesson (a memory record only). */
export type AuditVia = "passkey" | "policy" | "none" | "unproven" | "claude-code" | "broker-rule" | "unknown";
/** A memory record's facts (final review I3): who wrote it, the first and last entry id, how many entries. */
export type AuditMemory = { author: "owner" | "claude-code" | "broker-rule"; first: string; last: string; count: number };
export type AuditRow = {
	seq: number; at: string | null; plan: string | null; verb: string | null; outcome: string; exit: number | null;
	finished_at: string | null; late: boolean; via: AuditVia; refused: boolean;
	/** policy: the broker's rule text (cut) and its rule id (when the broker sent one); passkey: the credential id's first 8
	 *  characters; origin: the ceremony's origin. */
	rule: string | null; rule_id: string | null; passkey: string | null; origin: string | null;
	/** The first 8 hex of the plan's content digest (what the owner's Touch ID was bound to), or null. */
	digest: string | null;
	summary: string; final_line: string;
	/** Final review I3: an incident memory record's facts (outcome "memory"), else null. */
	memory: AuditMemory | null;
};
/** The verifier's counts (broker audit.ts verifyChain). */
export const COUNT_KEYS = ["records", "passkey", "policy", "none", "refused", "unproven", "late", "genesis", "gap", "retired", "memory", "memory_owner", "claude_code", "memory_broker"] as const;
/** Approval follow-up F1: the fixed words every surface uses (web/audit.js and broker approve-web/common.js hold copies). */
export const PROOF_FAILED_WORDS = "NOT proven: looks like a rewrite by someone holding the broker's audit key";
export const KEY_MISSING_WORDS = "cannot be checked: signed by a passkey that is no longer registered or retired";
export const INTACT_WORDS = "hash links, broker signatures and anchors are intact";
/** The broker of the final review, before the split: one kind for both (said with both readings). */
export const LEGACY_APPROVAL_WORDS = "cannot be proven (a passkey no longer registered or retired, or a rewrite by someone holding the broker's audit key)";
export type ApprovalKind = "proof-failed" | "key-missing" | "approval";
export type AuditCounts = Record<(typeof COUNT_KEYS)[number], number>;
export type AuditVerify = { ok: true; head: { seq: number; hash: string } | null; counts: AuditCounts; anchors: number; retired_error?: string;
		/** Final review I3: whether the broker compared entries.jsonl with the memory records (absent from an older broker). */
		memory_file?: "checked" | "not checked" }
	// `kind` and the approval failures (count, first seqs, and per kind since F1) only from a broker that sends them.
	| { ok: false; seq: number; why: string; kind?: "integrity" | ApprovalKind; approval_failures?: { count: number; seqs: number[]; key_missing?: number; proof_failed?: number }; retired_error?: string };
export type AuditFacts = {
	/** true when the answer was not an audit view at all (the broker away, a wrong shape): every reader says UNAVAILABLE. */
	error: boolean;
	/** The broker holds its audit key (BROKER_AUDIT_KEY), and appends now. */
	key: boolean; appending: boolean;
	/** Why nothing is appended (no key, a damaged chain), and the start's notes (a torn tail set aside, a late replay). */
	note: string | null; notes: string[];
	/** The chain's head: its seq and the first 16 hex of its hash (the anchor's form). */
	head: { seq: number; hash: string } | null;
	count: number | null;
	/** What is wrong at the first bad place of the file, or null. */
	torn: string | null;
	/** The broker's verification of the whole chain (only when asked with ?verify=1). */
	verify: AuditVerify | null;
	/** The last records, newest first. */
	records: AuditRow[];
};

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const nat = (x: unknown): number | null => (typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 1e12 ? x : null);
const iso = (x: unknown): string | null => (typeof x === "string" && x.length <= 40 && Number.isFinite(Date.parse(x)) ? new Date(Date.parse(x)).toISOString() : null);
const pick = (x: unknown, re: RegExp): string | null => (typeof x === "string" && re.test(x) ? x : null);
/** One line of free text: control, format and line-separator characters to a space, runs of space collapsed, cut to `n`. */
export const clean = (x: unknown, n: number): string => (typeof x === "string" ? x : "")
	.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

const PLAN_RE = /^p-[a-z0-9]{6,40}$/;
const VERB_RE = /^[a-z][a-z0-9_]{0,40}$/;
const OUTCOME_RE = /^[a-z][a-z_-]{0,19}$/;
/** A hash or a digest: the full 64 hex, or a prefix of at least 8 (the console's view keeps 16 or 8: a fixed point). */
const HEX_RE = /^[0-9a-f]{8,64}$/;
/** The light view's passkey id: the credential id's first 8 base64url characters, with the broker's ellipsis or without. */
const PASSKEY_RE = /^([A-Za-z0-9_-]{1,8})…?$/;
/** The only origins a passkey approval can carry (broker audit.ts AUDIT_ORIGINS). */
const ORIGINS = new Set(["http://localhost:8470", "http://localhost:8471"]);
/** A policy rule id (broker audit.ts POLICY_RULES keys: lower-case words joined by hyphens). */
const RULE_ID_RE = /^[a-z][a-z-]{0,30}$/;
const VIAS = new Set<AuditVia>(["passkey", "policy", "none", "unproven", "claude-code", "broker-rule"]);
/** RSI R1 Task 2: the broker's suspension rules (broker audit.ts BROKER_RULES). */
const BROKER_RULE_RE = /^trial-(floor|harm)$/;
/** An entry id as the broker writes them (memory.ts: m1, m2, …). */
const MEM_ID_RE = /^m[1-9]\d{0,8}$/;
/** A memory record's facts read field by field (the broker's light `memory`, or this module's own row's), else null. */
function memoryOf(x: unknown): AuditMemory | null {
	if (!isObj(x)) return null;
	const author = x.author === "owner" || x.author === "claude-code" || x.author === "broker-rule" ? x.author : null;
	const first = pick(x.first, MEM_ID_RE), last = pick(x.last, MEM_ID_RE), count = nat(x.count);
	return author && first && last && count !== null && count >= 1 && count <= 1000 ? { author, first, last, count } : null;
}

const headOf = (x: unknown): { seq: number; hash: string } | null => {
	if (!isObj(x)) return null;
	const seq = nat(x.seq), hash = pick(x.hash, HEX_RE);
	return seq === null || !hash ? null : { seq, hash: hash.slice(0, 16) };
};
function countsOf(x: unknown): AuditCounts {
	const c = {} as AuditCounts;
	for (const k of COUNT_KEYS) c[k] = isObj(x) ? (nat(x[k]) ?? 0) : 0;
	return c;
}
function verifyOf(x: unknown): AuditVerify | null {
	if (!isObj(x) || typeof x.ok !== "boolean") return null;
	// F3: the retired file's error, cleaned (the broker's own words naming the file).
	const re = clean(x.retired_error, 200);
	const retired = re ? { retired_error: re } : {};
	const mf = x.memory_file === "checked" || x.memory_file === "not checked" ? { memory_file: x.memory_file as "checked" | "not checked" } : {};
	if (x.ok) return { ok: true, head: headOf(x.head), counts: countsOf(x.counts), anchors: nat(x.anchors) ?? 0, ...retired, ...mf };
	// seq -1: the broker could not even start (key.pub unreadable); kept as -1 so every reader can say "before any record".
	const seq = typeof x.seq === "number" && Number.isInteger(x.seq) && x.seq >= -1 ? x.seq : -1;
	const out: AuditVerify = { ok: false, seq, why: clean(x.why, 300) || "no reason given" };
	// Final review I2b, F1: the kind only as one of the fixed words; the approval failures as a count (per kind when the broker
	// gave them) and at most five seqs.
	if (x.kind === "integrity" || x.kind === "approval" || x.kind === "proof-failed" || x.kind === "key-missing") out.kind = x.kind;
	const af = isObj(x.approval_failures) ? x.approval_failures : null;
	// Both shapes are read: the broker's `first: [{ seq, why }]` and this module's own `seqs: [n]` (the CLI reads the console's
	// view again, so auditFacts must be a fixed point for failures too).
	const seqsIn: unknown[] = Array.isArray(af?.first) ? af!.first.map((f: unknown) => (isObj(f) ? f.seq : null)) : Array.isArray(af?.seqs) ? af!.seqs : [];
	if (af) {
		const km = nat(af.key_missing), pf = nat(af.proof_failed);
		out.approval_failures = { count: nat(af.count) ?? 0, seqs: seqsIn.slice(0, 5).map((n) => nat(n)).filter((n): n is number => n !== null),
			...(km !== null ? { key_missing: km } : {}), ...(pf !== null ? { proof_failed: pf } : {}) };
	}
	return Object.assign(out, retired);
}
/** One record, field by field. Reads the broker's light record AND this module's own row (the CLI reads the console's view). */
function rowOf(r: unknown): AuditRow | null {
	if (!isObj(r)) return null;
	const seq = nat(r.seq);
	if (seq === null) return null;
	const a = isObj(r.approval) ? r.approval : null;
	const rawVia = a ? a.via : r.via;
	const via: AuditVia = VIAS.has(rawVia) ? rawVia : "unknown";
	const outcome = pick(r.outcome, OUTCOME_RE) ?? "unknown";
	// See the header: the broker's own `refused` when it sent a boolean; else inferred (a denied record with a passkey or policy
	// approval is a refused one).
	const sent = a && typeof a.refused === "boolean" ? a.refused : typeof r.refused === "boolean" ? r.refused : undefined;
	const refused = (via === "passkey" || via === "policy") && (sent !== undefined ? sent : outcome === "denied");
	const ruleId = via === "policy" ? pick(a ? a.rule_id : r.rule_id, RULE_ID_RE) : null;
	const pk = a ? a.passkey_id : r.passkey;
	const m = typeof pk === "string" ? PASSKEY_RE.exec(pk) : null;
	const origin = a ? a.origin : r.origin;
	return {
		seq, at: iso(r.at), plan: pick(r.plan, PLAN_RE), verb: pick(r.verb, VERB_RE), outcome,
		exit: typeof r.exit === "number" && Number.isInteger(r.exit) && r.exit >= -1 && r.exit <= 255 ? r.exit : null,
		finished_at: iso(r.finished_at), late: r.late === true, via, refused,
		rule: via === "policy" ? (clean(a ? a.rule : r.rule, 120) || null) : via === "broker-rule" ? pick(a ? a.rule : r.rule, BROKER_RULE_RE) : null,
		rule_id: ruleId,
		passkey: via === "passkey" && m ? m[1] : null,
		origin: via === "passkey" && typeof origin === "string" && ORIGINS.has(origin) ? origin : null,
		digest: (pick(r.digest, HEX_RE) ?? "").slice(0, 8) || null,
		summary: clean(r.summary, 200), final_line: clean(r.final_line, 300),
		memory: outcome === "memory" ? memoryOf(r.memory) : null,
	};
}

/** The broker's GET /v1/audit (or this module's own output) read field by field. Never throws: an answer that is not an
 *  audit view gives `error: true` (each reader then says UNAVAILABLE). */
export function auditFacts(raw: unknown): AuditFacts {
	if (!isObj(raw) || typeof raw.error === "string" || raw.error === true || typeof raw.key !== "boolean") {
		return { error: true, key: false, appending: false, note: null, notes: [], head: null, count: null, torn: null, verify: null, records: [] };
	}
	const records = (Array.isArray(raw.records) ? raw.records : []).slice(0, VIEW_RECORDS * 5).map(rowOf).filter((x): x is AuditRow => x !== null);
	return {
		error: false, key: raw.key, appending: raw.appending === true,
		note: clean(raw.note, 300) || null,
		notes: (Array.isArray(raw.notes) ? raw.notes : []).slice(0, 10).map((n: unknown) => clean(n, 300)).filter(Boolean),
		head: headOf(raw.head), count: nat(raw.count),
		torn: clean(raw.torn, 200) || null,
		verify: verifyOf(raw.verify),
		records,
	};
}

/** How a record was approved, in words (every surface uses these). web/audit.js howOf is a COPY of this function (the
 *  console's modules are served as plain browser JS and cannot import src/): change both together; the browser checks prove that
 *  the Audit tab's words equal howText over the mock-up's records. */
export function howText(r: AuditRow): string {
	const base = r.via === "passkey" ? `passkey${r.passkey ? ` ${r.passkey}` : ""}`
		: r.via === "policy" ? `policy${r.rule_id ? ` ${r.rule_id}` : ""}${r.rule ? ` (${r.rule})` : ""}`
		: r.via === "unproven" ? "unproven (approved before the trail began)"
		: r.via === "claude-code" ? "Claude Code (admin token)"
		: r.via === "broker-rule" ? `broker rule${r.rule ? ` ${r.rule}` : ""} (lesson suspended)`
		: r.via === "none" ? "none" : "unknown";
	return r.refused ? `refused at run time after ${base}` : base;
}
/** Final review I3: what a memory record wrote, in words: "memory write m3 (1 entry) by Claude Code", "memory write m5-m6
 *  (2 entries) by the owner"; "memory write" alone when the broker gave no facts. web/audit.js memoryWhatOf is a COPY: change
 *  both together (the browser checks compare them over the mock-up's records). */
export function memoryWhat(r: AuditRow): string {
	const m = r.memory;
	if (!m) return "memory write";
	return `memory write ${m.first === m.last ? m.first : `${m.first}-${m.last}`} (${m.count} entr${m.count === 1 ? "y" : "ies"}) by ${m.author === "owner" ? "the owner" : m.author === "broker-rule" ? "the broker's trial rule" : "Claude Code"}`;
}
/** The one-word kind of approval (MCP and tests): passkey, policy, none, unproven, claude-code, refused or unknown. */
export const howWord = (r: AuditRow): string => (r.refused ? "refused" : r.via);

/** F1: the approval failures in words: "N approvals NOT proven: …" and/or "M approvals cannot be checked: …" (the per-kind
 *  counts when the broker gave them), else (an older broker) "N approvals cannot be proven (… or …)". Never parses `why`. */
export function approvalFailureWords(kind: string | undefined, af: { count: number; key_missing?: number; proof_failed?: number } | undefined): string {
	const n = (k: number) => `${k} approval${k === 1 ? "" : "s"}`;
	const pf = af?.proof_failed, km = af?.key_missing;
	if (pf !== undefined || km !== undefined) {
		const parts = [pf ? `${n(pf)} ${PROOF_FAILED_WORDS}` : "", km ? `${n(km)} ${KEY_MISSING_WORDS}` : ""].filter(Boolean);
		if (parts.length) return parts.join("; ");
	}
	const count = af?.count || 1;
	return kind === "proof-failed" ? `${n(count)} ${PROOF_FAILED_WORDS}` : kind === "key-missing" ? `${n(count)} ${KEY_MISSING_WORDS}` : `${n(count)} ${LEGACY_APPROVAL_WORDS}`;
}
/** The verify result in one line, or null when there is none. Counts above zero for unproven, refused and gap are named
 *  plainly (the owner should see them), the rest as figures. F1: "intact" is said only when the failure is an approval
 *  kind (the broker checked every hash link, broker signature and anchor). F3: approvals resting on retired passkeys, and a
 *  retired file that could not be read. */
export function verifyText(v: AuditVerify | null): string | null {
	if (!v) return null;
	const rf = v.retired_error ? `; the retired passkey file could not be read (${v.retired_error})` : "";
	if (!v.ok) {
		const af = v.approval_failures;
		const listed = af && af.seqs.length ? ` (seq ${af.seqs.join(", ")}${af.count > af.seqs.length ? ", …" : ""})` : "";
		if (v.kind === "approval" || v.kind === "proof-failed" || v.kind === "key-missing") return `does NOT verify: ${approvalFailureWords(v.kind, af)}${listed}, the first: ${v.why}; ${INTACT_WORDS}${rf}`;
		const base = `does NOT verify ${v.seq >= 0 ? `at seq ${v.seq}` : "(before the first record)"}: ${v.why}`;
		if (v.kind === "integrity") return `${base} (hash links, broker signatures or anchors are broken there; nothing after it was checked)${af && af.count ? `; also before it: ${approvalFailureWords(undefined, af)}${listed}` : ""}${rf}`;
		return `${base}${rf}`;
	}
	const c = v.counts;
	// Final review I3: the memory records' counts, and whether the broker compared entries.jsonl with them.
	// RSI R1 Task 2: the broker's suspensions are named only when there are any (the line is unchanged otherwise).
	const mem = `; memory ${c.memory} (owner ${c.memory_owner}, Claude Code ${c.claude_code}${c.memory_broker ? `, broker rule ${c.memory_broker}` : ""})${v.memory_file ? `, entries.jsonl ${v.memory_file}` : ""}`;
	return `verifies: head ${v.head ? `seq ${v.head.seq} hash ${v.head.hash}` : "none"}; ${c.records} records: passkey ${c.passkey}, policy ${c.policy}, none ${c.none}, refused ${c.refused}, unproven ${c.unproven}, genesis ${c.genesis}, gap ${c.gap}, late ${c.late}${mem}; ${v.anchors} anchor${v.anchors === 1 ? "" : "s"} checked`
		+ `${c.retired ? `; ${c.retired} approval${c.retired === 1 ? " rests" : "s rest"} on retired passkeys` : ""}${rf}`;
}

/** The console's Audit tab: the facts, plus where the owner approves (a link the page draws). */
export function auditConsoleView(f: AuditFacts) { return { ...f, approve_at: BROKER_APPROVE }; }

/** The MCP tool agent_audit's reply: facts only, never an assertion blob (the light view has none), the summary cut to 120
 *  characters and the final line as its LENGTH only (it can carry guest text). Read only: nothing here approves, stops or
 *  writes to the trail. */
export function auditMcpView(f: AuditFacts) {
	if (f.error) return { error: UNAVAILABLE };
	return {
		key: f.key, appending: f.appending, note: f.note, notes: f.notes, head: f.head, count: f.count, torn: f.torn,
		verify: f.verify,
		records: f.records.map((r) => ({ seq: r.seq, at: r.at, plan: r.plan, verb: r.verb, outcome: r.outcome, exit: r.exit, finished_at: r.finished_at,
			late: r.late, approved: howWord(r), ...(r.memory ? { memory: r.memory } : {}), ...(r.rule ? { rule: r.rule } : {}), ...(r.rule_id ? { rule_id: r.rule_id } : {}), ...(r.passkey ? { passkey: r.passkey } : {}), digest: r.digest,
			summary: r.summary.slice(0, 120), final_line_chars: r.final_line.length })),
		approve_at: BROKER_APPROVE,
	};
}

/** The digest's audit facts for a window [from, to) (epoch ms): the chain's head, the records appended in the window (by their
 *  `at`), whether that count is a floor (every record the light view returned is inside the window, and there are more), and
 *  the verify result when the broker gave one. */
export type AuditDigest = { head: { seq: number; hash: string } | null; in_window: number; at_least: boolean; verify: AuditVerify | null; key: boolean; note: string | null };
export function auditDigestFacts(f: AuditFacts, from: number, to: number): AuditDigest {
	const inW = f.records.filter((r) => { const t = r.at ? Date.parse(r.at) : NaN; return Number.isFinite(t) && t >= from && t < to; });
	const oldest = f.records[f.records.length - 1];
	const oldestIn = !!oldest && inW.includes(oldest);
	const more = f.count !== null && f.count > f.records.length;
	return { head: f.head, in_window: inW.length, at_least: oldestIn && more, verify: f.verify, key: f.key, note: f.note };
}
