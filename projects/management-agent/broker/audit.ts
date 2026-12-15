// audit.ts: the broker's signed, hash-chained audit trail of finished plans (roadmap 3.2, Task 2; design
// docs/superpowers/specs/2026-12-13-approval-ceremony-design.md, "Audit chain" and Rulings A, E-I).
//
// Every plan that reaches a FINAL status (done, failed, denied, expired or lapsed, interrupted) gets ONE record, appended to
// STATE_DIR/audit/chain.jsonl (one JSON line each, mode 600, fsync'd):
//
//   { v:1, seq, at, prev, plan, verb, digest, summary, resolved, approval, outcome, exit, final_line, finished_at, late?, hash, sig }
//
//   - hash = SHA-256 hex of canonicalJson(the record without hash and sig); prev = the previous record's hash (64 zeros for
//     seq 0); sig = Ed25519 signature of the 32 hash BYTES by the broker's audit key (Keychain BROKER_AUDIT_KEY, created by
//     scripts/audit-key.sh), base64url.
//   - approval keeps the owner's passkey assertion exactly as received (Ruling A), with its purpose, nonce and the ceremony's
//     origin, so verifyChain() re-checks that the owner's authenticator signed approve:<plan>:<digest> for THIS record's
//     content. The broker can sign anything (Ruling E): the protection against a rewritten chain is those passkey signatures,
//     which the broker cannot forge, plus the daily anchors in LOG.md (Ruling F: they stay on the Mac).
//   - seq 0 is the genesis record (Ruling I): it names the plans that had ended before the trail began (counts by status and
//     their ids), so the late replay never records them.
//
// This module imports only node built-ins, canonical.ts, policyseal.ts and webauthn.ts (all import-safe): the agent's CLI (Task 4) imports
// it to verify the chain on the Mac, and it must never pull in broker.ts or plans.ts. Roadmap 3.3 adds memory.ts (node built-ins
// and canonical.ts only; import-safe) for batchHash.
//
// Roadmap 3.3 (incident memory, Task 2): records of kind `memory` (outcome "memory", verb "memory", plan null). Every write to the
// incident memory's entries.jsonl (an owner confirmation with Touch ID, or a Claude Code write with the Mac-only admin token) is
// ALSO one record here, carrying the ids it wrote, the hash of EVERY entry it wrote (`entry_hashes`, in id order) and the
// content hash. verifyChain compares those with entries.jsonl (read with the memory store's own reader), so an unkeyed rewrite
// or append of the entries file is caught; an owner record's passkey assertion is checked against memory:<drafts>:<content_hash>
// at the broker's origin only; a Claude Code record carries approval { via: "claude-code" } and rests on the broker's signature.
// RSI R1 Task 2: a lesson the broker's trial rule suspends is one record with approval { via: "broker-rule", rule } (also resting
// on the broker's signature alone: no owner or token is involved, and nothing new is signed).
//
// Gap records: a gap is written only for a plan id that another record (the per-VM activity log) names, that is not in the
// chain, and whose plan file is gone. The broker never deletes plan files and keeps no plan index, so in practice a gap
// means someone removed a plan file by hand.
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson, planDigest } from "./canonical.ts";
import { batchHash, sortDraftIds, type MemoryContent, type MemoryKind } from "./memory.ts";
import { SEAL_RE } from "./policyseal.ts";
import { verifyStoredAssertion, type Credential } from "./webauthn.ts";

/** The two origins a passkey approval can carry, as LITERALS: stage-1 console approvals (:8470) must stay verifiable for ever.
 *  Since stage 2 (roadmap 3.2 Task 5) webauthn.ts has no console origin and no live ceremony accepts :8470; it stays HERE only,
 *  so records kept before the change-over still verify (verifyStoredAssertion takes the origin each record names). */
/** The console's stage-1 origin (roadmap 3.2): the one literal kept for old approvals (plans.ts F8 imports it from here). */
export const CONSOLE_ORIGIN = "http://localhost:8470";
export const AUDIT_ORIGINS: readonly string[] = [CONSOLE_ORIGIN, "http://localhost:8471"];
export const ZERO_HASH = "0".repeat(64);
/** The statuses after which a plan never changes again ("resuming" and "executing" are not final; a plan sent back to the
 *  owner is "pending" again: not final). plans.ts uses the same set for its history marker. */
export const FINAL_STATUSES: ReadonlySet<string> = new Set(["done", "failed", "denied", "expired", "interrupted"]);
export const FINAL_LINE_MAX = 300;
const PLAN_ID_RE = /^p-[a-z0-9]{10,40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** The owner's passkey approval, kept exactly as verified (webauthn.ts VerifiedAssertion plus the ceremony's origin). */
export type PasskeyApproval = {
	via: "passkey"; credential: string; purpose: string; nonce: string; origin: string;
	authenticatorData: string; clientDataJSON: string; signature: string;
	/** Approval follow-up F2: when the broker recorded the owner's approval (the plan's decision.at, ISO). Only records written
	 *  since this change carry it; the time bounds of verifyChain fall back to the record's own time without it. It is the
	 *  BROKER's word (nothing the authenticator signs holds a time): it bounds a retired or late-registered key against an
	 *  honest broker, not against someone who holds the broker's audit key (Ruling E). */
	approved_at?: string;
};
/** How a plan was approved. "unproven": a passkey approval with no kept assertion (a plan approved before the trail began and
 *  finished after it): the verifier accepts it but counts it apart, since nothing proves it. */
export type Approval = (PasskeyApproval & { refused?: true })
	| { via: "policy"; rule: string; rule_id: string; refused?: true; sealed?: boolean }
	| { via: "none" } | { via: "unproven"; by: string }
	// Roadmap 3.3: a Claude Code write to the incident memory (the Mac-only admin token). Valid ONLY on a memory record.
	| { via: "claude-code" }
	// RSI R1 Task 2: the broker's own trial rule suspending a lesson. Valid ONLY on a memory record whose single entry is a
	// `suspend` line by author broker-rule; its proof is the broker's signature (no owner, no token), like every record's.
	| { via: "broker-rule"; rule: BrokerRule };
/** RSI R1 Task 2: the broker's suspension rules (design section 6): a floor verdict, or sustained harm. */
export const BROKER_RULES = ["trial-floor", "trial-harm"] as const;
export type BrokerRule = typeof BROKER_RULES[number];
const isBrokerRule = (x: unknown): x is BrokerRule => typeof x === "string" && (BROKER_RULES as readonly string[]).includes(x);

/** Fix round 1 (5): the broker's ONLY policy approval paths (plans.ts markApproved with a rule id), and the verbs each may
 *  approve. A policy record whose rule id is not here, or whose verb its rule cannot approve, fails verification: a plan-file
 *  edit can no longer turn the owner's approval of an owner-only verb into a "policy" record.
 *    sandbox-quota     create(): sandbox_create / sandbox_reset within the owner's quota (PHASE7.md S5)
 *    window            create(): vm_setup / vm_exec inside a delegated window the owner approved (phase 10 stage 3)
 *    containment       create(): vm_contain that the guard's policy allows (phase 8)
 *    restore-rotation  createRotation(): restore_test with RESTORE_POLICY=auto (roadmap 2.7, R1)
 *    autopilot         createInternal(): the autopilot's own rb_* runbooks (phase 8b) */
export const POLICY_RULES: Readonly<Record<string, (verb: string) => boolean>> = {
	"sandbox-quota": (v) => v === "sandbox_create" || v === "sandbox_reset",
	window: (v) => v === "vm_setup" || v === "vm_exec",
	containment: (v) => v === "vm_contain",
	"restore-rotation": (v) => v === "restore_test",
	autopilot: (v) => /^rb_(start|reboot|service|backup|snapshot|patch)$/.test(v),
};
/** The rule id of a policy approval: the one markApproved stored, else (plans approved before rule ids existed) derived from
 *  the verb and how it was approved. "unknown" when nothing fits: such a record fails verification. */
export function policyRuleOf(verb: string, via: string | undefined, stored: unknown): string {
	if (typeof stored === "string" && Object.hasOwn(POLICY_RULES, stored)) return stored;
	if (via === "autopilot") return "autopilot";
	for (const [id, ok] of Object.entries(POLICY_RULES)) if (id !== "autopilot" && ok(verb)) return id;
	return POLICY_RULES.autopilot(verb) ? "autopilot" : "unknown";
}
export type AuditRecord = {
	v: 1; seq: number; at: string; prev: string; plan: string | null; verb: string | null; digest: string | null;
	summary: string; resolved: unknown; approval: Approval; outcome: string; exit: number | null; final_line: string;
	finished_at: string | null; late?: true; hash: string; sig: string;
};
export type UnsealedRecord = Omit<AuditRecord, "hash" | "sig">;
/** A plan's decision as the audit reads it (plans.ts Plan["decision"], structurally). */
export type PlanDecision = { kind: string; at?: string; by?: string; via?: string; reason?: string; policy_rule?: string; seal?: string; assertion?: Partial<Omit<PasskeyApproval, "via">> };
/** The part of a plan file the audit reads (plans.ts Plan, structurally; this module must not import plans.ts). */
export type PlanLike = {
	id: string; verb: string; resolved: unknown; summary: string; status: string;
	decision?: PlanDecision & { prior?: PlanDecision };
	approved_digest?: string; lapsed?: string; final_at?: string;
	job?: { exit?: number; finished?: string }; result?: unknown;
};
export type Anchor = { seq: number; hash: string; at: string };
/** Approval follow-up F1: the two kinds of approval failure.
 *    key-missing   the approving passkey is in neither the store nor the retired file (or its retired entry has no usable
 *                  retirement time): a passkey removed without being retired reads like this, so it CANNOT BE CHECKED;
 *    proof-failed  everything else (a swapped or moved purpose, a digest that does not match the content, an owner signature
 *                  that does not verify, a key used outside its registered-to-retired time, a policy rule that cannot approve
 *                  the verb, an unknown kind): NOT proven, and exactly what a rewrite by someone holding the broker's audit
 *                  key (Ruling E) leaves. */
export type ApprovalFailureKind = "key-missing" | "proof-failed";
/** One record whose approval does not prove out (final review I2b), with its kind (F1). */
export type ApprovalFailure = { seq: number; why: string; kind: ApprovalFailureKind };
/** The approval failures of one verify: all counted (per kind too), the first APPROVAL_FAILURES_LISTED listed. */
export type ApprovalFailures = { count: number; key_missing: number; proof_failed: number; first: ApprovalFailure[] };
/** How many approval failures a verify result lists by seq (all are counted). */
export const APPROVAL_FAILURES_LISTED = 5;
/** `retired_error` (F3): the retired passkey file could not be read (an approval-proof problem, never integrity): approvals a
 *  retired passkey signed then fail as key-missing, and every reader names the file. */
/** Roadmap 3.3: whether the memory records were compared with entries.jsonl ("checked") or not ("not checked": no reader was
 *  given, e.g. a verify of the chain file alone). Never reported as passed when it was not done. */
export type MemoryFileCheck = "checked" | "not checked";
export type VerifyResult =
	| { ok: true; head: { seq: number; hash: string } | null; counts: Record<string, number>; anchors: number; memory_file: MemoryFileCheck; retired_error?: string }
	// Integrity: hash links, broker signatures or anchors are broken; the walk stopped at `seq`. Approval failures seen before
	// it are listed too.
	| { ok: false; kind: "integrity"; seq: number; why: string; approval_failures: ApprovalFailures; retired_error?: string }
	// Hash links, broker signatures and anchors are intact; some records' approvals do not prove out. `kind` is "proof-failed"
	// when ANY of them is (the alarm wins), else "key-missing"; `seq`/`why` are the first failure OF THAT KIND (F1).
	| { ok: false; kind: ApprovalFailureKind; seq: number; why: string; head: { seq: number; hash: string } | null; counts: Record<string, number>; anchors: number; memory_file: MemoryFileCheck; approval_failures: ApprovalFailures; retired_error?: string };

/** Approval follow-up F2: may this credential prove an approval made at `t` (ISO; null when unknown)? Null when it may, else
 *  the failure (kind and why). One rule for the audit verifier (verifyChain) and the broker's run-time check (plans.ts
 *  execute, F8):
 *    - a RETIRED credential (it carries `retired_at`) proves only an approval made at or before its retirement; a retired
 *      entry whose retired_at does not parse cannot be checked (key-missing: a hand-copied entry without its time);
 *    - ANY credential proves only an approval made at or after its registration (`created`) when the store recorded one.
 *      A credential without a parseable `created` (a hand-written entry) is accepted: the store has nothing to bound it by.
 *  With `t` null nothing is proven about a retired key (refused) and the registration bound is skipped. */
export function credentialTimeProblem(cred: { created?: unknown; retired_at?: unknown }, t: string | null): { kind: ApprovalFailureKind; why: string } | null {
	const at = t === null ? NaN : Date.parse(t);
	if (cred.retired_at !== undefined) {
		const ret = typeof cred.retired_at === "string" ? Date.parse(cred.retired_at) : NaN;
		if (!Number.isFinite(ret)) return { kind: "key-missing", why: "the approving passkey is retired, but its retired entry has no usable retired_at" };
		if (!Number.isFinite(at)) return { kind: "proof-failed", why: "the approving passkey is retired and the approval has no time to compare with its retirement" };
		if (at > ret) return { kind: "proof-failed", why: `the approving passkey was retired at ${oneLine(cred.retired_at, 40)}, before this approval (${oneLine(t, 40)})` };
	}
	const made = typeof cred.created === "string" ? Date.parse(cred.created) : NaN;
	if (Number.isFinite(made) && Number.isFinite(at) && at < made) return { kind: "proof-failed", why: `the approval (${oneLine(t, 40)}) is older than the approving passkey's registration (${oneLine(cred.created, 40)})` };
	return null;
}

/** One line of free text: control characters and line separators flattened to one space, cut to `n`. */
const oneLine = (t: unknown, n: number) => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, n);

/** What approved a plan, from its decision AS IT STANDS at its final status (a denial or a withdrawal replaces the decision,
 *  and a plan sent back to the owner loses it: those are "none"). An approval by policy, a window or the autopilot is
 *  "policy" with the broker's own text as its rule. */
export function approvalOf(p: PlanLike): Approval {
	// Fix round 1 (6): a plan denied at run time AFTER an approval keeps that approval under decision.prior; the record keeps
	// it too (marked refused), so the owner's approval evidence is not lost when the broker refuses to run the plan.
	const cur = p.decision;
	if (cur && cur.kind !== "approved" && cur.prior?.kind === "approved") {
		const a = approvalFrom(p.verb, cur.prior);
		return a.via === "passkey" || a.via === "policy" ? { ...a, refused: true } : a;
	}
	if (!cur || cur.kind !== "approved") return { via: "none" };
	return approvalFrom(p.verb, cur);
}
function approvalFrom(verb: string, dc: PlanDecision): Approval {
	// A plan approved before `via` existed: a text ending in a passkey fingerprint is the owner's (plans.ts approvedByPolicy).
	const passkey = dc.via === "passkey" || (!dc.via && /\([0-9a-f]{4}(?::[0-9a-f]{4}){3}\)$/.test(String(dc.by ?? "")));
	// Approval follow-up 2 (P1): `sealed` says whether the decision carried a broker seal of the right shape (policyseal.ts).
	// verifyChain does not check it (it has no seal key): it is the broker's own statement, like the rule text; execute()
	// verified the seal before the plan ran.
	if (!passkey) return { via: "policy", rule: oneLine(`${dc.via ?? "policy"}: ${dc.by ?? ""}`, 200), rule_id: policyRuleOf(String(verb), dc.via, dc.policy_rule),
		sealed: typeof dc.seal === "string" && SEAL_RE.test(dc.seal) };
	const a = dc.assertion;
	const str = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= 16384;
	if (a && str(a.credential) && str(a.purpose) && str(a.nonce) && str(a.origin) && str(a.authenticatorData) && str(a.clientDataJSON) && str(a.signature)) {
		return { via: "passkey", credential: a.credential!, purpose: a.purpose!, nonce: a.nonce!, origin: a.origin!,
			authenticatorData: a.authenticatorData!, clientDataJSON: a.clientDataJSON!, signature: a.signature!,
			// F2: the approval's time, for the passkey's registered-to-retired bound (only when it parses).
			...(typeof dc.at === "string" && dc.at.length <= 40 && Number.isFinite(Date.parse(dc.at)) ? { approved_at: dc.at } : {}) };
	}
	return { via: "unproven", by: oneLine(dc.by, 200) };
}
/** When a plan reached its final status: the broker's own stamp (plans.ts save() sets final_at on the transition), else the
 *  job's end, the lapse, or the decision's time (plans that ended before final_at existed). */
export function finishedAtOf(p: PlanLike): string | null {
	for (const t of [p.final_at, p.job?.finished, p.lapsed, p.decision?.at]) if (typeof t === "string" && t) return t;
	return null;
}
/** The plan's last word: the job's last log line, an error, or the decision's reason. Guest text is data: cut first, then
 *  scrubbed (F05), then flattened to one line of at most FINAL_LINE_MAX characters. */
export function finalLineOf(p: PlanLike, scrub: (t: string) => string = (t) => t): string {
	const r = (p.result && typeof p.result === "object" ? p.result : {}) as Record<string, unknown>;
	const raw = [r.last_line, r.error, p.decision?.reason].find((x) => typeof x === "string" && x) as string | undefined;
	return raw === undefined ? "" : oneLine(scrub(raw.slice(0, 2000)), FINAL_LINE_MAX);
}
/** The digest the record names: what the owner (or the policy) approved (approved_digest) when the plan was approved, since
 *  that is what a passkey approval's purpose signed; otherwise the content digest of the plan as it ended. */
function digestOf(p: PlanLike): string {
	const approved = p.decision?.kind === "approved" || p.decision?.prior?.kind === "approved";
	if (approved && typeof p.approved_digest === "string" && HEX64.test(p.approved_digest)) return p.approved_digest;
	return planDigest(p);
}

/** A record for one finished plan, before it is sealed. `prev` is the previous record's hash (ZERO_HASH for seq 0). The
 *  summary and resolved arguments are kept EXACTLY (no scrubbing): the verifier recomputes the plan digest from them. */
export function buildRecord(p: PlanLike, prev: string, seq: number, now: Date, opts: { scrub?: (t: string) => string; late?: boolean } = {}): UnsealedRecord {
	const job = p.job;
	return {
		v: 1, seq, at: now.toISOString(), prev, plan: p.id, verb: p.verb, digest: digestOf(p),
		summary: String(p.summary ?? ""), resolved: JSON.parse(JSON.stringify(p.resolved ?? null)), approval: approvalOf(p),
		outcome: p.status, exit: typeof job?.exit === "number" ? job.exit : null, final_line: finalLineOf(p, opts.scrub),
		finished_at: finishedAtOf(p), ...(opts.late ? { late: true as const } : {}),
	};
}
// ---- roadmap 3.3: memory records ---------------------------------------------------------------------------------------

/** The broker's origin: the ONLY origin an owner's memory confirmation may carry (Global Constraints: broker origin only; the
 *  console's stage-1 origin never confirmed memory). */
export const MEMORY_ORIGIN = AUDIT_ORIGINS[1];
const MEMORY_ID_RE = /^m[1-9]\d{0,8}$/;
const DRAFT_ID_RE = /^d[1-9]\d{0,8}$/;
const idNumber = (id: string) => Number(id.slice(1));
/** Draft ids in the purpose's order: numeric (d2 before d10), duplicates dropped. Task 3 builds its challenge with
 *  memoryPurpose too, so the page and the verifier can never disagree on the order. Task 3: re-exported from memory.ts, where
 *  the ONE comparator (compareDraftIds) lives, so the broker page's routes, memoryWrite and this verifier share it. */
export { sortDraftIds };
/** The purpose an owner's Touch ID signs for a batch of drafts (Global Constraints): memory:<sorted draft ids joined by ,>:
 *  <SHA-256 hex of the canonical JSON of the edited contents of the selected drafts, in id order> (memory.ts batchHash: since
 *  Task 3 fix round 1 each item also carries its kind and target). */
export const memoryPurpose = (drafts: readonly string[], contentHashHex: string): string => `memory:${sortDraftIds(drafts).join(",")}:${contentHashHex}`;
/** What one memory write gives the audit trail.
 *    ids           the ENTRY ids written (m<n>), in id order (one per entry line appended);
 *    entry_hashes  each written line's own `hash` field (memory.ts entryHash), in the same order (controller ruling 1);
 *    content_hash  memory.ts batchHash of the written entries (kind, target and contents) in id order: for an owner batch it is exactly the hash
 *                  the owner's Touch ID signed (so entries must be appended in draft id order, one per draft);
 *    drafts        owner only: the DRAFT ids confirmed (d<n>), which the purpose names;
 *    assertion     owner only: the verified passkey assertion (PasskeyApproval, origin the broker's). */
export type MemoryAuditInput = {
	ids: string[]; entry_hashes: string[]; content_hash: string; author: "owner" | "claude-code" | "broker-rule";
	drafts?: string[]; assertion?: PasskeyApproval;
	/** RSI R1 Task 2: broker-rule only, the rule that suspended (it goes into the approval). */
	rule?: BrokerRule;
};
/** The `resolved` part of a memory record. */
export type MemoryResolved = { ids: string[]; entry_hashes: string[]; content_hash: string; author: "owner" | "claude-code" | "broker-rule"; drafts?: string[] };
/** The content part of an entry line (what batchHash covers, with the kind and target), in the store's fixed key set. */
export const entryContent = (e: Record<string, any>): MemoryContent => ({ match: e.match, title: e.title, cause: e.cause, fix: e.fix, plans: e.plans, refs: e.refs });

/** A record for one memory write (one Claude Code write, or one owner batch), before it is sealed. Throws on input that could
 *  never verify (the caller has then written entries without a record: it says so). */
export function buildMemoryRecord(e: MemoryAuditInput, prev: string, seq: number, now: Date): UnsealedRecord {
	const ids = Array.isArray(e?.ids) ? e.ids : [];
	const hashes = Array.isArray(e?.entry_hashes) ? e.entry_hashes : [];
	if (!ids.length || !ids.every((x) => typeof x === "string" && MEMORY_ID_RE.test(x))) throw new Error("a memory record needs the entry ids it wrote");
	for (let i = 1; i < ids.length; i++) if (idNumber(ids[i]) !== idNumber(ids[i - 1]) + 1) throw new Error("a memory record's entry ids must be consecutive, in id order");
	if (hashes.length !== ids.length || !hashes.every((h) => typeof h === "string" && HEX64.test(h))) throw new Error("a memory record needs one entry hash per id");
	if (typeof e.content_hash !== "string" || !HEX64.test(e.content_hash)) throw new Error("a memory record needs the content hash");
	let approval: Approval;
	let drafts: string[] | undefined;
	if (e.author === "owner") {
		drafts = sortDraftIds(Array.isArray(e.drafts) ? e.drafts : []);
		if (!drafts.length || !drafts.every((d) => typeof d === "string" && DRAFT_ID_RE.test(d))) throw new Error("an owner memory record needs the draft ids confirmed");
		const a = e.assertion;
		if (!a || a.via !== "passkey" || a.origin !== MEMORY_ORIGIN || a.purpose !== memoryPurpose(drafts, e.content_hash)) throw new Error("an owner memory record needs the passkey assertion for exactly this batch, at the broker's origin");
		approval = { via: "passkey", credential: a.credential, purpose: a.purpose, nonce: a.nonce, origin: a.origin, authenticatorData: a.authenticatorData,
			clientDataJSON: a.clientDataJSON, signature: a.signature, ...(typeof a.approved_at === "string" ? { approved_at: a.approved_at } : {}) };
	} else if (e.author === "claude-code") {
		if (e.assertion !== undefined || e.drafts !== undefined || e.rule !== undefined) throw new Error("a Claude Code memory record carries no drafts or assertion");
		approval = { via: "claude-code" };
	} else if (e.author === "broker-rule") {
		// RSI R1 Task 2: one suspension per record, by one of the broker's rules, with nothing the owner or a token signed.
		if (e.assertion !== undefined || e.drafts !== undefined) throw new Error("a broker-rule memory record carries no drafts or assertion");
		if (!isBrokerRule(e.rule)) throw new Error(`a broker-rule memory record needs its rule (${BROKER_RULES.join(" or ")})`);
		if (ids.length !== 1) throw new Error("a broker-rule memory record covers exactly one entry (one suspension)");
		approval = { via: "broker-rule", rule: e.rule };
	} else throw new Error("a memory record's author must be owner, claude-code or broker-rule");
	if (e.author !== "broker-rule" && e.rule !== undefined) throw new Error("only a broker-rule memory record names a rule");
	const resolved: MemoryResolved = { ids: [...ids], entry_hashes: [...hashes], content_hash: e.content_hash, author: e.author, ...(drafts ? { drafts } : {}) };
	const by = e.author === "owner" ? "the owner (Touch ID)" : e.author === "claude-code" ? "Claude Code" : `the broker's rule ${e.rule}`;
	return {
		v: 1, seq, at: now.toISOString(), prev, plan: null, verb: "memory", digest: e.content_hash,
		summary: `memory: ${ids.length === 1 ? ids[0] : `${ids[0]}-${ids[ids.length - 1]}`} written by ${by}`,
		resolved, approval, outcome: "memory", exit: null, final_line: "", finished_at: null,
	};
}
/** The entries file as the audit verifier reads it (the memory store's own reader, wired in broker.ts): every line in file order
 *  with its id, hash and content, or `why` when the file does not verify (a broken or torn file is an integrity failure). */
export type MemoryFileView = { entries: { id: string; hash: string; kind: MemoryKind; target?: string; content: MemoryContent; /** RSI R1 Task 2 */ author?: string }[]; why: string | null };
/** The MemoryFileView of a memory store, read ONLY through the store's own reader: verifyFile says whether the whole file
 *  verifies; allEntries gives every verified line in file order, IGNORING the store's read limit (serveUpTo), because the
 *  verifier must see entries no audit record covers. */
export function memoryFileViewOf(store: { verifyFile(): { ok: boolean; why?: string; count: number }; allEntries(): Record<string, any>[] }): MemoryFileView {
	const v = store.verifyFile();
	if (!v.ok) return { entries: [], why: v.why ?? "the memory file does not verify" };
	try {
		return { entries: store.allEntries().map((e) => ({ id: String(e.id), hash: String(e.hash), kind: e.kind, ...(typeof e.target === "string" ? { target: e.target } : {}), content: entryContent(e),
			...(typeof e.author === "string" ? { author: e.author } : {}) })), why: null };
	} catch (e: any) { return { entries: [], why: oneLine(e?.message ?? e, 200) || "the memory file cannot be read" }; }
}
/** Roadmap 3.3 fix round 2: every record's seq is its place, its prev the record before's hash, and its hash its content. */
export function chainLinked(records: readonly AuditRecord[]): boolean {
	for (let i = 0; i < records.length; i++) {
		const r = records[i];
		if (!r || r.seq !== i || r.prev !== (i === 0 ? ZERO_HASH : records[i - 1].hash) || recordHash(r) !== r.hash) return false;
	}
	return true;
}
/** The highest entry number any memory record of `records` names (0 when none): every entry up to it is covered by the trail. */
export function memoryCoveredOf(records: readonly AuditRecord[]): number {
	let high = 0;
	for (const r of records) {
		if (r?.outcome !== "memory") continue;
		const ids = (r.resolved as any)?.ids;
		if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && MEMORY_ID_RE.test(id)) high = Math.max(high, idNumber(id));
	}
	return high;
}

/** SHA-256 hex of the canonical JSON of a record without hash and sig. */
export function recordHash(r: UnsealedRecord | AuditRecord): string {
	const { hash: _h, sig: _s, ...rest } = r as AuditRecord;
	return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}
/** Hash and sign a record with the broker's Ed25519 key (the signature covers the 32 hash bytes). */
export function sealRecord(r: UnsealedRecord, privateKey: KeyObject): AuditRecord {
	const { hash: _h, sig: _s, ...rest } = r as AuditRecord;
	const hash = recordHash(rest);
	return { ...rest, hash, sig: sign(null, Buffer.from(hash, "hex"), privateKey).toString("base64url") };
}
/** Append one sealed record as one line, in ONE write, flushed to disk (fsync). The directory is made mode 700 and the file
 *  is kept mode 600. Throws on a write error (the caller logs it; the late replay catches the plan at the next start). */
export function appendRecord(file: string, r: AuditRecord, io: AppendIo = {}): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const fd = openSync(file, "a", 0o600);
	try {
		// Fix round 1 (2): the size before the write. A failed or short write, or a failed fsync, is cut back to it, so no
		// fragment is left for the next append to follow (that record's plan is caught by the late replay).
		const before = fstatSync(fd).size;
		try {
			const line = Buffer.from(`${JSON.stringify(r)}\n`);
			const n = (io.write ?? ((f, b) => writeSync(f, b)))(fd, line);
			if (n !== line.length) throw new Error(`short write (${n} of ${line.length} bytes)`);
			(io.fsync ?? fsyncSync)(fd);
		} catch (e) {
			ftruncateSync(fd, before); fsyncSync(fd); // throws in turn if even that fails: the caller then switches appends off
			throw e;
		}
	} finally { closeSync(fd); }
	chmodSync(file, 0o600);
}
/** Test seams for appendRecord (the self-test injects a failing write or fsync); production passes nothing. */
export type AppendIo = { write?: (fd: number, b: Buffer) => number; fsync?: (fd: number) => void };
/** Read the chain. `torn` names what is wrong at the first bad place (a last line cut short with no line end, or a line that
 *  is not a record); `records` are the good records before it and `validBytes` the length of the file up to and including
 *  their last line end (the start uses it to set a torn tail aside). A missing file is an empty chain. */
export function readChain(file: string): { records: AuditRecord[]; torn: string | null; validBytes: number; tail?: string } {
	if (!existsSync(file)) return { records: [], torn: null, validBytes: 0 };
	const buf = readFileSync(file);
	const records: AuditRecord[] = [];
	let pos = 0, line = 0;
	while (pos < buf.length) {
		const nl = buf.indexOf(0x0a, pos);
		line++;
		if (nl < 0) {
			const tail = buf.subarray(pos).toString("utf8");
			return { records, torn: `line ${line} is cut short (${buf.length - pos} bytes with no line end)`, validBytes: pos, tail };
		}
		let r: any;
		try { r = JSON.parse(buf.subarray(pos, nl).toString("utf8")); } catch { r = undefined; }
		if (!r || typeof r !== "object" || Array.isArray(r) || typeof r.seq !== "number" || typeof r.hash !== "string") {
			return { records, torn: `line ${line} is not an audit record`, validBytes: pos };
		}
		records.push(r);
		pos = nl + 1;
	}
	return { records, torn: null, validBytes: pos };
}

/** Load the broker's audit key from its Keychain text: PKCS#8 as PEM, or as base64 / base64url DER on one line (what
 *  audit-key.sh stores). Throws unless it is an Ed25519 private key. Never puts the text in an error message. */
export function loadAuditKey(text: string): KeyObject {
	const t = String(text ?? "").trim();
	let k: KeyObject;
	try {
		k = t.startsWith("-----") ? createPrivateKey({ key: t, format: "pem" })
			: createPrivateKey({ key: Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64"), format: "der", type: "pkcs8" });
	} catch { throw new Error("the audit key is not a PKCS#8 private key"); }
	if (k.asymmetricKeyType !== "ed25519") throw new Error("the audit key is not an Ed25519 key");
	return k;
}
/** The public half as SPKI PEM (what audit-key.sh writes to audit/key.pub). */
export const publicPem = (k: KeyObject): string => String(createPublicKey(k).export({ type: "spki", format: "pem" }));
/** Read audit/key.pub (SPKI PEM). Throws unless it is an Ed25519 public key. */
export function loadPublicKey(pemText: string): KeyObject {
	let k: KeyObject;
	try { k = createPublicKey({ key: String(pemText), format: "pem" }); } catch { throw new Error("key.pub is not an SPKI public key"); }
	if (k.asymmetricKeyType !== "ed25519") throw new Error("key.pub is not an Ed25519 key");
	return k;
}
/** True when the private key's public half is exactly this public key. */
export const keysMatch = (priv: KeyObject, pub: KeyObject): boolean =>
	(createPublicKey(priv).export({ type: "spki", format: "der" }) as Buffer).equals(pub.export({ type: "spki", format: "der" }) as Buffer);

/** Two kinds of check (final review I2b; this deliberately changes the plan's "stop at the first failure"):
 *  INTEGRITY: hash links, broker signatures and anchors. The walk stops at the first such failure (named by seq, with why):
 *   - seq runs 0, 1, 2… with no gap (a removed or reordered record); seq 0 is the genesis record and only it; a genesis or gap
 *     record carries no approval; a plan id has at most one record, and never one the genesis record says ended before;
 *   - prev is the previous record's hash; hash is the record's content; sig is the broker key's signature of the hash;
 *   - every anchor (from LOG.md) names a seq the chain holds, and that record's hash starts with the anchor's hash.
 *  APPROVAL PROOF: what approved each plan record. A failure is counted and listed per record (the first APPROVAL_FAILURES_LISTED
 *  seq numbers with why) and the walk goes on, so one unprovable approval (a passkey removed by hand, a broker rolled back)
 *  no longer hides every later hash, signature and anchor check:
 *   - a passkey approval: its origin is one of AUDIT_ORIGINS; its purpose is exactly approve:<plan>:<digest> of THIS record;
 *     the digest is planDigest of the record's own plan id, verb, resolved and summary; the credential is one of
 *     `credentials` (registered or retired); the owner's signature verifies (verifyStoredAssertion); and (F2) the key was
 *     registered, and not yet retired, when it approved (credentialTimeProblem);
 *   - a policy approval names one of the broker's policy paths, for a verb it may approve; an "unproven" one is a plan the
 *     genesis record names; an approval marked refused sits on a denied plan.
 *  Each approval failure has a kind (F1): "key-missing" (the passkey is in neither file: it cannot be checked) or
 *  "proof-failed" (anything else: NOT proven, what a rewrite by the broker key's holder leaves).
 *  `ok` is true only when nothing failed of any kind. A failure keeps `seq` and `why` (the integrity failure when there is
 *  one, else the first proof-failed record, else the first key-missing one) and adds `kind` ("integrity", "proof-failed" or
 *  "key-missing") and `approval_failures` ({ count, key_missing, proof_failed, first }); with approval failures alone the
 *  head, counts and anchors are given too: hash links, broker signatures and anchors are intact then.
 *  `pubKey`: the broker's public key (KeyObject or SPKI PEM). `credentials`: the passkeys' public keys (the store's, then the
 *  retired ones: an entry with `retired_at` is retired, and counted in `counts.retired` when it proves an approval).
 *  `opts.retiredError` (F3): why the retired file could not be read; named on the result as `retired_error`.
 *  Roadmap 3.3, memory records (outcome "memory"):
 *   - APPROVAL PROOF: the record's shape (entry ids consecutive across all memory records from m1, one hash each, digest =
 *     content_hash); an owner record is a passkey approval at the broker's origin ONLY whose purpose is exactly
 *     memory:<its sorted draft ids>:<its content_hash>, signed by a passkey registered (not yet retired) at the time; a Claude
 *     Code record is approval { via: "claude-code" } (the broker's signature is its proof); with the entries file given, the
 *     content_hash must equal batchHash of the written entries (kind, target, contents) (a content swapped under a kept owner assertion is
 *     proof-failed). Approval via "claude-code" on any other record is proof-failed.
 *     RSI R1 Task 2: a broker-rule record (a lesson suspended by the trial rule) is approval { via: "broker-rule", rule } with a
 *     known rule, no drafts and ONE entry id; with the file given that line must be a `suspend` by broker-rule, a suspend line
 *     under any other record and a reinstate line under a record that is not the owner's are proof-failed. Counted under
 *     `memory` and `memory_broker`. Approval via "broker-rule" on a plan record is an unknown kind (proof-failed).
 *   - INTEGRITY, with `opts.memory` (the entries file through the memory store's reader; controller ruling 1): the file must
 *     verify, every id and entry hash the memory records name must be the file's line at that place, and every line of the file
 *     must be covered by a record. A rewrite or an append without the broker is named by the seq of the record it disagrees
 *     with (or the last record). Without `opts.memory` the comparison is not done and the result says memory_file "not checked". */
export function verifyChain(records: readonly AuditRecord[], pubKey: KeyObject | string, credentials: readonly (Credential & { retired_at?: string })[], anchors: readonly Anchor[] = [],
	opts: { retiredError?: string | null; memory?: MemoryFileView | null } = {}): VerifyResult {
	const approvalFailures: ApprovalFailure[] = [];
	let approvalCount = 0, keyMissing = 0, proofFailed = 0;
	// F1: the first failure of each kind (the listed five may all be of the other kind).
	let firstProof: ApprovalFailure | null = null, firstMissing: ApprovalFailure | null = null;
	const failures = (): ApprovalFailures => ({ count: approvalCount, key_missing: keyMissing, proof_failed: proofFailed, first: approvalFailures.slice(0, APPROVAL_FAILURES_LISTED) });
	// F3: a retired file that could not be read is named on every result (an approval-proof problem, never integrity).
	const retiredError = opts.retiredError ? oneLine(opts.retiredError, 200) : null;
	const extra = retiredError ? { retired_error: retiredError } : {};
	let pub: KeyObject;
	try { pub = typeof pubKey === "string" ? loadPublicKey(pubKey) : pubKey; } catch (e: any) { return { ok: false, kind: "integrity", seq: -1, why: String(e?.message ?? e), approval_failures: failures(), ...extra }; }
	// Fix round 1 (8): genesis and gap records are counted apart from plan records with no approval ("none"). F3: `retired`
	// counts the passkey approvals proven only by a RETIRED credential (they rest on passkeys-retired.json).
	// Roadmap 3.3: `memory` counts memory records that prove out, `memory_owner` / `claude_code` by author (an owner's memory
	// confirmation is NOT counted under `passkey`, which stays the plans' passkey approvals).
	const counts: Record<string, number> = { records: records.length, passkey: 0, policy: 0, none: 0, unproven: 0, refused: 0, late: 0, genesis: 0, gap: 0, retired: 0, memory: 0, memory_owner: 0, claude_code: 0, memory_broker: 0 };
	// Roadmap 3.3: the memory file as given (null/undefined: not compared), the memory records' (seq, id, hash) in chain order,
	// and the next entry id a memory record must start at.
	const memFile = opts.memory ?? null;
	const memItems: { seq: number; id: string; hash: string }[] = [];
	let memNext = 1;
	const fail = (seq: number, why: string): VerifyResult => ({ ok: false, kind: "integrity", seq, why, approval_failures: failures(), ...extra });
	// Fix round 1 (1): the plans the genesis record names as passkey-approved but not final when the trail began: the ONLY
	// plans a record may show as "unproven", each once. And (4): every plan id in at most one record, never one that genesis
	// says ended before the trail.
	const g0 = (records[0]?.outcome === "genesis" ? records[0].resolved : null) as any;
	const unprovenOk = new Set<string>(Array.isArray(g0?.pending_unproven) ? g0.pending_unproven.filter((x: unknown) => typeof x === "string") : []);
	const endedBefore = new Set<string>(Array.isArray(g0?.plans) ? g0.plans.filter((x: unknown) => typeof x === "string") : []);
	const seen = new Set<string>();
	/** The approval-proof checks of one record that passed the integrity checks: null when it proves out (its kind counted),
	 *  else why not (nothing counted for it). */
	/** F1: a failure's kind; everything but a missing key is proof-failed. */
	const proof = (why: string) => ({ kind: "proof-failed" as const, why });
	/** Roadmap 3.3: the approval-proof checks of a memory record (see the header). Records its ids and hashes for the file
	 *  comparison whenever their shape is usable, whatever the approval's fate. */
	const memoryProblem = (r: AuditRecord): { kind: ApprovalFailureKind; why: string } | null => {
		const res = r.resolved as Partial<MemoryResolved> | null;
		const a = r.approval as any;
		if (r.plan !== null || r.verb !== "memory") return proof("a memory record that names a plan or another verb");
		const ids = Array.isArray(res?.ids) ? res!.ids : [], hashes = Array.isArray(res?.entry_hashes) ? res!.entry_hashes : [];
		if (!ids.length || ids.length !== hashes.length || !ids.every((x) => typeof x === "string" && MEMORY_ID_RE.test(x)) || !hashes.every((h) => typeof h === "string" && HEX64.test(h))) {
			return proof("a memory record without its entry ids and one entry hash per id");
		}
		const start = memNext;
		for (let i = 0; i < ids.length; i++) memItems.push({ seq: r.seq, id: ids[i], hash: hashes[i] });
		memNext = idNumber(ids[ids.length - 1]) + 1;
		if (!ids.every((x, i) => idNumber(x) === start + i)) return proof(`a memory record whose entry ids do not continue from m${start} in order`);
		const ch = res!.content_hash;
		if (typeof ch !== "string" || !HEX64.test(ch) || r.digest !== ch) return proof("a memory record whose content hash is missing or differs from its digest");
		/** With the file given: the content hash must be the written entries' own contents (checked after the approval, so a
		 *  moved hash on an owner record is named by its purpose first). Lines that differ from the record are an integrity
		 *  failure, named after the walk; this check needs the record's own lines. */
		const contentProblem = () => {
			if (!memFile || memFile.why) return null;
			const lines = ids.map((id) => memFile.entries[idNumber(id) - 1]);
			if (lines.every((l, i) => l && l.id === ids[i] && l.hash === hashes[i]) && batchHash(lines.map((l) => ({ kind: l!.kind, ...(l!.target !== undefined ? { target: l!.target } : {}), ...l!.content }))) !== ch) {
				return proof("the content hash does not match the contents of the entries written (content swapped under the record)");
			}
			return null;
		};
		/** RSI R1 Task 2, with the file given: the kinds only their own writer may write. A suspend line (and any broker-rule line)
		 *  only under a broker-rule record, whose one line must be exactly that; a reinstate line only under an owner record.
		 *  (Without the file, load()'s same pairing is the guard: the file a verify reads must load first.) */
		const kindProblem = () => {
			if (!memFile || memFile.why) return null;
			const lines = ids.map((id) => memFile.entries[idNumber(id) - 1]);
			if (!lines.every((l, i) => l && l.id === ids[i] && l.hash === hashes[i])) return null; // named by the file comparison after the walk
			const author = res!.author;
			if (author === "broker-rule") {
				const l = lines[0]!;
				if (lines.length !== 1 || l.kind !== "suspend" || (l.author !== undefined && l.author !== "broker-rule")) return proof("a broker-rule approval over a line that is not one suspend line by broker-rule");
				return null;
			}
			if (lines.some((l) => l!.kind === "suspend" || l!.author === "broker-rule")) return proof(`a suspend line under a ${author === "owner" ? "owner" : "Claude Code"} record: only the broker's rule writes one`);
			if (author !== "owner" && lines.some((l) => l!.kind === "reinstate")) return proof("a reinstate line under a record that is not the owner's");
			return null;
		};
		if (res!.author === "broker-rule") {
			if (!a || a.via !== "broker-rule" || !isBrokerRule(a.rule)) return proof("a broker-rule memory record without a broker-rule approval naming a known rule (trial-floor, trial-harm)");
			if (res!.drafts !== undefined || ids.length !== 1) return proof("a broker-rule memory record with draft ids or more than one entry");
			const kp = kindProblem();
			if (kp) return kp;
			const cp = contentProblem();
			if (cp) return cp;
			counts.memory++; counts.memory_broker++;
			return null;
		}
		if (res!.author === "claude-code") {
			if (!a || a.via !== "claude-code" || res!.drafts !== undefined) return proof("a Claude Code memory record with another approval or with drafts");
			const kp = kindProblem();
			if (kp) return kp;
			const cp = contentProblem();
			if (cp) return cp;
			counts.memory++; counts.claude_code++;
			return null;
		}
		if (res!.author !== "owner") return proof("a memory record whose author is neither the owner, Claude Code nor the broker's rule");
		if (!a || a.via !== "passkey") return proof("an owner memory record without the owner's passkey approval");
		if (a.origin !== MEMORY_ORIGIN) return proof(`an owner memory confirmation at origin ${oneLine(a.origin, 60)}: only the broker's origin confirms memory`);
		const drafts = Array.isArray(res!.drafts) ? res!.drafts : [];
		if (!drafts.length || !drafts.every((d) => typeof d === "string" && DRAFT_ID_RE.test(d)) || drafts.join(",") !== sortDraftIds(drafts).join(",")) return proof("an owner memory record without its sorted draft ids");
		if (a.purpose !== memoryPurpose(drafts, ch)) return proof("the approval's purpose is not memory:<drafts>:<content_hash> of this record (a swapped or moved confirmation)");
		const cred = credentials.find((c) => c.id === a.credential);
		if (!cred) return { kind: "key-missing", why: `the confirming passkey is not registered and not in the retired file${retiredError ? " (the retired passkey file could not be read)" : ""}` };
		if (!verifyStoredAssertion({ authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature }, cred, a.purpose, a.nonce, a.origin)) {
			return proof("the owner's passkey signature does not verify for this memory batch");
		}
		const t = [a.approved_at, r.at].find((x) => typeof x === "string" && Number.isFinite(Date.parse(x))) ?? null;
		const tp = credentialTimeProblem(cred, t);
		if (tp) return tp;
		const kp = kindProblem();
		if (kp) return kp;
		const cp = contentProblem();
		if (cp) return cp;
		counts.memory++; counts.memory_owner++;
		if (cred.retired_at !== undefined) counts.retired++;
		return null;
	};
	const approvalProblem = (r: AuditRecord, genesis: boolean): { kind: ApprovalFailureKind; why: string } | null => {
		if (r.outcome === "memory") return memoryProblem(r);
		const a = r.approval as Approval;
		if (!a || typeof a !== "object") return proof("no approval field");
		// Fix round 1 (6): an approval kept from a plan refused at run time (outcome denied: nothing ran).
		const refused = (a as any).refused === true;
		if (refused && r.outcome !== "denied") return proof("an approval marked refused on a plan that was not denied");
		if (a.via === "passkey") {
			if (!AUDIT_ORIGINS.includes(a.origin)) return proof(`approval origin ${oneLine(a.origin, 60)} is not one of the known origins`);
			if (typeof r.plan !== "string" || typeof r.digest !== "string" || !HEX64.test(r.digest)) return proof("a passkey approval on a record with no plan or digest");
			if (a.purpose !== `approve:${r.plan}:${r.digest}`) return proof("the approval's purpose is not approve:<plan>:<digest> of this record (a swapped or moved approval)");
			// A refused plan's content may differ from what was approved (that is one reason the broker refuses: the binding
			// check); the owner's signature still proves which digest of THIS plan id was approved, and nothing ran.
			if (!refused && planDigest({ id: r.plan, verb: String(r.verb), resolved: r.resolved, summary: r.summary }) !== r.digest) return proof("the digest does not match the record's plan content");
			const cred = credentials.find((c) => c.id === a.credential);
			if (!cred) return { kind: "key-missing", why: `the approving passkey is not registered and not in the retired file${retiredError ? " (the retired passkey file could not be read)" : ""}` };
			const raw = { authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature };
			if (!verifyStoredAssertion(raw, cred, a.purpose, a.nonce, a.origin)) return proof("the owner's passkey signature does not verify for this plan's digest");
			// F2: the key must have been registered, and not yet retired, when it approved. The approval's own time when the
			// record carries it; else (records written before F2) the plan's end, then the record's time: both are at or after
			// the approval, so a retired key's bound may refuse an old approval wrongly (never accept one wrongly), and the
			// registration bound stays sound.
			const t = [a.approved_at, r.finished_at, r.at].find((x) => typeof x === "string" && Number.isFinite(Date.parse(x))) ?? null;
			const tp = credentialTimeProblem(cred, t);
			if (tp) return tp;
			counts.passkey++;
			if (cred.retired_at !== undefined) counts.retired++;
		} else if (a.via === "policy") {
			if (typeof a.rule !== "string") return proof("a policy approval with no rule");
			// Fix round 1 (5): only the broker's real policy paths, each for its own verbs.
			const id = String((a as any).rule_id);
			if (!Object.hasOwn(POLICY_RULES, id)) return proof(`policy rule ${oneLine((a as any).rule_id, 40)} is not one of the broker's policy paths`);
			if (!POLICY_RULES[id](String(r.verb))) return proof(`policy rule ${oneLine(id, 40)} cannot approve ${oneLine(r.verb, 40)}: it needs the owner's passkey`);
			counts.policy++;
		} else if (a.via === "unproven") {
			if (typeof r.plan !== "string" || !unprovenOk.has(r.plan)) return proof("an approval without its assertion on a plan the genesis record does not name as approved before the trail");
			unprovenOk.delete(r.plan);
			counts.unproven++;
		} else if (a.via === "none") { if (genesis) counts.genesis++; else if (r.outcome !== "gap") counts.none++; }
		else return proof(`unknown approval kind ${oneLine((a as any).via, 30)}`);
		if (refused) counts.refused++;
		return null;
	};
	for (let i = 0; i < records.length; i++) {
		const r = records[i];
		const seq = typeof r?.seq === "number" ? r.seq : i;
		if (!r || typeof r !== "object") return fail(i, "not a record");
		if (r.v !== 1) return fail(seq, `unknown record version ${String(r.v).slice(0, 20)}`);
		if (r.seq !== i) return fail(seq, `seq ${r.seq} where seq ${i} belongs: a record is missing or out of order`);
		if (r.prev !== (i === 0 ? ZERO_HASH : records[i - 1].hash)) return fail(seq, "prev is not the previous record's hash");
		if (typeof r.hash !== "string" || recordHash(r) !== r.hash) return fail(seq, "hash does not match the record's content (the record was changed)");
		let sigOk = false;
		try { sigOk = typeof r.sig === "string" && verify(null, Buffer.from(r.hash, "hex"), pub, Buffer.from(r.sig, "base64url")); } catch { sigOk = false; }
		if (!sigOk) return fail(seq, "the broker's signature does not verify");
		const genesis = r.outcome === "genesis";
		if ((i === 0) !== genesis || (genesis && r.plan !== null)) return fail(seq, i === 0 ? "seq 0 is not the genesis record" : "a genesis record after seq 0");
		if ((genesis || r.outcome === "gap") && (r.approval as any)?.via !== "none") return fail(seq, `a ${r.outcome} record carries an approval`);
		if (typeof r.plan === "string") {
			if (seen.has(r.plan)) return fail(seq, `plan ${oneLine(r.plan, 50)} already has a record: a plan is recorded once`);
			if (endedBefore.has(r.plan)) return fail(seq, `plan ${oneLine(r.plan, 50)} ended before the trail (the genesis record names it)`);
			seen.add(r.plan);
		}
		const problem = approvalProblem(r, genesis);
		if (problem !== null) {
			const f: ApprovalFailure = { seq, why: problem.why, kind: problem.kind };
			approvalCount++;
			if (problem.kind === "key-missing") { keyMissing++; firstMissing ??= f; } else { proofFailed++; firstProof ??= f; }
			if (approvalFailures.length < APPROVAL_FAILURES_LISTED) approvalFailures.push(f);
		}
		if (r.late === true) counts.late++;
		if (r.outcome === "gap") counts.gap++;
	}
	for (const an of [...anchors].sort((x, y) => x.seq - y.seq)) {
		if (an.seq >= records.length) return fail(an.seq, `the anchor of ${an.at} names seq ${an.seq}, but the chain ends at seq ${records.length - 1} (records removed from the end?)`);
		if (!records[an.seq].hash.startsWith(an.hash)) return fail(an.seq, `the hash differs from the anchor of ${an.at}`);
	}
	// Roadmap 3.3 (controller ruling 1): the memory records against entries.jsonl, both ways. Integrity: the file is what the
	// broker wrote and signed for, or it is not.
	if (memFile) {
		const lastSeq = records.length ? records.length - 1 : -1;
		const at = memItems.length ? memItems[memItems.length - 1].seq : lastSeq;
		if (memFile.why) return fail(at, `the memory file entries.jsonl does not verify (${oneLine(memFile.why, 200)})`);
		for (let k = 0; k < memItems.length; k++) {
			const it = memItems[k], f = memFile.entries[k];
			if (!f) return fail(it.seq, `the audit record names ${it.id}, but entries.jsonl holds only ${memFile.entries.length} entr${memFile.entries.length === 1 ? "y" : "ies"} (lines removed or the file replaced?)`);
			if (f.id !== it.id || f.hash !== it.hash) return fail(it.seq, `entry ${oneLine(f.id, 20)} in entries.jsonl differs from what the audit record holds for ${it.id} (the file was rewritten)`);
		}
		if (memFile.entries.length > memItems.length) return fail(lastSeq, `entries.jsonl holds ${oneLine(memFile.entries[memItems.length].id, 20)}${memFile.entries.length - memItems.length > 1 ? " and later entries" : ""}, which no audit memory record covers (written without the broker's record)`);
	}
	const memoryFile: MemoryFileCheck = memFile ? "checked" : "not checked";
	const last = records[records.length - 1];
	const head = last ? { seq: last.seq, hash: last.hash } : null;
	if (approvalCount) {
		// F1: a proof-failed record anywhere makes the whole result proof-failed (the alarm is never hidden behind a benign kind).
		const f0 = (firstProof ?? firstMissing)!;
		return { ok: false, kind: f0.kind, seq: f0.seq, why: f0.why, head, counts, anchors: anchors.length, memory_file: memoryFile, approval_failures: failures(), ...extra };
	}
	return { ok: true, head, counts, anchors: anchors.length, memory_file: memoryFile, ...extra };
}

/** The anchor's LOG.md text (logmd adds "**HH:MM " in front): "Audit anchor** (broker): seq <n> hash <first 16 hex>". */
export const anchorText = (head: { seq: number; hash: string }): string => `Audit anchor** (broker): seq ${head.seq} hash ${head.hash.slice(0, 16)}`;
const ANCHOR_RE = /^\*\*([0-2]\d):([0-5]\d) Audit anchor\*\* \(broker\): seq (\d{1,12}) hash ([0-9a-f]{16})$/;
const DAY_RE = /^## (\d{4}-\d{2}-\d{2})\s*$/;
/** Every anchor in LOG.md's text, with its local time ("YYYY-MM-DDTHH:MM" from the day heading above it). Only WHOLE lines
 *  of exactly the anchor's form count, so text inside another entry (a plan summary, guest words) can never forge one: every
 *  logmd entry starts with "**HH:MM " and its own title, and is flattened to one line. */
export function parseAnchors(logmdText: string): Anchor[] {
	const out: Anchor[] = [];
	let day = "";
	for (const line of String(logmdText ?? "").split("\n")) {
		const d = DAY_RE.exec(line);
		if (d) { day = d[1]; continue; }
		const m = ANCHOR_RE.exec(line.replace(/\r$/, ""));
		if (m && day) out.push({ seq: Number(m[3]), hash: m[4], at: `${day}T${m[1]}:${m[2]}` });
	}
	return out;
}

/** The plan files of a plans directory (p-*.json), parsed; unreadable ones are skipped (plans.ts names them in its log). */
export function readPlanFiles(planDir: string): PlanLike[] {
	if (!existsSync(planDir)) return [];
	return readdirSync(planDir).filter((f) => /^p-[a-z0-9]{10,40}\.json$/.test(f)).flatMap((f) => {
		try { const p = JSON.parse(readFileSync(join(planDir, f), "utf8")); return p && typeof p === "object" && typeof p.id === "string" ? [p as PlanLike] : []; } catch { return []; }
	});
}
/** The genesis record (seq 0, Ruling I): the plans that had ended before the trail began, by final status, and their ids.
 *  A plan counts as "ended before" when it is final and carries no final_at stamp (plans.ts stamps every final transition
 *  since this change); a stamped plan is always recorded (live or by the late replay), never folded into genesis. */
export function genesisRecord(planDir: string, now: Date = new Date()): UnsealedRecord {
	const plans = readPlanFiles(planDir);
	const before = plans.filter((p) => FINAL_STATUSES.has(p.status) && !p.final_at);
	const counts: Record<string, number> = {};
	for (const p of before) counts[p.status] = (counts[p.status] ?? 0) + 1;
	const open = plans.filter((p) => !FINAL_STATUSES.has(p.status)).length;
	// Fix round 1 (1): plans not folded into genesis whose approval is a passkey with no kept assertion (approved before this
	// code; recorded later, live or late). Only these may ever show as "unproven" (verifyChain).
	const beforeIds = new Set(before.map((p) => p.id));
	const pendingUnproven = plans.filter((p) => !beforeIds.has(p.id) && approvalOf(p).via === "unproven").map((p) => p.id).sort();
	return {
		v: 1, seq: 0, at: now.toISOString(), prev: ZERO_HASH, plan: null, verb: null, digest: null,
		summary: `genesis: ${before.length} plan(s) had ended before the audit trail began; ${open} not final then`,
		resolved: { counts, ended_before: before.length, open, plans: before.map((p) => p.id).sort(), pending_unproven: pendingUnproven },
		approval: { via: "none" }, outcome: "genesis", exit: null, final_line: "", finished_at: null,
	};
}
/** The plan ids the chain already covers: every record's plan, plus the genesis record's list. */
export function coveredIds(records: readonly AuditRecord[]): Set<string> {
	const ids = new Set<string>();
	for (const r of records) {
		if (typeof r.plan === "string") ids.add(r.plan);
		const g = (r.outcome === "genesis" ? (r.resolved as any)?.plans : null);
		if (Array.isArray(g)) for (const id of g) if (typeof id === "string") ids.add(id);
	}
	return ids;
}
/** Late replay at start (Ruling G): every FINAL plan whose file exists and that the chain does not cover is appended, in the
 *  order the plans finished (finishedAtOf, then id), marked late: true. A plan id named by `referenced` (the activity log) that
 *  the chain does not cover and whose file is gone gets a `gap` record instead. Needs a chain that starts with its genesis
 *  record (the caller writes it first). Returns how many records of each kind were appended. */
export function replayLate(planDir: string, file: string, privateKey: KeyObject, opts: { scrub?: (t: string) => string; now?: () => Date; referenced?: readonly string[] } = {}): { appended: number; gaps: number } {
	const now = opts.now ?? (() => new Date());
	const { records, torn } = readChain(file);
	if (torn) throw new Error(`the audit chain is damaged (${torn}): late replay not run`);
	if (!records.length) throw new Error("the audit chain has no genesis record: late replay not run");
	const covered = coveredIds(records);
	let head = records[records.length - 1], appended = 0, gaps = 0;
	const add = (u: UnsealedRecord) => { const s = sealRecord(u, privateKey); appendRecord(file, s); head = s; covered.add(String(u.plan)); };
	const plans = readPlanFiles(planDir);
	const late = plans.filter((p) => FINAL_STATUSES.has(p.status) && PLAN_ID_RE.test(p.id) && !covered.has(p.id))
		.sort((a, b) => String(finishedAtOf(a) ?? "").localeCompare(String(finishedAtOf(b) ?? "")) || a.id.localeCompare(b.id));
	for (const p of late) { add(buildRecord(p, head.hash, head.seq + 1, now(), { scrub: opts.scrub, late: true })); appended++; }
	const files = new Set(plans.map((p) => p.id));
	for (const id of [...new Set(opts.referenced ?? [])].sort()) {
		if (!PLAN_ID_RE.test(id) || covered.has(id) || files.has(id) || existsSync(join(planDir, `${id}.json`))) continue;
		add({ v: 1, seq: head.seq + 1, at: now().toISOString(), prev: head.hash, plan: id, verb: null, digest: null,
			summary: "gap: another record names this plan, but its plan file is gone and it has no audit record", resolved: null,
			approval: { via: "none" }, outcome: "gap", exit: null, final_line: "", finished_at: null, late: true });
		gaps++;
	}
	return { appended, gaps };
}
/** Plan ids the per-VM activity log names (STATE_DIR/activity/*.jsonl) in records written after `since` (ISO): the "elsewhere"
 *  a gap is judged against. Damaged lines are skipped. */
export function activityPlanIds(stateDir: string, since: string): string[] {
	const dir = join(stateDir, "activity");
	if (!existsSync(dir)) return [];
	const ids = new Set<string>();
	for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
		let text = "";
		try { text = readFileSync(join(dir, f), "utf8"); } catch { continue; }
		for (const line of text.split("\n")) {
			try { const r = JSON.parse(line); if (r && PLAN_ID_RE.test(String(r.plan)) && String(r.at ?? "") > since) ids.add(r.plan); } catch { /* skipped */ }
		}
	}
	return [...ids];
}

/** The local day of a moment, YYYY-MM-DD, as LOG.md's day headings are. */
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** The hour (local) of the daily anchor: the daily digest's hour (09:00). */
export const ANCHOR_HOUR = 9;

export type AuditDeps = {
	/** STATE_DIR/audit/chain.jsonl (the self-test passes a scratch path). */
	file: string;
	/** STATE_DIR/audit/key.pub (SPKI PEM written by audit-key.sh). */
	pubFile: string;
	/** The broker's key from the Keychain (loadAuditKey), or null: then nothing is appended and the status says why. */
	key: KeyObject | null;
	/** Why there is no key, when key is null (shown by /v1/audit). */
	keyNote?: string;
	/** The plans directory (STATE_DIR/plans). */
	planDir: string;
	/** The broker's scrubber, for final_line. */
	scrub?: (t: string) => string;
	/** Append one LOG.md entry (the broker's logmd). Resolves true when written. */
	logmd?: (text: string) => Promise<boolean | void>;
	/** LOG.md's text (for the anchors); "" when it cannot be read. */
	logText?: () => string;
	/** Plan ids named elsewhere (activityPlanIds), for gap records. */
	referenced?: (since: string) => string[];
	now?: () => Date;
	/** Test seam (fix round 1, 2): appendRecord's write and fsync; production passes nothing. */
	appendIo?: AppendIo;
	/** Where errors go (default console.error with a time stamp). */
	warn?: (line: string) => void;
	/** F4: how long a full verify may be reused while nothing it read has changed (default VERIFY_CACHE_MS; 0 = never). */
	verifyCacheMs?: number;
	/** Roadmap 3.3: the incident memory's entries file through the memory store's own reader (broker.ts memoryFileView), for
	 *  the verify's comparison (controller ruling 1). Absent: the verify says memory_file "not checked". A throw is read as a
	 *  file that does not verify. */
	memory?: () => MemoryFileView;
};
/** F4: a full verify (/v1/audit?verify=1, the approval page's footer) is reused for at most this long, and only while the
 *  chain file (size, mtime, inode), key.pub, the passkeys it was given (store and retired, as read), the retired file's
 *  error and LOG.md's anchors are all as they were. */
export const VERIFY_CACHE_MS = 10 * 60_000;

/** The broker's audit trail: start() (key check, a torn tail set aside, genesis, late replay, last anchor), onPlanFinal(p) (one
 *  record per plan, idempotent), tick() (the daily anchor at ANCHOR_HOUR) and view() for GET /v1/audit. Never throws out of
 *  onPlanFinal or tick: an audit failure must never stop a plan from settling (the late replay catches it at the next start). */
/** The approval of a record as GET /v1/audit serves it (no assertion blobs). Fix round 1 of roadmap 3.2 Task 3 (Task 2's
 *  deferred minor): a policy approval carries its `rule_id`, and an approval kept from a plan refused at run time says
 *  `refused: true`. Exported for the self-test. */
export function lightApproval(a: Approval | undefined | null): Record<string, unknown> {
	const refused = (a as any)?.refused === true ? { refused: true } : {};
	return a?.via === "passkey" ? { via: a.via, origin: a.origin, passkey_id: `${String(a.credential).slice(0, 8)}…`, ...refused }
		: a?.via === "policy" ? { via: a.via, rule: a.rule, rule_id: (a as any).rule_id, ...(typeof (a as any).sealed === "boolean" ? { sealed: (a as any).sealed } : {}), ...refused }
		: a?.via === "unproven" ? { via: a.via, by: (a as any).by }
		: a?.via === "claude-code" ? { via: "claude-code" }
		: a?.via === "broker-rule" ? { via: "broker-rule", rule: isBrokerRule((a as any).rule) ? (a as any).rule : "unknown" } : { via: a?.via ?? "none" };
}
/** Final review I3: a memory record's facts for the light view (the agent's Audit tab, agent_audit, the CLI): who wrote it, the
 *  first and last entry id and how many, from the record's `resolved` (no entry text, no assertion). Empty for any other record
 *  or a memory record of another shape (the verifier, not the view, judges those). */
export function lightMemory(r: AuditRecord): { memory?: { author: "owner" | "claude-code" | "broker-rule"; first: string; last: string; count: number } } {
	const res = (r as any)?.resolved;
	if (r?.outcome !== "memory" || !res || typeof res !== "object") return {};
	const ids = Array.isArray(res.ids) ? res.ids.filter((x: unknown) => typeof x === "string" && /^m[1-9]\d{0,8}$/.test(x)) : [];
	if (!ids.length || (res.author !== "owner" && res.author !== "claude-code" && res.author !== "broker-rule")) return {};
	return { memory: { author: res.author, first: ids[0], last: ids[ids.length - 1], count: ids.length } };
}
export function createAudit(d: AuditDeps) {
	const now = d.now ?? (() => new Date());
	const warn = d.warn ?? ((l: string) => console.error(`${new Date().toISOString()} audit: ${l}`));
	let head: { seq: number; hash: string } | null = null;
	let count = 0;
	/** Roadmap 3.3 fix round 1: the highest memory entry number the chain's records cover (null: unknown, the chain is torn
	 *  or unread). Kept by readState and append. */
	let memCovered: number | null = null;
	/** Roadmap 3.3 fix round 2 (N1): the chain was read whole and intact from an existing file at start (see start()). */
	let memWhole = false;
	const covered = new Set<string>();
	// Why nothing is appended (no key, a key that does not match key.pub, a damaged chain), or null while appending works.
	let off: string | null = d.key ? null : (d.keyNote ?? "no audit key");
	const notes: string[] = [];
	let lastAnchorDay = "", anchoredSinceStart = false, started = false;
	// F4: the last full verify and what it read (see VERIFY_CACHE_MS); `runs` counts real verifies (for the self-test).
	let verifyCache: { key: string; at: number; result: unknown } | null = null, verifyRuns = 0;
	const verifyCacheMs = d.verifyCacheMs ?? VERIFY_CACHE_MS;

	function readState() {
		const c = readChain(d.file);
		count = c.records.length;
		// Roadmap 3.3 fix round 1 (I2): how far the trail covers the memory file (null while the chain has a torn line).
		memCovered = c.torn ? null : memoryCoveredOf(c.records);
		const last = c.records[c.records.length - 1];
		head = last ? { seq: last.seq, hash: last.hash } : null;
		covered.clear();
		for (const id of coveredIds(c.records)) covered.add(id);
		return c;
	}
	/** Write the anchor line for the current head (once a day). */
	function anchor(why: string) {
		if (!head || !d.logmd) return;
		const day = localDay(now());
		lastAnchorDay = day; anchoredSinceStart = true;
		const h = head;
		Promise.resolve(d.logmd(anchorText(h))).then((ok) => { if (ok === false) { if (lastAnchorDay === day) lastAnchorDay = ""; warn(`the anchor line (${why}) was not written to LOG.md`); } })
			.catch(() => { if (lastAnchorDay === day) lastAnchorDay = ""; warn(`the anchor line (${why}) was not written to LOG.md`); });
	}
	function append(u: UnsealedRecord) {
		const s = sealRecord(u, d.key!);
		try { appendRecord(d.file, s, d.appendIo); }
		catch (e: any) {
			// Fix round 1 (2): appendRecord cut the file back to its size before the write. Re-read to be sure: a chain that is
			// not exactly what it was (a fragment left, a record lost) switches appends off until the owner looks.
			const msg = `an append failed (${oneLine(e?.message ?? e, 120)})`;
			let intact = false;
			try { const c = readChain(d.file); intact = !c.torn && c.records.length === count && (count === 0 || c.records[count - 1].hash === head?.hash); } catch { intact = false; }
			// Fix round 1 of 3.3 (I2.4): a memory record is never replayed; its entries are cut back by the broker instead.
			if (intact) notes.push(u.outcome === "memory" ? `${msg}; the chain was cut back intact, and the memory entries it was for were cut back from entries.jsonl`
				: `${msg}; the chain was cut back intact, and the plan is recorded by the late replay at the next start`);
			else { off = `${msg} and the chain is not intact after it: nothing more is appended until the owner repairs it`; warn(off); }
			throw e;
		}
		head = { seq: s.seq, hash: s.hash }; count++;
		if (s.outcome === "memory") memCovered = Math.max(memCovered ?? 0, memoryCoveredOf([s]));
		if (typeof s.plan === "string") covered.add(s.plan);
		// The first append after a start writes the day's anchor if none was written today.
		if (!anchoredSinceStart && lastAnchorDay !== localDay(now())) anchor("first record since the broker started");
	}

	function start() {
		started = true;
		// Roadmap 3.3 fix round 2 (N1): the chain counts as WHOLE for the memory repair only when it was read from an existing,
		// non-empty file, with no torn line, and every record links (seq, prev, hash) to the one before, BEFORE anything this
		// start does (a fresh genesis, a torn tail set aside, a late replay). A missing, empty, torn or broken chain must never
		// be taken as "covers fewer entries", or the repair would cut entries it does cover.
		// Task 3 (Task 2 review minor): nor when LOG.md's last anchor names a seq above the chain's head: the chain was rolled
		// back across a daily anchor (restored from an older backup), so the records past the head, which may cover entries the
		// file holds, are missing. Unreadable anchors count as none (the other rules still apply).
		try {
			const pre = readChain(d.file);
			const headSeq = pre.records.length ? pre.records[pre.records.length - 1].seq : -1;
			let anchorHigh = -1;
			try { for (const a of parseAnchors(d.logText?.() ?? "")) anchorHigh = Math.max(anchorHigh, a.seq); } catch { anchorHigh = -1; }
			memWhole = statSync(d.file).size > 0 && !pre.torn && chainLinked(pre.records) && anchorHigh <= headSeq;
		} catch { memWhole = false; }
		try {
			const anchors = parseAnchors(d.logText?.() ?? "");
			const lastA = anchors[anchors.length - 1];
			if (lastA) lastAnchorDay = lastA.at.slice(0, 10);
		} catch { /* no anchors known */ }
		if (!d.key) { try { readState(); } catch { /* the view says what it can */ } return; }
		// The private key must be the pair of key.pub (written by audit-key.sh), or every record would fail verification.
		if (existsSync(d.pubFile)) {
			try { if (!keysMatch(d.key, loadPublicKey(readFileSync(d.pubFile, "utf8")))) off = "the audit key in the Keychain does not match audit/key.pub: nothing is appended (run audit-key.sh check)"; }
			catch (e: any) { off = `audit/key.pub cannot be read (${oneLine(e?.message ?? e, 120)}): nothing is appended`; }
		} else notes.push("audit/key.pub is missing: the chain is signed, but nothing on disk can verify it until audit-key.sh writes key.pub");
		if (off) { warn(off); try { readState(); } catch { /* view only */ } return; }
		try {
			let c = readChain(d.file);
			if (c.torn && c.tail !== undefined) {
				// A last line cut short (a crash inside the one write). If it is a whole, valid record that only lacks its line
				// end, the line end is added; otherwise the fragment is set aside in a file of its own (reported, never dropped
				// silently) and the chain is cut back to its last whole line. That plan is then caught by the late replay.
				let whole: AuditRecord | undefined;
				try { whole = JSON.parse(c.tail); } catch { whole = undefined; }
				const prevHash = c.records.length ? c.records[c.records.length - 1].hash : ZERO_HASH;
				const pub = createPublicKey(d.key);
				const sigOk = (r: AuditRecord) => { try { return typeof r.sig === "string" && verify(null, Buffer.from(r.hash, "hex"), pub, Buffer.from(r.sig, "base64url")); } catch { return false; } };
				const fits = !!whole && typeof whole === "object" && whole.seq === c.records.length && whole.prev === prevHash
					&& typeof whole.hash === "string" && recordHash(whole) === whole.hash && sigOk(whole);
				if (fits) {
					const fd = openSync(d.file, "a", 0o600);
					try { writeSync(fd, "\n"); fsyncSync(fd); } finally { closeSync(fd); }
					notes.push(`the last record (seq ${whole!.seq}) lacked its line end; it was completed`);
				} else {
					const aside = `${d.file}.torn-${now().toISOString().replace(/[:.]/g, "")}`;
					writeFileSync(aside, c.tail, { mode: 0o600 });
					const fd = openSync(d.file, "r+");
					try { ftruncateSync(fd, c.validBytes); fsyncSync(fd); } finally { closeSync(fd); }
					const msg = `the chain's last line was cut short (${c.torn}); the fragment was set aside in ${aside.split("/").pop()} and the chain cut back to seq ${c.records.length - 1}`;
					notes.push(msg); warn(msg);
					void Promise.resolve(d.logmd?.(`Audit chain repaired** (broker): ${msg}. The plan it was for is recorded again by the late replay.`)).catch(() => {});
				}
				c = readChain(d.file);
			}
			if (c.torn) { off = `the audit chain is damaged (${c.torn}): nothing is appended until the owner repairs it`; warn(off); readState(); return; }
			readState();
			if (!count) {
				// Fix round 1 (3): LOG.md names anchors, so a chain existed: a missing or empty chain.jsonl is a loss to look into,
				// never a reason to start a fresh chain silently.
				const anchors = parseAnchors(d.logText?.() ?? "");
				if (anchors.length) {
					const last = anchors[anchors.length - 1];
					off = `the audit chain file is missing or empty, but LOG.md holds ${anchors.length} anchor(s) (the last: seq ${last.seq} on ${last.at}): no new chain is started; restore chain.jsonl from a backup, or move the anchors aside with the owner's OK`;
					warn(off);
					void Promise.resolve(d.logmd?.(`Audit chain missing** (broker): chain.jsonl is missing or empty while LOG.md holds ${anchors.length} anchor(s); nothing is recorded until the owner restores it.`)).catch(() => {});
					return;
				}
				append(genesisRecord(d.planDir, now()));
			}
			const genesisAt = (readChain(d.file).records[0]?.at) ?? "";
			const r = replayLate(d.planDir, d.file, d.key, { scrub: d.scrub, now, referenced: d.referenced?.(genesisAt) ?? [] });
			readState();
			if (r.appended || r.gaps) {
				notes.push(`late replay at start: ${r.appended} record(s) for plans that ended without one${r.gaps ? `, ${r.gaps} gap record(s)` : ""}`);
				// The replay appended outside append(): the first-record-since-start anchor is written here instead.
				if (!anchoredSinceStart && lastAnchorDay !== localDay(now())) anchor("late replay at start");
			}
		} catch (e: any) { off = `the audit start failed (${oneLine(e?.message ?? e, 160)}): nothing is appended`; warn(off); }
	}
	/** One record for a plan that reached a final status. Idempotent: a plan the chain already covers appends nothing. */
	function onPlanFinal(p: PlanLike) {
		try {
			if (!started || off || !d.key || !p || !FINAL_STATUSES.has(p.status) || covered.has(p.id)) return;
			append(buildRecord(p, head?.hash ?? ZERO_HASH, head ? head.seq + 1 : 0, now(), { scrub: d.scrub }));
		} catch (e: any) { warn(`no record for plan ${oneLine(p?.id, 60)} (${oneLine(e?.message ?? e, 160)}); the late replay at the next start adds it`); }
	}
	/** Every minute: the daily anchor at or after ANCHOR_HOUR local, once a day. */
	function tick() {
		try { const t = now(); if (!off && head && t.getHours() >= ANCHOR_HOUR && lastAnchorDay !== localDay(t)) anchor("daily"); } catch { /* next minute */ }
	}
	/** GET /v1/audit: head, count, the last `n` records (light: the assertion blobs are left out; the chain file keeps them),
	 *  and, with `verify`, verifyChain over the whole file with key.pub, the passkey store and LOG.md's anchors.
	 *  `verifyWith.retiredError` (F3): why the retired passkey file could not be read (named on the result). F4: the verify is
	 *  reused while its inputs are unchanged, for at most verifyCacheMs. */
	function view(n = 20, verifyWith?: { credentials: readonly (Credential & { retired_at?: string })[]; retiredError?: string | null }) {
		// F4: the chain's stat BEFORE it is read, so a record appended in between changes the key (never a stale hit).
		const stamp = (f: string) => { try { const st = statSync(f); return `${st.size}:${st.mtimeMs}:${st.ino}`; } catch { return "none"; } };
		const chainStamp = verifyWith ? stamp(d.file) : "";
		const c = readChain(d.file);
		const light = c.records.slice(-n).map((r) => {
			const approval = lightApproval(r.approval as Approval);
			return { seq: r.seq, at: r.at, plan: r.plan, verb: r.verb, digest: r.digest, summary: r.summary, outcome: r.outcome, exit: r.exit,
				final_line: r.final_line, finished_at: r.finished_at, late: r.late === true, approval, hash: r.hash, ...lightMemory(r) };
		});
		const last = c.records[c.records.length - 1];
		const out: Record<string, unknown> = {
			key: !!d.key, appending: !!d.key && !off, ...(off ? { note: off } : {}), notes: [...notes],
			head: last ? { seq: last.seq, hash: last.hash } : null, count: c.records.length, torn: c.torn, records: light.reverse(),
		};
		if (verifyWith) {
			let pubText: string | null = null;
			try { pubText = readFileSync(d.pubFile, "utf8"); } catch { pubText = null; }
			const anchors = parseAnchors(d.logText?.() ?? "");
			const retiredError = verifyWith.retiredError ?? null;
			// Roadmap 3.3: the memory file as the store reads it, part of the cache key (a rewritten entries.jsonl is never hidden
			// behind a cached "ok").
			let mem: MemoryFileView | null = null;
			if (d.memory) { try { mem = d.memory(); } catch (e: any) { mem = { entries: [], why: oneLine(e?.message ?? e, 200) || "unreadable" }; } }
			const key = createHash("sha256").update(JSON.stringify([chainStamp, pubText,
				verifyWith.credentials.map((x) => [x.id, x.spki, x.alg, x.created ?? null, x.retired_at ?? null]), retiredError, anchors,
				mem ? [mem.why, mem.entries.map((x) => [x.id, x.hash])] : null])).digest("hex");
			const t = now().getTime();
			if (verifyCache && verifyCache.key === key && t - verifyCache.at >= 0 && t - verifyCache.at < verifyCacheMs) out.verify = verifyCache.result;
			else {
				let pub: KeyObject | null = null;
				try { pub = pubText === null ? null : loadPublicKey(pubText); } catch { pub = null; }
				const empty = { count: 0, key_missing: 0, proof_failed: 0, first: [] };
				out.verify = !pub ? { ok: false, kind: "integrity", seq: -1, why: "audit/key.pub cannot be read", approval_failures: empty, ...(retiredError ? { retired_error: oneLine(retiredError, 200) } : {}) }
					: verifyChain(c.records, pub, verifyWith.credentials, anchors, { retiredError, memory: mem });
				verifyRuns++;
				verifyCache = { key, at: t, result: out.verify };
			}
		}
		return out;
	}
	/** Fix round (review I3): does the chain already cover this plan id (a record of a FINAL plan, or genesis's "ended
	 *  before" list)? From the in-memory set kept by start() and every append: no scan per call. */
	const covers = (id: string): boolean => covered.has(id);
	/** Roadmap 3.3: why a memory write may not go ahead now (no key, appends switched off, the trail not started), or null.
	 *  The memory routes ask BEFORE writing any entry, so a refused write leaves the entries file untouched (503). */
	function memoryBlocked(): string | null {
		if (!d.key) return d.keyNote ?? "no audit key";
		if (!started) return "the audit trail has not started";
		if (off) return off;
		return null;
	}
	/** Roadmap 3.3: ONE memory record for one memory write (a Claude Code write, or an owner's confirmed batch, Task 3). Unlike
	 *  onPlanFinal it THROWS (blocked, bad input, a failed append): the caller has already written the entries and must answer
	 *  that their record is missing. Nothing here ever signs entries it was not handed (no catch-up at start: that would bless
	 *  an append made without the broker). Returns the record's seq and hash. */
	function recordMemory(e: MemoryAuditInput): { seq: number; hash: string } {
		const why = memoryBlocked();
		if (why) throw new Error(`no audit record can be written (${oneLine(why, 160)})`);
		append(buildMemoryRecord(e, head?.hash ?? ZERO_HASH, head ? head.seq + 1 : 0, now()));
		return { seq: head!.seq, hash: head!.hash };
	}
	/** Roadmap 3.3 fix round 1 (I2.3): the highest memory entry number the trail covers; null when the chain cannot be read
	 *  (the broker then serves no memory entry and refuses memory writes). */
	/** Roadmap 3.3 fix round 2 (N1): the coverage AND whether it may be trusted for a cut: `whole` is true only while the chain
	 *  was read whole and intact from an existing file at start and appends are not switched off. */
	const memoryCoverage = (): { covered: number | null; whole: boolean } => {
		if (!started) { try { readState(); } catch { return { covered: null, whole: false }; } }
		return { covered: memCovered, whole: memWhole && !off };
	};
	const memoryCovered = (): number | null => {
		if (!started) { try { readState(); } catch { return null; } }
		return memCovered;
	};
	return { start, onPlanFinal, tick, view, covers, memoryBlocked, recordMemory, memoryCovered, memoryCoverage, status: () => ({ head, count, off, notes: [...notes] }), verifyRuns: () => verifyRuns };
}
export type Audit = ReturnType<typeof createAudit>;
