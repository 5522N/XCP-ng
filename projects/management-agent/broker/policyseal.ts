// policyseal.ts: the broker's seal on its own policy approvals (roadmap 3.2, approval follow-up 2, P1).
//
// Why: execute() re-proves every approval from the plan FILE (plans.ts approvalProofRefusal, policyStateRefusal). A passkey
// approval carries the owner's signature, but a policy approval (sandbox quota, window, containment, restore rotation, the
// autopilot) carried nothing a hand-written file could not copy: a plan file that claims the autopilot's key prefix, the
// rotation's key and week, or a sandbox owner passed the policy check, because those facts were read from the same file.
// Now every approval the broker makes by itself (plans.ts markApproved with via "policy" or "autopilot") carries
// decision.seal = HMAC-SHA256 over a canonical text of the plan's identity, its content digest, the approval and the facts
// the policy relied on; execute() refuses a policy approval whose seal does not verify over the CURRENT file.
//
// The key is DERIVED, not a new secret: HKDF-SHA256 from the broker's audit private key (Keychain BROKER_AUDIT_KEY, loaded at
// start), info SEAL_INFO. It lives in memory only: never logged, never written to disk, never passed to a job's environment.
// Without an audit key the broker approves unsealed (plans.ts tracks those in memory for this start only).
//
// Limits: whoever holds the audit key (the Keychain item) can seal anything, as they can sign audit records; rotating the
// audit key voids every outstanding seal (an approved, unstarted policy plan is then refused and must be proposed again).
//
// Pure: imports only node:crypto and canonical.ts, so the self-tests seal with scratch keys. Importing it has no side effects.
import { createHmac, hkdfSync, timingSafeEqual, type KeyObject } from "node:crypto";
import { canonicalJson, planDigest } from "./canonical.ts";

/** The HKDF info string; a new version of the sealed text gets a new string (and the old seals stop verifying). */
export const SEAL_INFO = "vmh000 policy seal v1";
/** The shape of a stored seal: 64 lower-case hex characters (HMAC-SHA256). */
export const SEAL_RE = /^[0-9a-f]{64}$/;

/** The seal key for an Ed25519 audit key: HKDF-SHA256 over the private key's 32-byte seed (its JWK `d`, the same bytes
 *  whether the Keychain holds PEM or DER), no salt, info SEAL_INFO, 32 bytes. Throws unless it is an Ed25519 private key. */
export function deriveSealKey(auditKey: KeyObject): Buffer {
	if (auditKey.type !== "private" || auditKey.asymmetricKeyType !== "ed25519") throw new Error("the policy seal needs the broker's Ed25519 audit private key");
	const d = (auditKey.export({ format: "jwk" }) as { d?: string }).d;
	if (typeof d !== "string" || !d) throw new Error("the audit key has no private part");
	const seed = Buffer.from(d, "base64url");
	try { return Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), SEAL_INFO, 32)); } finally { seed.fill(0); }
}

/** What a seal covers: the plan as the file holds it (structural, so plans.ts passes its Plan). */
export type SealablePlan = {
	id: string; verb: string; key?: unknown; asked_by?: unknown; resolved: Record<string, unknown> | unknown; summary: string;
	decision?: { at?: unknown; via?: unknown; policy_rule?: unknown } | undefined;
};

/** The canonical text a seal is computed over: version, plan id, verb, the plan's content digest RECOMPUTED from the plan
 *  (never its stored approved_digest), the approval (via, rule id, time) and the facts the policy paths rely on, each null
 *  when absent: the plan's key (autopilot and rotation prefixes), the conversation that asked (asked_by: the window's
 *  coverage), and from resolved the rotation week, by, owner (sandbox and containment) and the delegation id (window).
 *  key and asked_by are outside planDigest, so the seal is the only thing that binds them. Every field is sealed for every
 *  rule (stricter than each rule's own facts, and one text to get right). */
export function sealText(p: SealablePlan): string {
	const r = (p.resolved && typeof p.resolved === "object" ? p.resolved : {}) as Record<string, unknown>;
	const dc = p.decision ?? {};
	const v = (x: unknown) => (x === undefined ? null : x);
	return canonicalJson({
		v: 1, id: p.id, verb: p.verb, digest: planDigest({ id: p.id, verb: p.verb, resolved: p.resolved, summary: p.summary }),
		via: v(dc.via), rule: v(dc.policy_rule), at: v(dc.at),
		facts: { key: v(p.key), asked_by: v(p.asked_by), rotation: v(r.rotation), by: v(r.by), owner: v(r.owner), delegation: v(r.delegation) },
	});
}

/** The seal (hex) of a plan under `key` (deriveSealKey). Call it after the decision is written (it covers decision.at). */
export function sealPlan(key: Buffer, p: SealablePlan): string {
	return createHmac("sha256", key).update(sealText(p)).digest("hex");
}

/** True only when `seal` is a well-formed seal equal (timing-safe) to the seal of the plan as it stands now. A missing or
 *  malformed seal is false (never a throw: timingSafeEqual throws on unequal lengths, so the shape is checked first). */
export function sealVerifies(key: Buffer, p: SealablePlan, seal: unknown): boolean {
	if (typeof seal !== "string" || !SEAL_RE.test(seal)) return false;
	const want = Buffer.from(sealPlan(key, p), "hex"), got = Buffer.from(seal, "hex");
	return want.length === got.length && timingSafeEqual(want, got);
}
