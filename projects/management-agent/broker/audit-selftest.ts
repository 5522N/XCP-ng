// audit-selftest.ts: checks for roadmap 3.2 Task 2 (the signed, hash-chained audit trail, audit.ts, and its hook in plans.ts).
//
// Called from broker.ts --selftest through its check(). Nothing live: the broker's audit key is an Ed25519 key generated in
// memory, the owner's passkey a SOFTWARE P-256 key in a scratch passkey store, every chain, key.pub, plans directory and
// LOG.md text lives in a temporary folder, and no Keychain is read.
//
// What is proven:
//   - a chain of mixed records (genesis, passkey at both known origins, policy, none, unproven) verifies;
//   - each kind of tampering is named by seq and why: an edited field, a removed record, reordered records, an approval moved
//     to another plan (re-signed by the broker key, the threat of Ruling E), a changed plan content under a kept approval, a
//     bad owner signature, a bad broker signature, an unknown origin, an unregistered passkey, a hash that differs from a
//     LOG.md anchor, and an anchor beyond the head (records cut from the end);
//   - a torn last line is reported by readChain and, at start, set aside (never silently dropped) or completed;
//   - genesis counts the plans that ended before the trail; the late replay appends the missing finals once, in finish order,
//     marked late, and names a gap for a referenced plan whose file is gone;
//   - every final transition of a real plan store (plans.ts) calls the hook exactly once, re-saves call it no more, and the
//     console-origin passkey approval keeps its assertion on the plan, so its record verifies end to end.
import { generateKeyPairSync, createHash, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync, fsyncSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activityPlanIds, anchorText, appendRecord, AUDIT_ORIGINS, buildRecord, createAudit, genesisRecord, loadAuditKey, parseAnchors, publicPem,
	readChain, recordHash, replayLate, sealRecord, verifyChain, ZERO_HASH, type AuditRecord, type PlanLike, type UnsealedRecord,
	lightApproval, policyRuleOf, VERIFY_CACHE_MS, approvalOf,
	buildMemoryRecord, memoryPurpose, memoryFileViewOf, MEMORY_ORIGIN, type MemoryFileView, lightMemory,
} from "./audit.ts";
import { batchHash, batchHash as batchHashOf, createMemory, entryHash, type MemoryContent } from "./memory.ts";
/** Roadmap 3.3 Task 3 fix round 1: a record's content hash covers each entry's kind (and target) with its content; these
 *  fixtures write new entries only. */
const contentHash = (cs: MemoryContent[]) => batchHash(cs.map((x) => ({ kind: "entry" as const, ...x })));
import { planDigest } from "./canonical.ts";
import { keepAssertion } from "./plans.ts";
import { world } from "./plans-selftest.ts";
import { challengeFor, createWebAuthn, ORIGIN_BROKER, RP_ID, type Credential, type VerifiedAssertion } from "./webauthn.ts";

/** The console's origin in stage 1, as a literal (webauthn.ts no longer exports it, roadmap 3.2 Task 5). */
const CONSOLE = "http://localhost:8470";

type Check = (name: string, ok: boolean, detail?: string) => void;
const H = (x: Buffer | string) => createHash("sha256").update(x).digest();

/** A software passkey registered in a scratch store at `origin`, and a signer for any purpose's options. */
function passkey(dir: string, origin: string) {
	const wa = createWebAuthn(join(dir, "passkeys.json"));
	const kp = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const spki = kp.publicKey.export({ type: "spki", format: "der" }) as Buffer, credId = randomBytes(16);
	const ad = (flags: number, withCred: boolean) => Buffer.concat([H(RP_ID), Buffer.from([flags]), Buffer.alloc(4),
		...(withCred ? [Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from([0xa0])] : [])]);
	const opts = wa.registrationOptions(origin);
	wa.register({ id: credId.toString("base64url"), publicKey: spki.toString("base64url"), publicKeyAlgorithm: -7, label: "selftest",
		clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: opts.publicKey.challenge, origin })).toString("base64url"),
		authenticatorData: ad(0x45, true).toString("base64url") }, origin);
	/** A verified assertion for `purpose` at `o` (issued, signed by the software key, verified by the store). */
	const approve = (purpose: string, o = origin) => {
		const ch = wa.assertionOptions(purpose, o).publicKey.challenge;
		const a = ad(0x05, false), c = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch, origin: o }));
		return wa.verifyAssertion({ id: credId.toString("base64url"), clientDataJSON: c.toString("base64url"), authenticatorData: a.toString("base64url"),
			signature: sign("sha256", Buffer.concat([a, H(c)]), kp.privateKey).toString("base64url") }, purpose, o);
	};
	const credentials = (): Credential[] => JSON.parse(readFileSync(join(dir, "passkeys.json"), "utf8")).credentials;
	/** Task 5: an approval as the console's stage-1 route MADE it, at an origin no live ceremony accepts any more (the console's):
	 *  a fresh nonce, the derived challenge, clientDataJSON naming that origin, signed by the software key. Built by hand (no
	 *  live verify) because it stands for a record kept before stage 2; the audit verifier must still accept it. */
	const stage1 = (purpose: string, o: string): VerifiedAssertion => {
		const nonce = randomBytes(32).toString("base64url");
		const a = ad(0x05, false), c = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challengeFor(purpose, nonce), origin: o }));
		return { credential: credentials().find((x) => x.id === credId.toString("base64url"))!, purpose, nonce,
			raw: { authenticatorData: a.toString("base64url"), clientDataJSON: c.toString("base64url"), signature: sign("sha256", Buffer.concat([a, H(c)]), kp.privateKey).toString("base64url") } };
	};
	return { wa, approve, credentials, stage1 };
}
/** A finished plan (PlanLike) with an id of the right shape. */
let planN = 0;
function plan(over: Partial<PlanLike> = {}): PlanLike {
	const id = `p-${(++planN).toString(36).padStart(12, "0")}`;
	return { id, verb: "vm_start", resolved: { vm: `lab-${planN}`, uuid: `u-${planN}` }, summary: `Start lab-${planN}`, status: "done",
		job: { exit: 0, finished: new Date(Date.UTC(2026, 11, 13, 10, planN)).toISOString() }, result: { last_line: "NEWVM_OK lab" }, ...over };
}
/** A plan approved by the owner's passkey at `origin`, with the assertion kept on its decision (plans.ts keepAssertion). At the
 *  console's origin (stage 1, Task 5) the assertion is made the way the console's old route made it (pk.stage1): no live
 *  ceremony accepts that origin any more. */
function passkeyPlan(pk: ReturnType<typeof passkey>, origin: string, over: Partial<PlanLike> = {}): PlanLike {
	const p = plan(over);
	const digest = planDigest(p);
	const v = origin === CONSOLE ? pk.stage1(`approve:${p.id}:${digest}`, origin) : pk.approve(`approve:${p.id}:${digest}`, origin);
	p.decision = { kind: "approved", at: new Date().toISOString(), by: "selftest (aaaa:bbbb:cccc:dddd)", via: "passkey" };
	p.approved_digest = digest;
	keepAssertion(p as any, v, origin);
	return p;
}
/** Seal a list of unsealed records into a chain (seq and prev set in order). */
function chainOf(us: UnsealedRecord[], key: KeyObject): AuditRecord[] {
	const out: AuditRecord[] = [];
	for (const u of us) {
		const prev = out.length ? out[out.length - 1].hash : ZERO_HASH;
		out.push(sealRecord({ ...u, seq: out.length, prev }, key));
	}
	return out;
}
/** Re-seal every record from `from` on (prev and hash and sig recomputed with the broker key): what a key holder could do. */
function reseal(rs: AuditRecord[], key: KeyObject, from = 0): AuditRecord[] {
	const out = rs.slice(0, from);
	for (let i = from; i < rs.length; i++) {
		const { hash: _h, sig: _s, ...u } = rs[i];
		out.push(sealRecord({ ...u, seq: i, prev: i ? out[i - 1].hash : ZERO_HASH }, key));
	}
	return out;
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const failText = (r: ReturnType<typeof verifyChain>) => (r.ok ? "ok" : `seq ${r.seq}: ${r.why}`);

export async function auditSelftest(check: Check) {
	const root = mkdtempSync(join(tmpdir(), "vmh000-audit-selftest-"));
	try {
		const { privateKey: key, publicKey: pub } = generateKeyPairSync("ed25519");
		const other = generateKeyPairSync("ed25519").privateKey;
		const pk = passkey(join(root, "pk"), ORIGIN_BROKER);
		mkdirSync(join(root, "pk2"));
		const now = new Date(Date.UTC(2026, 11, 13, 12, 0));

		// ---- a chain of mixed records verifies ----
		const pBroker = passkeyPlan(pk, ORIGIN_BROKER);
		const pConsole = passkeyPlan(pk, CONSOLE); // a stage-1 console approval (Task 5: kept records must verify forever)
		const pPolicy = plan({ verb: "sandbox_create", decision: { kind: "approved", at: now.toISOString(), by: "policy (sandbox quota)", via: "policy" } });
		const pDenied = plan({ status: "denied", decision: { kind: "denied", at: now.toISOString(), reason: "not now" }, job: undefined, result: undefined });
		const pOld = plan({ decision: { kind: "approved", at: now.toISOString(), by: "owner (abcd:abcd:abcd:abcd)", via: "passkey" } });
		const genesisU: UnsealedRecord = { v: 1, seq: 0, at: now.toISOString(), prev: ZERO_HASH, plan: null, verb: null, digest: null, summary: "genesis", resolved: { counts: {}, plans: [], pending_unproven: [pOld.id] },
			approval: { via: "none" }, outcome: "genesis", exit: null, final_line: "", finished_at: null };
		const us = [genesisU, ...[pBroker, pConsole, pPolicy, pDenied, pOld].map((p) => buildRecord(p, "", 0, now))];
		const chain = chainOf(us, key);
		const creds = pk.credentials();
		const good = verifyChain(chain, pub, creds, []);
		check("audit 3.2: a chain of mixed records verifies (genesis, passkey at :8471 and a stage-1 one at :8470, policy, none, unproven)",
			good.ok && good.head?.seq === 5 && good.counts.passkey === 2 && good.counts.policy === 1 && good.counts.none === 1 && good.counts.genesis === 1 && good.counts.unproven === 1, JSON.stringify(good));
		check("audit 3.2: AUDIT_ORIGINS are exactly the two literal origins (the console's kept after stage 2, for old records)", JSON.stringify(AUDIT_ORIGINS) === JSON.stringify(["http://localhost:8470", "http://localhost:8471"]));
		{
			// Task 5 (controller note 1): the stage-1 record at the console origin verifies on its own and in the chain, though
			// the live store refuses that origin now; its approval keeps the console origin, and the same record with its origin
			// changed to one outside AUDIT_ORIGINS (re-sealed with the broker key, so only the origin rule can catch it) fails.
			let liveRefused = false; try { pk.approve("assert-test", CONSOLE); } catch { liveRefused = true; }
			const odd = reseal(chain.map((r, i) => (i === 2 ? { ...clone(r), approval: { ...(clone(r).approval as any), origin: "http://localhost:8472" } } : r)), key, 2);
			const oddR = verifyChain(odd, pub, creds, []);
			check("audit 3.2 stage 2: a stage-1 console-origin approval still verifies in the chain while no live ceremony accepts that origin; an origin outside AUDIT_ORIGINS fails",
				liveRefused && (chain[2].approval as any).origin === CONSOLE && good.ok && !oddR.ok && oddR.seq === 2 && /origin/.test(String(oddR.why)), `${liveRefused} ${failText(oddR)}`);
		}
		check("audit 3.2: the record keeps the assertion, its purpose, nonce and origin; digest = approved_digest; hash = SHA-256 of canonical JSON",
			chain[1].approval.via === "passkey" && (chain[1].approval as any).purpose === `approve:${pBroker.id}:${chain[1].digest}` && (chain[1].approval as any).origin === ORIGIN_BROKER
			&& /^[A-Za-z0-9_-]{43}$/.test((chain[1].approval as any).nonce) && chain[1].digest === pBroker.approved_digest && recordHash(chain[1]) === chain[1].hash && /^[A-Za-z0-9_-]{86}$/.test(chain[1].sig));
		check("audit 3.2: a policy approval keeps its rule; a denied plan has approval none and its reason as final_line",
			(chain[3].approval as any).rule === "policy: policy (sandbox quota)" && (chain[3].approval as any).rule_id === "sandbox-quota" && chain[4].approval.via === "none" && chain[4].final_line === "not now" && chain[4].exit === null);

		// ---- tampering, each named by seq and why ----
		{
			const t = clone(chain); t[2].summary = "Start something else";
			const r = verifyChain(t, pub, creds);
			check("audit 3.2: an edited field is named (seq 2, the record was changed)", !r.ok && r.seq === 2 && /hash does not match/.test(r.why), failText(r));
		}
		{
			const t = clone(chain); t.splice(2, 1);
			const r = verifyChain(t, pub, creds);
			check("audit 3.2: a removed record is named (seq 3 where seq 2 belongs)", !r.ok && r.seq === 3 && /missing or out of order/.test(r.why), failText(r));
		}
		{
			const t = clone(chain); [t[2], t[3]] = [t[3], t[2]];
			const r = verifyChain(t, pub, creds);
			check("audit 3.2: reordered records are named", !r.ok && r.seq === 3 && /missing or out of order/.test(r.why), failText(r));
		}
		{
			// The broker key re-signs a chain in which the owner's approval of plan A is moved onto plan B (the denied plan).
			const t = clone(chain); t[4].approval = clone(t[1].approval); t[4].outcome = "done";
			const r = verifyChain(reseal(t, key, 4), pub, creds);
			check("audit 3.2: an approval swapped onto another plan (re-signed by the broker key) is named by its purpose", !r.ok && r.seq === 4 && /purpose/.test(r.why), failText(r));
			// The same plan, its approval kept, but its content changed (and re-signed): the digest no longer matches.
			const t2 = clone(chain); t2[1].summary = "Start lab-1 and wipe it";
			const r2 = verifyChain(reseal(t2, key, 1), pub, creds);
			check("audit 3.2: a plan's content changed under a kept approval (re-signed) is named: the digest does not match", !r2.ok && r2.seq === 1 && /digest does not match/.test(r2.why), failText(r2));
			// Content AND digest changed together: the approval's purpose then names another digest.
			const t3 = clone(chain); t3[1].summary = "Start lab-1 and wipe it";
			t3[1].digest = planDigest({ id: String(t3[1].plan), verb: String(t3[1].verb), resolved: t3[1].resolved, summary: t3[1].summary });
			const r3 = verifyChain(reseal(t3, key, 1), pub, creds);
			check("audit 3.2: content and digest changed together (re-signed) is named by the approval's purpose", !r3.ok && r3.seq === 1 && /purpose/.test(r3.why), failText(r3));
		}
		{
			const t = clone(chain); const a = t[2].approval as any;
			const b = Buffer.from(a.signature, "base64url"); b[b.length - 1] ^= 1; a.signature = b.toString("base64url");
			const r = verifyChain(reseal(t, key, 2), pub, creds);
			check("audit 3.2: a bad owner signature (re-signed by the broker key) is named", !r.ok && r.seq === 2 && /owner's passkey signature/.test(r.why), failText(r));
			const t2 = clone(chain); (t2[1].approval as any).nonce = randomBytes(32).toString("base64url");
			const r2 = verifyChain(reseal(t2, key, 1), pub, creds);
			check("audit 3.2: a changed nonce (re-signed) is named as a bad owner signature", !r2.ok && r2.seq === 1 && /owner's passkey signature/.test(r2.why), failText(r2));
		}
		{
			const t = clone(chain); t[3] = sealRecord((({ hash: _h, sig: _s, ...u }) => u)(t[3]), other);
			const r = verifyChain(t, pub, creds);
			check("audit 3.2: a bad broker signature (another key) is named", !r.ok && r.seq === 3 && /broker's signature/.test(r.why), failText(r));
		}
		{
			const t = clone(chain); (t[1].approval as any).origin = "http://evil.example";
			const r = verifyChain(reseal(t, key, 1), pub, creds);
			check("audit 3.2: an approval from an unknown origin (re-signed) is refused", !r.ok && r.seq === 1 && /known origins/.test(r.why), failText(r));
			const r2 = verifyChain(chain, pub, []);
			check("audit 3.2: an approval by a passkey not in the store is refused", !r2.ok && r2.seq === 1 && /not registered/.test(r2.why), failText(r2));
		}
		{
			const anchorsOk = [{ seq: 3, hash: chain[3].hash.slice(0, 16), at: "2026-12-13T09:00" }];
			const ok = verifyChain(chain, pub, creds, anchorsOk);
			// The whole chain from seq 2 rewritten and re-signed (a passkey-free rewrite: policy for the moved record) still differs from the anchor.
			const t = clone(chain); t[3].summary = "rewritten"; (t[3].approval as any).rule = "policy: rewritten";
			const r = verifyChain(reseal(t, key, 3), pub, creds, anchorsOk);
			check("audit 3.2: a fully re-signed chain whose hash differs from a LOG.md anchor is named at the anchor's seq", ok.ok && !r.ok && r.seq === 3 && /anchor/.test(r.why), `${failText(ok)} / ${failText(r)}`);
			const r2 = verifyChain(chain.slice(0, 3), pub, creds, anchorsOk);
			check("audit 3.2: records cut from the end are caught by an anchor beyond the head", !r2.ok && r2.seq === 3 && /chain ends at seq 2/.test(r2.why), failText(r2));
		}

		// ---- fix round 1: unproven only for genesis-listed plans; one record per plan; policy only on its own verbs; refused ----
		{
			const t = clone(chain); (t[0].resolved as any).pending_unproven = [];
			const r = verifyChain(reseal(t, key, 0), pub, creds);
			check("audit fix1: an unproven approval for a plan the genesis record does not list fails, named by seq", !r.ok && r.seq === 5 && /genesis record does not name/.test(r.why), failText(r));
			const t2 = clone(chain); t2[4] = { ...clone(t2[4]), plan: t2[2].plan };
			const r2 = verifyChain(reseal(t2, key, 4), pub, creds);
			check("audit fix1: a second record for the same plan fails, named by seq", !r2.ok && r2.seq === 4 && /already has a record/.test(r2.why), failText(r2));
			const t3 = clone(chain); (t3[0].resolved as any).plans = [t3[4].plan];
			const r3 = verifyChain(reseal(t3, key, 0), pub, creds);
			check("audit fix1: a record for a plan the genesis record says ended before the trail fails", !r3.ok && r3.seq === 4 && /ended before the trail/.test(r3.why), failText(r3));
			// A plan-file edit turning the owner's passkey approval of vm_start into a "policy" record (re-signed).
			const t4 = clone(chain); t4[1].approval = { via: "policy", rule: "policy: policy (sandbox quota)", rule_id: "sandbox-quota" } as any;
			const r4 = verifyChain(reseal(t4, key, 1), pub, creds);
			const t5 = clone(chain); (t5[3].approval as any).rule_id = "made-up";
			const r5 = verifyChain(reseal(t5, key, 3), pub, creds);
			check("audit fix1: a policy record on an owner-only verb, or with a rule id that is no broker policy path, fails",
				!r4.ok && r4.seq === 1 && /cannot approve vm_start/.test(r4.why) && !r5.ok && r5.seq === 3 && /not one of the broker's policy paths/.test(r5.why), `${failText(r4)} / ${failText(r5)}`);
			// A plan denied at run time after the owner's approval keeps that approval (refused); its content may have changed.
			const pr = passkeyPlan(pk, ORIGIN_BROKER);
			const dc = pr.decision!;
			pr.status = "denied"; pr.summary = `${pr.summary} (changed after approval)`; pr.decision = { kind: "denied", at: now.toISOString(), reason: "refused at run time: plan changed after approval", prior: dc };
			const t6 = chainOf([...chain.map((r) => (({ hash: _h, sig: _s, ...u }) => u)(r)), buildRecord(pr, "", 0, now)], key);
			const r6 = verifyChain(t6, pub, creds);
			check("audit fix1: a run-time refusal keeps the owner's approval (passkey, refused, digest = the approved one) and verifies",
				r6.ok && (t6[6].approval as any).refused === true && t6[6].approval.via === "passkey" && t6[6].digest === pr.approved_digest && r6.counts.refused === 1, `${failText(r6)} ${JSON.stringify(t6[6].approval).slice(0, 120)}`);
			const t7 = clone(t6); t7[6].outcome = "done";
			const r7 = verifyChain(reseal(t7, key, 6), pub, creds);
			check("audit fix1: an approval marked refused on a plan that was not denied fails", !r7.ok && r7.seq === 6 && /not denied/.test(r7.why), failText(r7));
		}

		// ---- anchors in LOG.md: whole lines only ----
		{
			const line = anchorText({ seq: 7, hash: "ab".repeat(32) });
			const text = `# Log\n\n## 2026-12-12\n\n**09:00 ${line}\n\n**10:00 Plan done** \`p-x\`: Start x **09:00 Audit anchor** (broker): seq 9 hash ${"cd".repeat(8)}\n\n## 2026-12-13\n\n  **09:01 ${anchorText({ seq: 8, hash: "ef".repeat(32) })}\n**09:02 ${anchorText({ seq: 8, hash: "01".repeat(32) })}\n`;
			const a = parseAnchors(text);
			check("audit 3.2: parseAnchors reads whole anchor lines with their day; text inside another entry or indented never counts",
				line === `Audit anchor** (broker): seq 7 hash ${"ab".repeat(8)}` && a.length === 2 && a[0].seq === 7 && a[0].hash === "ab".repeat(8) && a[0].at === "2026-12-12T09:00" && a[1].at === "2026-12-13T09:02" && a[1].hash === "01".repeat(8), JSON.stringify(a));
		}

		// ---- the file: append, read, torn last line ----
		{
			const f = join(root, "files", "audit", "chain.jsonl");
			for (const r of chain) appendRecord(f, r);
			const back = readChain(f);
			check("audit 3.2: appendRecord writes one line per record (mode 600) and readChain reads them back intact",
				back.torn === null && back.records.length === chain.length && JSON.stringify(back.records) === JSON.stringify(chain) && (statSync(f).mode & 0o777) === 0o600 && verifyChain(back.records, pub, creds).ok);
			writeFileSync(f, readFileSync(f, "utf8") + JSON.stringify(chain[1]).slice(0, 40), { flag: "w" });
			const torn = readChain(f);
			check("audit 3.2: a torn last line is reported (never silently dropped); the records before it are kept",
				torn.records.length === chain.length && /line 7 is cut short \(40 bytes/.test(String(torn.torn)), String(torn.torn));
		}

		// ---- genesis, late replay, gap ----
		{
			const pd = join(root, "replay", "plans"); mkdirSync(pd, { recursive: true });
			const put = (p: PlanLike) => writeFileSync(join(pd, `${p.id}.json`), JSON.stringify(p));
			const before1 = plan({ status: "done" }), before2 = plan({ status: "denied", decision: { kind: "denied", at: now.toISOString() } }), open1 = plan({ status: "pending" });
			const openOld = plan({ status: "approved", decision: { kind: "approved", at: now.toISOString(), by: "owner (abcd:abcd:abcd:abcd)", via: "passkey" } });
			[before1, before2, open1, openOld].forEach(put);
			const g = genesisRecord(pd, now);
			check("audit 3.2: genesis counts the plans that ended before the trail (final, no final_at) by status and lists their ids",
				g.seq === 0 && g.plan === null && g.outcome === "genesis" && (g.resolved as any).ended_before === 2 && (g.resolved as any).counts.done === 1 && (g.resolved as any).counts.denied === 1
				&& (g.resolved as any).open === 2 && JSON.stringify((g.resolved as any).plans) === JSON.stringify([before1.id, before2.id].sort())
				&& JSON.stringify((g.resolved as any).pending_unproven) === JSON.stringify([openOld.id]), JSON.stringify(g.resolved));
			const f = join(root, "replay", "audit", "chain.jsonl");
			appendRecord(f, sealRecord(g, key));
			// Three plans finished after (stamped final_at) without records; file order is not finish order.
			const l3 = plan({ status: "failed", final_at: "2026-12-13T11:30:00.000Z" }), l1 = plan({ status: "done", final_at: "2026-12-13T11:10:00.000Z" }),
				l2 = plan({ status: "interrupted", final_at: "2026-12-13T11:20:00.000Z" }), stillOpen = plan({ status: "executing", final_at: undefined });
			[l3, l1, l2, stillOpen].forEach(put);
			const gone = "p-gone00000001", kept = l1.id;
			const r = replayLate(pd, f, key, { now: () => now, referenced: [gone, kept, "not-a-plan-id"] });
			const c = readChain(f).records;
			check("audit 3.2: late replay appends the missing finals once, in finish order, marked late (pre-trail and open plans left out)",
				r.appended === 3 && c.length === 5 && c[1].plan === l1.id && c[2].plan === l2.id && c[3].plan === l3.id && c.slice(1, 4).every((x) => x.late === true), JSON.stringify({ r, plans: c.map((x) => x.plan) }));
			check("audit 3.2: late replay names a gap for a referenced plan whose file is gone (none for one that exists)",
				r.gaps === 1 && c[4].plan === gone && c[4].outcome === "gap" && c[4].late === true && c[4].approval.via === "none", JSON.stringify(c[4]));
			const again = replayLate(pd, f, key, { now: () => now, referenced: [gone] });
			const vr = verifyChain(readChain(f).records, pub, []);
			check("audit 3.2: a second replay appends nothing (and the chain verifies, the gap counted apart from none)",
				again.appended === 0 && again.gaps === 0 && readChain(f).records.length === 5 && vr.ok && vr.counts.gap === 1 && vr.counts.genesis === 1 && vr.counts.none === 3, `${JSON.stringify(again)} ${JSON.stringify(vr)}`);
			const act = join(root, "replay", "activity"); mkdirSync(act);
			writeFileSync(join(act, "u-1.jsonl"), `${JSON.stringify({ at: "2026-12-13T10:00:00Z", plan: "p-aaaaaaaaaaaa" })}\nbroken\n${JSON.stringify({ at: "2026-12-01T10:00:00Z", plan: "p-bbbbbbbbbbbb" })}\n`);
			check("audit 3.2: activityPlanIds names the activity log's plans after `since` (damaged lines skipped)",
				JSON.stringify(activityPlanIds(join(root, "replay"), "2026-12-12T00:00:00Z")) === JSON.stringify(["p-aaaaaaaaaaaa"]));
		}

		// ---- createAudit: start, idempotent append, torn tail set aside, no key, mismatched key.pub, anchors ----
		{
			const base = join(root, "live");
			const pd = join(base, "plans"), f = join(base, "audit", "chain.jsonl"), pubFile = join(base, "audit", "key.pub");
			mkdirSync(pd, { recursive: true }); mkdirSync(join(base, "audit"), { recursive: true });
			writeFileSync(pubFile, publicPem(key));
			const logs: string[] = [];
			let clock = new Date(2026, 11, 13, 8, 0); // 08:00 local
			const mk = (k: KeyObject | null, logText = "") => createAudit({ file: f, pubFile, key: k, planDir: pd, scrub: (t) => t.replace(/SECRET\w*/g, "[REDACTED]"),
				logmd: async (t) => { logs.push(t); return true; }, logText: () => logText, now: () => clock, warn: () => {} });
			const none = mk(null); none.start(); none.onPlanFinal(plan());
			const nv: any = none.view();
			check("audit 3.2: with no audit key nothing is appended and the view says \"no audit key\"", !existsSync(f) && nv.key === false && nv.note === "no audit key" && nv.count === 0, JSON.stringify(nv));
			const a = mk(key); a.start();
			const p1 = plan({ result: { last_line: `x SECRET_VALUE ${"y".repeat(400)}` } });
			a.onPlanFinal(p1); a.onPlanFinal(p1); a.onPlanFinal({ ...plan(), status: "executing" });
			let recs = readChain(f).records;
			check("audit 3.2: start writes genesis; onPlanFinal appends once per plan (a second call and a non-final plan append nothing); final_line scrubbed and cut to 300",
				recs.length === 2 && recs[0].outcome === "genesis" && recs[1].plan === p1.id && !recs[1].final_line.includes("SECRET_VALUE") && recs[1].final_line.length === 300, JSON.stringify(recs.map((r) => [r.seq, r.plan, r.final_line.length])));
			check("audit 3.2: the first record after a start writes the day's anchor to LOG.md (none was there today)",
				logs.length === 1 && logs[0] === anchorText({ seq: 0, hash: recs[0].hash }), JSON.stringify(logs));
			a.tick(); clock = new Date(2026, 11, 13, 9, 1); a.tick(); a.tick();
			check("audit 3.2: the daily anchor is not written twice on a day that already has one", logs.length === 1, JSON.stringify(logs));
			clock = new Date(2026, 11, 14, 8, 59); a.tick(); const at859 = logs.length; clock = new Date(2026, 11, 14, 9, 0); a.tick(); a.tick();
			check("audit 3.2: the next day's anchor is written once at 09:00 local (not before)", at859 === 1 && logs.length === 2 && logs[1] === anchorText({ seq: 1, hash: recs[1].hash }), JSON.stringify(logs));
			// A crash in the middle of the write: a torn tail. The next start sets the fragment aside and cuts back to the last line.
			writeFileSync(f, `${readFileSync(f, "utf8")}{"v":1,"seq":2,"at":"2026`);
			const b = mk(key, `## 2026-12-14\n\n**09:00 ${anchorText({ seq: 1, hash: recs[1].hash })}\n`); b.start();
			const aside = readdirSync(join(base, "audit")).filter((x) => x.startsWith("chain.jsonl.torn-"));
			const bv: any = b.view();
			check("audit 3.2: at start a torn last line is set aside in a file of its own, reported in the view and LOG.md, and the chain reads clean",
				aside.length === 1 && readFileSync(join(base, "audit", aside[0]), "utf8") === '{"v":1,"seq":2,"at":"2026' && readChain(f).torn === null && readChain(f).records.length === 2
				&& bv.notes.some((n: string) => /cut short/.test(n)) && logs.some((l) => /^Audit chain repaired\*\* /.test(l)), JSON.stringify({ aside, notes: bv.notes }));
			const p2 = plan(); b.onPlanFinal(p2);
			recs = readChain(f).records;
			check("audit 3.2: appends continue after the repair and the whole chain verifies", recs.length === 3 && recs[2].plan === p2.id && verifyChain(recs, pub, []).ok);
			// A record complete but for its line end is kept (the line end added).
			const p3 = plan();
			const whole = sealRecord(buildRecord(p3, recs[2].hash, 3, clock), key);
			writeFileSync(f, `${readFileSync(f, "utf8")}${JSON.stringify(whole)}`);
			const c2 = mk(key); c2.start();
			recs = readChain(f).records;
			check("audit 3.2: a last record that lacks only its line end is completed, not set aside", recs.length === 4 && recs[3].hash === whole.hash && readChain(f).torn === null);
			c2.onPlanFinal(p3);
			check("audit 3.2: a plan the chain already covers (found at start) appends nothing", readChain(f).records.length === 4);
			// The view: light records (no assertion blobs), and verify with key.pub, the passkey store and LOG.md's anchors.
			const v: any = c2.view(20, { credentials: [] });
			check("audit 3.2: the view serves head, count and the last records newest first without assertion blobs, and verifies on request",
				v.count === 4 && v.head.seq === 3 && v.records[0].seq === 3 && !JSON.stringify(v.records).includes("clientDataJSON") && v.verify?.ok === true, JSON.stringify(v).slice(0, 300));
			// Roadmap 3.2 Task 3 fix round 1: the light view's approval carries rule_id (policy) and refused (a run-time refusal).
			const lp = lightApproval({ via: "policy", rule: "policy: sandbox quota", rule_id: "sandbox-quota", refused: true } as any);
			const lk = lightApproval({ via: "passkey", credential: "ABCDEFGHIJKL", origin: "http://localhost:8471", refused: true } as any);
			const ln = lightApproval({ via: "policy", rule: "r", rule_id: "window" } as any);
			check("audit 3.2 T3 fix: the light view keeps rule_id and refused, and never the assertion blobs",
				lp.rule_id === "sandbox-quota" && lp.refused === true && lk.refused === true && lk.passkey_id === "ABCDEFGH…" && !("signature" in lk) && ln.rule_id === "window" && !("refused" in ln),
				JSON.stringify([lp, lk, ln]));
			// Approval follow-up 2 (P1): a policy record says whether its decision carried a broker seal; verifyChain needs no seal key.
			const sealedDc = { kind: "approved", at: new Date().toISOString(), by: "policy (sandbox quota)", via: "policy", policy_rule: "sandbox-quota", seal: "ab".repeat(32) };
			const aS = approvalOf(plan({ verb: "sandbox_create", decision: sealedDc }) as any) as any;
			const aU = approvalOf(plan({ verb: "sandbox_create", decision: { ...sealedDc, seal: undefined } }) as any) as any;
			const aB = approvalOf(plan({ verb: "sandbox_create", decision: { ...sealedDc, seal: "not-a-seal" } }) as any) as any;
			const gS: UnsealedRecord = { v: 1, seq: 0, at: now.toISOString(), prev: ZERO_HASH, plan: null, verb: null, digest: null, summary: "genesis", resolved: { counts: {}, plans: [], pending_unproven: [] },
				approval: { via: "none" }, outcome: "genesis", exit: null, final_line: "", finished_at: null };
			const sChain = chainOf([gS, buildRecord(plan({ verb: "sandbox_create", decision: sealedDc }), "", 0, now), buildRecord(plan({ verb: "sandbox_create", decision: { ...sealedDc, seal: undefined } }), "", 0, now)], key);
			const sealedRec = sChain[1] as any;
			check("follow-up 2: a policy approval records sealed true (a well-formed seal) or false; the light view keeps it; the chain still verifies without any seal key",
				aS.sealed === true && aU.sealed === false && aB.sealed === false && lightApproval(aS).sealed === true && lightApproval(aU).sealed === false
				&& sealedRec?.approval?.sealed === true && (sChain[2] as any).approval?.sealed === false && verifyChain(sChain, pub, [], []).ok, JSON.stringify([aS.sealed, aU.sealed, aB.sealed, sealedRec?.approval]));
			// A key that is not key.pub's pair: nothing appended, said so.
			const m = mk(other); m.start(); m.onPlanFinal(plan());
			const mv: any = m.view();
			check("audit 3.2: a Keychain key that does not match key.pub appends nothing and says so", readChain(f).records.length === 4 && /does not match audit\/key.pub/.test(String(mv.note)), String(mv.note));
			// Fix round 1 (3): chain.jsonl gone while LOG.md holds anchors: no fresh genesis, appends off, said so.
			{
				const mb = join(root, "missing"); mkdirSync(join(mb, "plans"), { recursive: true }); mkdirSync(join(mb, "audit"));
				writeFileSync(join(mb, "audit", "key.pub"), publicPem(key));
				const ml: string[] = [], mw: string[] = [];
				const ma = createAudit({ file: join(mb, "audit", "chain.jsonl"), pubFile: join(mb, "audit", "key.pub"), key, planDir: join(mb, "plans"),
					logmd: async (t) => { ml.push(t); return true; }, logText: () => `## 2026-12-12\n\n**09:00 ${anchorText({ seq: 9, hash: "ab".repeat(32) })}\n`, warn: (l) => { mw.push(l); } });
				ma.start(); ma.onPlanFinal(plan());
				const mv: any = ma.view();
				check("audit fix1: a missing chain while LOG.md holds anchors starts no new chain: appends off, said in the view, the broker log and LOG.md",
					!existsSync(join(mb, "audit", "chain.jsonl")) && mv.appending === false && /missing or empty, but LOG.md holds 1 anchor/.test(String(mv.note)) && mw.length > 0 && ml.some((l) => /^Audit chain missing\*\* /.test(l)), JSON.stringify(mv).slice(0, 300));
			}
			// Fix round 1 (2): a failed or short write, or a failed fsync, leaves no fragment; appends go on intact.
			{
				const fb = join(root, "failing"); mkdirSync(join(fb, "plans"), { recursive: true }); mkdirSync(join(fb, "audit"));
				writeFileSync(join(fb, "audit", "key.pub"), publicPem(key));
				let mode: "ok" | "short" | "fsync" = "ok";
				const ff = join(fb, "audit", "chain.jsonl");
				const fa = createAudit({ file: ff, pubFile: join(fb, "audit", "key.pub"), key, planDir: join(fb, "plans"), warn: () => {},
					appendIo: {
						write: (fd, b) => { return mode === "short" ? writeSync(fd, b.subarray(0, 25)) : writeSync(fd, b); },
						fsync: (fd) => { if (mode === "fsync") throw new Error("injected fsync failure"); fsyncSync(fd); },
					} });
				fa.start();
				const size0 = statSync(ff).size;
				mode = "short"; fa.onPlanFinal(plan());
				const afterShort = statSync(ff).size;
				mode = "fsync"; fa.onPlanFinal(plan());
				const afterFsync = statSync(ff).size;
				mode = "ok"; const pOk = plan(); fa.onPlanFinal(pOk);
				const fr = readChain(ff), fv: any = fa.view();
				check("audit fix1: a short write and a failed fsync are cut back to the size before (no fragment); the next append follows the intact chain",
					afterShort === size0 && afterFsync === size0 && fr.torn === null && fr.records.length === 2 && fr.records[1].plan === pOk.id && verifyChain(fr.records, pub, []).ok
					&& fv.appending === true && fv.notes.filter((n: string) => /cut back intact/.test(n)).length === 2, JSON.stringify({ size0, afterShort, afterFsync, n: fr.records.length, notes: fv.notes }));
			}
			// loadAuditKey: the base64 DER audit-key.sh stores, and PEM; anything else (or another key type) refused.
			const der = (key.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64");
			const pem = String(key.export({ type: "pkcs8", format: "pem" }));
			let refusedEc = false, refusedJunk = false;
			try { loadAuditKey(String(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }))); } catch { refusedEc = true; }
			try { loadAuditKey("not a key"); } catch (e: any) { refusedJunk = !String(e?.message).includes("not a key"); }
			check("audit 3.2: loadAuditKey reads base64 DER and PEM PKCS#8 Ed25519 keys; another type or junk is refused (the text never in the error)",
				publicPem(loadAuditKey(der)) === publicPem(key) && publicPem(loadAuditKey(pem)) === publicPem(key) && refusedEc && refusedJunk);
		}

		// ---- the hook in plans.ts: every final transition, once ----
		{
			const calls: { id: string; status: string; final_at?: string }[] = [];
			const hook = { onPlanFinal: (p: any) => { calls.push({ id: p.id, status: p.status, final_at: p.final_at }); } };
			const once = (id: string, status: string) => calls.filter((c) => c.id === id).length === 1 && calls.find((c) => c.id === id)?.status === status && !!calls.find((c) => c.id === id)?.final_at;
			const { pp, signFor, edit, disk, waitJob } = world(root, "hook", { deps: hook });
			// done (inline XO action approved by the owner's passkey) and re-saves after it
			const pDone = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "a-done" });
			const approvedReply = await pp.approve(pDone.id, signFor(pDone.id));
			const approvedDisk = disk(pDone.id);
			const execReply = await pp.execute(pDone.id); await pp.execute(pDone.id); await pp.poll();
			const outward = JSON.stringify([approvedReply, execReply, pp.list(), pp.get(pDone.id), await pp.deny(pDone.id, "late")]);
			check("audit 3.2 hook: the kept assertion never leaves the store (approve, execute, deny, list and get replies hold no assertion)",
				!/clientDataJSON|authenticatorData|"assertion"/.test(outward) && JSON.stringify(disk(pDone.id)).includes("clientDataJSON"), outward.slice(0, 200));
			check("audit 3.2 hook: a passkey approval keeps its assertion on the plan (credential, purpose, nonce, broker origin, raw fields)",
				approvedDisk.decision?.assertion?.origin === ORIGIN_BROKER && approvedDisk.decision.assertion.purpose === `approve:${pDone.id}:${approvedDisk.approved_digest}`
				&& typeof approvedDisk.decision.assertion.credential === "string" && typeof approvedDisk.decision.assertion.signature === "string" && typeof approvedDisk.decision.assertion.nonce === "string", JSON.stringify(approvedDisk.decision));
			check("audit 3.2 hook: done calls the hook once, with final_at stamped; execute again, poll and reads add nothing", once(pDone.id, "done") && disk(pDone.id).final_at === calls[0]?.final_at, JSON.stringify(calls));
			// denied (owner's deny), and approved-then-withdrawn
			const pDen = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "a-den" });
			await pp.deny(pDen.id, "not now"); await pp.deny(pDen.id, "again");
			check("audit 3.2 hook: denied calls the hook once (denying again adds nothing)", once(pDen.id, "denied"), JSON.stringify(calls.filter((c) => c.id === pDen.id)));
			// expired (pending past its expiry, found lazily on a read)
			const pExp = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "a-exp" });
			edit(pExp.id, (j) => { j.expires = "2026-01-01T00:00:00.000Z"; });
			pp.get(pExp.id); pp.list(); pp.get(pExp.id);
			check("audit 3.2 hook: expired (pending past expiry) calls the hook once", once(pExp.id, "expired"), JSON.stringify(calls.filter((c) => c.id === pExp.id)));
			// lapsed (approved, not started within the run window)
			const pLap = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "a-lap" });
			await pp.approve(pLap.id, signFor(pLap.id));
			edit(pLap.id, (j) => { j.decision.at = "2026-01-01T00:00:00.000Z"; });
			pp.get(pLap.id); pp.get(pLap.id);
			check("audit 3.2 hook: lapsed (status expired) calls the hook once", once(pLap.id, "expired") && disk(pLap.id).lapsed, JSON.stringify(calls.filter((c) => c.id === pLap.id)));
			// refused at run time (content changed after approval): denied
			const pRef = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "a-ref" });
			await pp.approve(pRef.id, signFor(pRef.id));
			edit(pRef.id, (j) => { j.summary = `${j.summary} (edited)`; });
			await pp.execute(pRef.id).catch(() => {});
			check("audit 3.2 hook: refused at run time (denied) calls the hook once", once(pRef.id, "denied"), JSON.stringify(calls.filter((c) => c.id === pRef.id)));
			const refDisk = disk(pRef.id);
			check("audit fix1: a run-time refusal keeps the owner's approval under decision.prior (assertion included), and no reply carries it",
				refDisk.decision?.kind === "denied" && refDisk.decision.prior?.kind === "approved" && typeof refDisk.decision.prior.assertion?.signature === "string"
				&& !/clientDataJSON|"assertion"/.test(JSON.stringify([pp.get(pRef.id), pp.list()])) && JSON.stringify(pp.get(pRef.id)).includes('"prior"'), JSON.stringify(refDisk.decision).slice(0, 200));
			// interrupted (an inline action cut off by a restart: executing, no job, not in flight)
			const pInt = await pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "a-int" });
			await pp.approve(pInt.id, signFor(pInt.id));
			edit(pInt.id, (j) => { j.status = "executing"; });
			await pp.poll(); await pp.poll();
			check("audit 3.2 hook: interrupted calls the hook once", once(pInt.id, "interrupted"), JSON.stringify(calls.filter((c) => c.id === pInt.id)));
			// a job: done by policy (sandbox_create), then a failing job
			const pJob = await pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-aud1", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "a-job" });
			await pp.execute(pJob.id); const jd = await waitJob(pJob.id); await pp.poll();
			check("audit 3.2 hook: a job that ends done calls the hook once", jd.status === "done" && once(pJob.id, "done"), `${jd.status} ${JSON.stringify(calls.filter((c) => c.id === pJob.id))}`);
			const fw = world(root, "hookfail", { deps: hook });
			writeFileSync(join(root, "hookfail", "scripts", "new-vm.sh"), 'print "building"; print "NEWVM_FAILED x"; exit 3\n');
			const pFail = await fw.pp.create({ verb: "sandbox_create", args: { distro: "rocky10", name: "sbx-aud2", vcpus: 1, memory_gib: 1, disk_gib: 10 }, as_owner: "alpha", key: "a-fail" });
			await fw.pp.execute(pFail.id); const jf = await fw.waitJob(pFail.id); await fw.pp.poll();
			check("audit 3.2 hook: a job that ends failed calls the hook once", jf.status === "failed" && once(pFail.id, "failed"), `${jf.status} ${JSON.stringify(calls.filter((c) => c.id === pFail.id))}`);
			check("audit 3.2 hook: no call for a plan that is only pending or approved", calls.every((c) => ["done", "failed", "denied", "expired", "interrupted"].includes(c.status)), JSON.stringify(calls.map((c) => c.status)));

			// Fix round 1 (7): final_at comes from the store's clock (d.now), like every other plan time.
			{
				const t0 = Date.UTC(2030, 0, 2, 3, 4, 5);
				const cw = world(root, "clock", { deps: { now: () => t0 } });
				const cp = await cw.pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "clk-1" }); await cw.pp.deny(cp.id, "no");
				check("audit fix1: final_at is stamped with the store's injected clock", cw.disk(cp.id).final_at === new Date(t0).toISOString(), String(cw.disk(cp.id).final_at));
			}
			// End to end: a plan store wired to a real audit; the console-origin passkey approval verifies in the chain.
			const e2 = join(root, "e2e");
			const audit = createAudit({ file: join(e2, "audit", "chain.jsonl"), pubFile: join(e2, "audit", "key.pub"), key, planDir: join(e2, "plans"), scrub: (t) => t, warn: () => {} });
			const ew = world(root, "e2e", { deps: { onPlanFinal: (p: any) => audit.onPlanFinal(p) } });
			mkdirSync(join(e2, "audit"), { recursive: true }); writeFileSync(join(e2, "audit", "key.pub"), publicPem(key));
			audit.start();
			const ep = await ew.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "e2e-1" });
			await ew.pp.approve(ep.id, ew.signFor(ep.id)); await ew.pp.execute(ep.id);
			const ed = await ew.pp.create({ verb: "vm_clean_reboot", args: { name: "lab-1" }, key: "e2e-2" }); await ew.pp.deny(ed.id, "no");
			// A passkey-approved JOB (vm_build: settled by the poll from its exit code and last line), so the job path's record verifies too.
			const eb = await ew.pp.create({ verb: "vm_build", args: { distro: "arch", name: "lab-aud", vcpus: 1, memory_gib: 2, disk_gib: 20 }, key: "e2e-3" });
			await ew.pp.approve(eb.id, ew.signFor(eb.id)); await ew.pp.execute(eb.id); const ebDone = await ew.waitJob(eb.id);
			// A plan the owner approved, refused at run time (content changed): recorded with the owner's approval, refused.
			const ex = await ew.pp.create({ verb: "vm_start", args: { name: "lab-off" }, key: "e2e-4" });
			await ew.pp.approve(ex.id, ew.signFor(ex.id)); ew.edit(ex.id, (j) => { j.summary = `${j.summary} (edited)`; }); await ew.pp.execute(ex.id).catch(() => {});
			const er = readChain(join(e2, "audit", "chain.jsonl")).records;
			const ecreds: Credential[] = JSON.parse(readFileSync(join(e2, "passkeys.json"), "utf8")).credentials;
			const ev = verifyChain(er, pub, ecreds);
			check("audit 3.2 e2e: a real plan approved by passkey (broker origin) and a denied one are recorded and the chain verifies with the owner's signature",
				er.length === 5 && er[4].plan === ex.id && (er[4].approval as any).refused === true && er[4].outcome === "denied" && ev.counts?.refused === 1 && er[1].plan === ep.id && er[1].approval.via === "passkey" && er[2].approval.via === "none" && ev.ok && ev.counts.passkey === 3, `${failText(ev)} ${JSON.stringify(er.map((r) => [r.plan, r.approval.via]))}`);
			check("audit 3.2 e2e: a passkey-approved job (vm_build) is recorded with its exit and last line, and its approval verifies",
				ebDone.status === "done" && er[3]?.plan === eb.id && er[3].outcome === "done" && er[3].exit === 0 && /^NEWVM_OK lab-aud/.test(er[3].final_line) && er[3].approval.via === "passkey", JSON.stringify(er[3]).slice(0, 300));
			{
				// Final review I2a: approve with passkey X (above: the world's passkey approved three plans), remove X from the
				// store with the store's own retire(): the chain still verifies with the store's and the retired credentials (the
				// broker's passkeyCredentials and cli.ts audit verify read both), and without the retired file it names exactly
				// those three records as key-missing approval failures, while hash links, broker signatures and anchors are intact.
				const store = createWebAuthn(join(e2, "passkeys.json"));
				const x = store.credentials()[0];
				store.retire(x.id);
				const withRetired = verifyChain(er, pub, [...store.credentials(), ...store.retiredCredentials()]);
				const liveOnly = verifyChain(er, pub, store.credentials());
				check("audit I2a: approve with passkey X, retire X: the chain still verifies with the retired file (3 passkey approvals)",
					store.count() === 0 && withRetired.ok && withRetired.counts.passkey === 3, failText(withRetired));
				check("audit I2a: without the retired file the same chain is an APPROVAL failure on exactly those records; integrity holds (head, counts, anchors given)",
					!liveOnly.ok && liveOnly.kind === "key-missing" && liveOnly.approval_failures.count === 3 && liveOnly.approval_failures.key_missing === 3 && liveOnly.approval_failures.proof_failed === 0 && liveOnly.approval_failures.first.map((f) => f.seq).join(",") === "1,3,4"
					&& liveOnly.seq === 1 && /not registered/.test(liveOnly.why) && liveOnly.head?.seq === 4 && liveOnly.counts.passkey === 0, JSON.stringify(liveOnly).slice(0, 400));
			}
		}
		{
			// Final review I2b: integrity (seq, prev, hash, signatures, anchors) stops the walk; approval proof is counted per record
			// and the walk goes on. The mixed chain with NO credentials (two passkey records fail) plus a later edited record:
			// integrity wins, named at its seq, with the approval failure before it listed.
			const noCreds = verifyChain(chain, pub, [], []);
			check("audit I2b: approval failures alone: kind approval, every failing record counted and listed (seq 1 and 2), the rest still counted",
				!noCreds.ok && noCreds.kind === "key-missing" && noCreds.approval_failures.count === 2 && noCreds.approval_failures.first.every((f) => f.kind === "key-missing") && noCreds.approval_failures.first.map((f) => f.seq).join(",") === "1,2"
				&& noCreds.counts.policy === 1 && noCreds.counts.unproven === 1 && noCreds.counts.passkey === 0 && noCreds.head?.seq === 5, JSON.stringify(noCreds).slice(0, 400));
			const t = clone(chain); (t[4] as any).summary = "edited";
			const both = verifyChain(t, pub, [], []);
			check("audit I2b: an integrity failure after approval failures: kind integrity at its own seq, the approval failure before it listed",
				!both.ok && both.kind === "integrity" && both.seq === 4 && /hash does not match/.test(both.why) && both.approval_failures.count === 2, JSON.stringify(both).slice(0, 400));
			const anch = [{ seq: 3, hash: "00".repeat(8), at: "2026-12-13T09:00" }];
			const anchBad = verifyChain(chain, pub, [], anch);
			check("audit I2b: anchors are still checked after approval failures (a wrong anchor is an integrity failure)",
				!anchBad.ok && anchBad.kind === "integrity" && anchBad.seq === 3 && /anchor/.test(anchBad.why), JSON.stringify(anchBad).slice(0, 300));
			const many = chainOf([genesisU, ...Array.from({ length: 8 }, () => buildRecord(passkeyPlan(pk, ORIGIN_BROKER), "", 0, now))], key);
			const manyR = verifyChain(many, pub, [], []);
			check("audit I2b: eight unprovable records: all eight counted, the first five listed",
				!manyR.ok && manyR.kind === "key-missing" && manyR.approval_failures.count === 8 && manyR.approval_failures.first.length === 5 && manyR.approval_failures.first[0].seq === 1, JSON.stringify(manyR).slice(0, 300));
			check("audit minor: policyRuleOf ignores inherited names (Object.hasOwn): a stored rule id \"toString\" or \"constructor\" is not taken",
				policyRuleOf("vm_start", "policy", "toString") === "unknown" && policyRuleOf("sandbox_create", "policy", "constructor") === "sandbox-quota" && policyRuleOf("vm_exec", "policy", "window") === "window");
		}
		{
			// ---- Approval follow-up F1: key-missing apart from proof-failed; proof-failed wins; "intact" only when it is ----
			const swapped = clone(chain); swapped[4].approval = clone(swapped[1].approval); swapped[4].outcome = "done";
			const sw = reseal(swapped, key, 4);
			const mixed = verifyChain(sw, pub, [], []); // seq 1, 2: key missing (no credentials); seq 4: a moved approval (purpose)
			check("F1: a moved approval is proof-failed and wins over key-missing ones before it: kind proof-failed, seq/why its own, both counts",
				!mixed.ok && mixed.kind === "proof-failed" && mixed.seq === 4 && /purpose/.test(mixed.why) && mixed.approval_failures.key_missing === 2 && mixed.approval_failures.proof_failed === 1
				&& mixed.approval_failures.first.map((x) => `${x.seq}${x.kind[0]}`).join(",") === "1k,2k,4p", JSON.stringify(mixed).slice(0, 500));
			const badSig = clone(chain); (badSig[1].approval as any).signature = (badSig[1].approval as any).signature.replace(/^./, (ch: string) => (ch === "A" ? "B" : "A"));
			const bs = verifyChain(reseal(badSig, key, 1), pub, creds, []);
			const pol = clone(chain); (pol[3].approval as any).rule_id = "window";
			const pr = verifyChain(reseal(pol, key, 3), pub, creds, []);
			check("F1: a bad owner signature and a policy rule that cannot approve the verb are proof-failed",
				!bs.ok && bs.kind === "proof-failed" && bs.seq === 1 && !pr.ok && pr.kind === "proof-failed" && pr.seq === 3, `${failText(bs)} | ${failText(pr)}`);
			const itg = clone(sw); itg[5].summary = "edited";
			const ir = verifyChain(itg, pub, [], []);
			check("F1: an integrity failure after approval failures keeps kind integrity and counts both approval kinds before it",
				!ir.ok && ir.kind === "integrity" && ir.seq === 5 && ir.approval_failures.key_missing === 2 && ir.approval_failures.proof_failed === 1, JSON.stringify(ir).slice(0, 300));

			// ---- F2: time bounds (retired_at, created) ----
			const c0 = creds[0];
			const at1 = String((chain[1].approval as any).approved_at);
			check("F2: a new passkey record carries the approval's time (approved_at = the decision's at)", typeof (chain[1].approval as any).approved_at === "string" && at1 === pBroker.decision?.at, at1);
			const later = new Date(Date.parse(at1) + 60_000).toISOString(), earlier = new Date(Date.parse(at1) - 60_000).toISOString();
			const consoleAt = String((chain[2].approval as any).approved_at);
			const retiredAfterBoth = verifyChain(chain, pub, [{ ...c0, retired_at: new Date(Math.max(Date.parse(at1), Date.parse(consoleAt)) + 60_000).toISOString() }], []);
			check("F2/F3: a retired key proves approvals made before its retirement, counted as retired",
				retiredAfterBoth.ok && retiredAfterBoth.counts.retired === 2 && retiredAfterBoth.counts.passkey === 2, JSON.stringify(retiredAfterBoth).slice(0, 300));
			const retiredBefore = verifyChain(chain, pub, [{ ...c0, retired_at: earlier }], []);
			check("F2: a retired key does NOT prove an approval made after its retirement (proof-failed, says retired)",
				!retiredBefore.ok && retiredBefore.kind === "proof-failed" && retiredBefore.seq === 1 && /retired at/.test(retiredBefore.why), failText(retiredBefore));
			const noRetAt = verifyChain(chain, pub, [{ ...c0, retired_at: "not a time" }], []);
			check("F2: a retired entry without a usable retired_at cannot be checked (key-missing)", !noRetAt.ok && noRetAt.kind === "key-missing" && /retired_at/.test(noRetAt.why), failText(noRetAt));
			const young = verifyChain(chain, pub, [{ ...c0, created: later }], []);
			check("F2: any key proves only approvals made at or after its registration (proof-failed otherwise)",
				!young.ok && young.kind === "proof-failed" && young.seq === 1 && /older than the approving passkey's registration/.test(young.why), failText(young));
			const noCreated = verifyChain(chain, pub, [{ ...c0, created: undefined as any }], []);
			check("F2: a credential with no registration time is accepted (nothing to bound it by)", noCreated.ok, failText(noCreated));
			// A record written before F2 (no approved_at): the plan's end (finished_at) bounds the approval from above.
			const old = clone(chain); delete (old[1].approval as any).approved_at; delete (old[2].approval as any).approved_at;
			const oldS = reseal(old, key, 1);
			const fin = String(oldS[1].finished_at), lastFin = Math.max(Date.parse(fin), Date.parse(String(oldS[2].finished_at)));
			const oldOk = verifyChain(oldS, pub, [{ ...c0, retired_at: new Date(lastFin + 1000).toISOString(), created: "2026-01-01T00:00:00.000Z" }], []);
			const oldYoung = verifyChain(oldS, pub, [{ ...c0, created: new Date(Date.parse(fin) + 1000).toISOString() }], []);
			check("F2: a record without approved_at is bounded by its finished_at: retired after it proves, registered after it fails",
				oldOk.ok && oldOk.counts.retired === 2 && !oldYoung.ok && oldYoung.kind === "proof-failed" && oldYoung.seq === 1, `${failText(oldOk)} | ${failText(oldYoung)}`);

			// ---- F3: a retired file that cannot be read is named, as an approval-proof problem ----
			const rf = verifyChain(chain, pub, [], [], { retiredError: "the retired passkey file (passkeys-retired.json) is unreadable or damaged" });
			const rfOk = verifyChain(chain, pub, creds, [], { retiredError: "damaged" });
			check("F3: a damaged retired file: approvals then fail as key-missing (never integrity), the why and the result name the file",
				!rf.ok && rf.kind === "key-missing" && /retired passkey file could not be read/.test(rf.why) && /passkeys-retired\.json/.test(String(rf.retired_error))
				&& rfOk.ok && rfOk.retired_error === "damaged", JSON.stringify(rf).slice(0, 300));
		}
		{
			// ---- F4: the verify is cached while its inputs are unchanged, at most VERIFY_CACHE_MS ----
			const cd = join(root, "f4");
			mkdirSync(join(cd, "audit"), { recursive: true }); mkdirSync(join(cd, "plans"), { recursive: true });
			writeFileSync(join(cd, "audit", "key.pub"), publicPem(key));
			let clock = Date.UTC(2026, 11, 13, 12, 0), logText = "";
			const a4 = createAudit({ file: join(cd, "audit", "chain.jsonl"), pubFile: join(cd, "audit", "key.pub"), key, planDir: join(cd, "plans"), scrub: (t) => t, warn: () => {},
				logText: () => logText, now: () => new Date(clock) });
			a4.start();
			const vin = () => ({ credentials: creds, retiredError: null });
			const runs = () => a4.verifyRuns();
			const v1 = (a4.view(1, vin()) as any).verify; const r1 = runs();
			const v2 = (a4.view(1, vin()) as any).verify; clock += VERIFY_CACHE_MS - 1; (a4.view(1, vin()) as any); const r2 = runs();
			check("F4: a second verify with nothing changed is a cache hit (also just under 10 minutes later), with the same result",
				v1?.ok === true && r1 === 1 && r2 === 1 && v2 === v1, `${r1} ${r2}`);
			clock += 2; a4.view(1, vin());
			check("F4: after 10 minutes the verify runs again", runs() === 2, String(runs()));
			a4.onPlanFinal(plan({ status: "denied", decision: { kind: "denied", at: new Date(clock).toISOString(), reason: "no" }, job: undefined, result: undefined }));
			a4.view(1, vin());
			check("F4: a record appended to the chain invalidates the cache", runs() === 3, String(runs()));
			a4.view(1, { credentials: [], retiredError: null });
			check("F4: other passkeys (a passkey removed or retired) invalidate the cache", runs() === 4, String(runs()));
			a4.view(1, { credentials: [], retiredError: "damaged" });
			check("F4: a retired-file error invalidates the cache", runs() === 5, String(runs()));
			logText = `## 2026-12-13\n\n**09:00 ${anchorText(readChain(join(cd, "audit", "chain.jsonl")).records[0])}\n`;
			const va = (a4.view(1, { credentials: [], retiredError: "damaged" }) as any).verify;
			check("F4: a new LOG.md anchor invalidates the cache (and is checked)", runs() === 6 && va?.anchors === 1, JSON.stringify(va).slice(0, 200));
			writeFileSync(join(cd, "audit", "key.pub"), publicPem(other));
			const vk = (a4.view(1, { credentials: [], retiredError: "damaged" }) as any).verify;
			check("F4: a changed key.pub invalidates the cache (the new key does not verify the chain)", runs() === 7 && vk?.ok === false && vk.kind === "integrity", JSON.stringify(vk).slice(0, 200));
		}
		// ---- roadmap 3.3 (incident memory, Task 2): memory records ----
		await memoryRecordChecks(check, root, key, other, pk, chain, creds, now);
	} finally { rmSync(root, { recursive: true, force: true }); }
}

/** Roadmap 3.3 Task 2: the audit trail's `memory` records (audit.ts buildMemoryRecord, verifyChain, createAudit.recordMemory),
 *  against a REAL memory store (memory.ts) in the scratch folder. Controller ruling 1: each record carries every written entry's
 *  hash and the verify compares them with entries.jsonl, so an unkeyed rewrite or append of the file is caught. */
async function memoryRecordChecks(check: Check, root: string, key: KeyObject, other: KeyObject, pk: ReturnType<typeof passkey>, liveChain: AuditRecord[], creds: Credential[], _fixed: Date) {
	// The real clock: the owner's confirmation must be younger than the scratch passkey's registration (F2's time bound).
	const now = new Date();
	const pub = (await import("node:crypto")).createPublicKey(key);
	// The 3.2 live-shaped chain (genesis + plan records) verifies unchanged, with and without an (empty) memory file.
	const plain = verifyChain(liveChain, pub, creds, []);
	const withEmpty = verifyChain(liveChain, pub, creds, [], { memory: { entries: [], why: null } });
	check("memory 3.3: the 3.2 live-shaped chain (genesis + plan records) still verifies; with no memory file given the memory comparison says \"not checked\", with an empty one \"checked\"",
		plain.ok && plain.memory_file === "not checked" && plain.counts.memory === 0 && withEmpty.ok && withEmpty.memory_file === "checked", `${failText(plain)} | ${failText(withEmpty)}`);

	const mdir = join(root, "memory");
	const store = createMemory(mdir, { now: () => now, scrub: (t) => t, planExists: () => true });
	const c = (n: number): MemoryContent => ({ match: { duty: "health", pattern: `selftest pattern ${n}` }, title: `Lesson ${n}`, cause: `Cause ${n}.`, fix: `Fix ${n}.`, plans: [], refs: [] });
	const view = (): MemoryFileView => memoryFileViewOf(store);
	// m1: a Claude Code write (admin token): one record, via claude-code.
	const e1 = store.append("entry", c(1), { author: "claude-code" });
	const r1 = buildMemoryRecord({ ids: [e1.id], entry_hashes: [e1.hash], content_hash: contentHash([c(1)]), author: "claude-code" }, "", 0, now);
	// m2, m3: one owner batch (drafts d1, d2), confirmed with ONE Touch ID at the broker's origin over the batch's content hash.
	const batchHash = contentHash([c(2), c(3)]);
	const v = pk.approve(memoryPurpose(["d2", "d1"], batchHash), ORIGIN_BROKER);
	const assertion = { via: "passkey" as const, credential: v.credential.id, purpose: v.purpose, nonce: v.nonce, origin: ORIGIN_BROKER, ...v.raw, approved_at: now.toISOString() };
	const e2 = store.append("entry", c(2), { author: "owner", draft: "d1", assertion });
	const e3 = store.append("entry", c(3), { author: "owner", draft: "d2", assertion });
	const r2 = buildMemoryRecord({ ids: [e2.id, e3.id], entry_hashes: [e2.hash, e3.hash], content_hash: batchHash, author: "owner", drafts: ["d2", "d1"], assertion }, "", 0, now);
	const mchain = chainOf([...liveChain.map(({ hash: _h, sig: _s, ...u }) => u as UnsealedRecord), r1, r2], key);
	const mv = view();
	const good = verifyChain(mchain, pub, creds, [], { memory: mv });
	check("memory 3.3: a chain with a Claude Code memory record and an owner batch record verifies against entries.jsonl (counts memory 2: owner 1, claude-code 1; plans' passkey count unchanged)",
		good.ok && good.memory_file === "checked" && good.counts.memory === 2 && good.counts.memory_owner === 1 && good.counts.claude_code === 1 && good.counts.passkey === 2 && mv.entries.length === 3 && mv.why === null,
		`${failText(good)} ${JSON.stringify((good as any).counts)}`);
	check("memory 3.3: the records hold the entry ids, EVERY written entry's hash in id order, the content hash, and the owner's draft ids sorted by number; the purpose names the drafts",
		JSON.stringify((r2.resolved as any).ids) === '["m2","m3"]' && JSON.stringify((r2.resolved as any).entry_hashes) === JSON.stringify([e2.hash, e3.hash]) && JSON.stringify((r2.resolved as any).drafts) === '["d1","d2"]'
		&& (r2.approval as any).purpose === `memory:d1,d2:${batchHash}` && r2.digest === batchHash && r1.approval.via === "claude-code" && r1.outcome === "memory" && r1.plan === null && r1.verb === "memory",
		JSON.stringify(r2.resolved).slice(0, 200));
	check("memory 3.3: memoryPurpose sorts draft ids by number (d2 before d10) and drops duplicates", memoryPurpose(["d10", "d2", "d2"], "ab") === "memory:d2,d10:ab");
	const idx1 = liveChain.length, idx2 = liveChain.length + 1;
	{
		// A moved content_hash under the kept owner assertion (re-sealed by the broker key's holder, Ruling E): proof-failed.
		const t = clone(mchain); (t[idx2].resolved as any).content_hash = contentHash([c(9)]); t[idx2].digest = (t[idx2].resolved as any).content_hash;
		const r = verifyChain(reseal(t, key, idx2), pub, creds, [], { memory: mv });
		check("memory 3.3: a moved content_hash on an owner record (re-sealed with the broker key) is proof-failed: the purpose no longer matches", !r.ok && r.kind === "proof-failed" && r.seq === idx2 && /purpose/.test(r.why), failText(r));
		const t2 = clone(mchain); (t2[idx1].resolved as any).content_hash = contentHash([c(9)]); t2[idx1].digest = (t2[idx1].resolved as any).content_hash;
		const r2b = verifyChain(reseal(t2, key, idx1), pub, creds, [], { memory: mv });
		check("memory 3.3: a moved content_hash on a Claude Code record is proof-failed against the entries' own contents", !r2b.ok && r2b.kind === "proof-failed" && r2b.seq === idx1 && /content hash/.test(r2b.why), failText(r2b));
		// The owner's assertion moved onto a record of other entries (same drafts, same hash, but its entries hold other content).
		const t3 = clone(mchain); (t3[idx2].approval as any).origin = CONSOLE;
		const r3 = verifyChain(reseal(t3, key, idx2), pub, creds, [], { memory: mv });
		check("memory 3.3: an owner memory confirmation at the console's origin is proof-failed (broker origin only)", !r3.ok && r3.kind === "proof-failed" && r3.seq === idx2 && /origin/.test(r3.why), failText(r3));
		const t4 = clone(mchain); t4[idx2].approval = { via: "claude-code" };
		const r4 = verifyChain(reseal(t4, key, idx2), pub, creds, [], { memory: mv });
		check("memory 3.3: an owner record re-labelled as a Claude Code approval is proof-failed", !r4.ok && r4.kind === "proof-failed" && r4.seq === idx2, failText(r4));
		const t5 = clone(mchain); t5[1].approval = { via: "claude-code" };
		const r5 = verifyChain(reseal(t5, key, 1), pub, creds, [], { memory: mv });
		check("memory 3.3: approval via claude-code on a PLAN record is proof-failed (valid only on memory records)", !r5.ok && r5.kind === "proof-failed" && r5.seq === 1, failText(r5));
		const r6 = verifyChain(mchain, pub, [], [], { memory: mv });
		check("memory 3.3: an owner confirmation whose passkey is gone is key-missing (Claude Code record still proves)", !r6.ok && r6.counts.claude_code === 1 && r6.approval_failures.key_missing >= 1, failText(r6));
		const t7 = clone(mchain); (t7[idx2].resolved as any).ids = ["m3", "m4"];
		const r7 = verifyChain(reseal(t7, key, idx2), pub, creds, []);
		check("memory 3.3: memory records whose entry ids do not continue in order are proof-failed even without the file", !r7.ok && r7.kind === "proof-failed" && r7.seq === idx2, failText(r7));
	}
	{
		// A broker-key holder writes OTHER content under the owner's kept assertion (record hashes match the file, the purpose
		// matches the record): the content hash no longer matches what was written, so it is proof-failed.
		const sw = createMemory(join(root, "memory-swap"), { now: () => now, scrub: (t) => t, planExists: () => true });
		const s1 = sw.append("entry", c(1), { author: "claude-code" });
		const s2 = sw.append("entry", c(5), { author: "owner", draft: "d1", assertion });
		const s3 = sw.append("entry", c(6), { author: "owner", draft: "d2", assertion });
		const swChain = chainOf([...liveChain.map(({ hash: _h, sig: _s, ...u }) => u as UnsealedRecord),
			buildMemoryRecord({ ids: [s1.id], entry_hashes: [s1.hash], content_hash: contentHash([c(1)]), author: "claude-code" }, "", 0, now),
			buildMemoryRecord({ ids: [s2.id, s3.id], entry_hashes: [s2.hash, s3.hash], content_hash: batchHash, author: "owner", drafts: ["d1", "d2"], assertion }, "", 0, now)], key);
		const r = verifyChain(swChain, pub, creds, [], { memory: memoryFileViewOf(sw) });
		check("memory 3.3: other content written under the owner's kept assertion is proof-failed (the content hash is not the written entries')", !r.ok && r.kind === "proof-failed" && r.seq === liveChain.length + 1 && /content hash/.test(r.why), failText(r));
	}
	{
		// ---- RSI R1 Task 2: a suspension is ONE record with approval { via: "broker-rule", rule }; a reinstate is an owner record ----
		const su = createMemory(join(root, "memory-suspend"), { now: () => now, scrub: (t) => t, planExists: () => true });
		const rec = (es: any[], extra: Record<string, unknown>) => buildMemoryRecord({ ids: es.map((e) => e.id), entry_hashes: es.map((e) => e.hash), content_hash: batchHashOf(es), ...extra } as any, "", 0, now);
		const a1 = su.append("entry", c(1), { author: "claude-code" }); // m1
		const a2 = su.append("suspend" as any, null, { author: "broker-rule", target: "m1", reason: "trial-floor: floor on 2026.12.16" } as any); // m2
		const rb = rec([a2], { author: "broker-rule", rule: "trial-floor" });
		// m3: the owner's reinstate (draft d1) and m4: the owner's supersede of the same head (draft d2) in ONE batch (Review Focus 3:
		// prepared in order, the reinstate first; the supersede still names the head m1).
		const prep = su.prepare([{ kind: "reinstate" as any, content: null, meta: { author: "owner", draft: "d1", target: "m1", assertion: { via: "passkey", credential: "x", purpose: "x", nonce: "x", authenticatorData: "x", clientDataJSON: "x", signature: "x" } } },
			{ kind: "supersede", content: c(11), meta: { author: "owner", draft: "d2", target: "m1", assertion: { via: "passkey", credential: "x", purpose: "x", nonce: "x", authenticatorData: "x", clientDataJSON: "x", signature: "x" } } }]);
		const bh = batchHashOf(prep);
		const va = pk.approve(memoryPurpose(["d1", "d2"], bh), ORIGIN_BROKER);
		const asr = { via: "passkey" as const, credential: va.credential.id, purpose: va.purpose, nonce: va.nonce, origin: ORIGIN_BROKER, ...va.raw, approved_at: now.toISOString() };
		const a3 = su.append("reinstate" as any, null, { author: "owner", draft: "d1", target: "m1", assertion: asr });
		const a4 = su.append("supersede", c(11), { author: "owner", draft: "d2", target: "m1", assertion: asr });
		const a5 = su.append("suspend" as any, null, { author: "broker-rule", target: "m4", reason: "trial-harm: hurts on 2026.12.16 and 2026.12.17" } as any); // m5
		const sChain = chainOf([...liveChain.map(({ hash: _h, sig: _s, ...u }) => u as UnsealedRecord), rec([a1], { author: "claude-code" }), rb,
			rec([a3, a4], { author: "owner", drafts: ["d1", "d2"], assertion: asr }), rec([a5], { author: "broker-rule", rule: "trial-harm" })], key);
		const sv = memoryFileViewOf(su);
		const ok = verifyChain(sChain, pub, creds, [], { memory: sv });
		const i0 = liveChain.length; // the Claude Code record; +1 the first suspension, +2 the owner batch, +3 the second suspension
		check("suspend R1: a suspension record carries approval { via: broker-rule, rule } (no drafts, no assertion) and names the broker in its summary",
			rb.approval.via === "broker-rule" && (rb.approval as any).rule === "trial-floor" && (rb.resolved as any).author === "broker-rule" && (rb.resolved as any).drafts === undefined
			&& /broker/.test(rb.summary) && rb.outcome === "memory" && rb.verb === "memory" && rb.plan === null, JSON.stringify(rb).slice(0, 300));
		check("suspend R1: Claude Code entry, suspension, owner reinstate + supersede batch, second suspension verify both ways (memory 4: broker 2, owner 1, Claude Code 1)",
			ok.ok && ok.memory_file === "checked" && ok.counts.memory === 4 && ok.counts.memory_broker === 2 && ok.counts.memory_owner === 1 && ok.counts.claude_code === 1, `${failText(ok)} ${JSON.stringify((ok as any).counts)}`);
		check("suspend R1: the light views name the broker's rule (lightApproval keeps the rule; lightMemory keeps the author)",
			JSON.stringify(lightApproval(rb.approval)) === JSON.stringify({ via: "broker-rule", rule: "trial-floor" })
			&& lightMemory(sChain[i0 + 1]).memory?.author === "broker-rule" && lightMemory(sChain[i0 + 1]).memory?.count === 1, JSON.stringify(lightApproval(rb.approval)));
		const bad = (name: string, t: AuditRecord[], at: number, want: RegExp, withFile = true) => {
			const r = verifyChain(reseal(t, key, at), pub, creds, [], withFile ? { memory: sv } : {});
			check(`suspend R1: ${name}`, !r.ok && r.kind === "proof-failed" && r.seq === at && want.test(r.why), failText(r));
		};
		{ const t = clone(sChain); (t[i0 + 1].approval as any).rule = "trial-whim"; bad("a broker-rule approval with an unknown rule is proof-failed (with or without the file)", t, i0 + 1, /rule/); bad("(the same, without the file)", t, i0 + 1, /rule/, false); }
		{ const t = clone(sChain); t[i0 + 1].approval = { via: "claude-code" }; bad("a suspension re-labelled as a Claude Code approval is proof-failed", t, i0 + 1, /Claude Code|broker/); }
		{ const t = clone(sChain); (t[i0 + 1].resolved as any).author = "claude-code"; t[i0 + 1].approval = { via: "claude-code" }; t[i0 + 1].summary = "memory: m2 written by Claude Code";
			bad("a suspend line under a Claude Code record (author and approval both claude-code) is proof-failed against the file", t, i0 + 1, /suspend/); }
		{ const t = clone(sChain); (t[i0].resolved as any).author = "broker-rule"; t[i0].approval = { via: "broker-rule", rule: "trial-floor" } as any;
			bad("a broker-rule approval over an ENTRY line (not a suspend) is proof-failed against the file", t, i0, /suspend/); }
		{ const t = clone(sChain); t[1].approval = { via: "broker-rule", rule: "trial-floor" } as any; bad("a broker-rule approval on a PLAN record is proof-failed", t, 1, /approval kind|broker-rule/); }
		{ const t = clone(sChain); (t[i0 + 1].resolved as any).drafts = ["d1"]; bad("a broker-rule record with draft ids is proof-failed", t, i0 + 1, /draft/); }
		let e1s = "", e2s = "", e3s = "", e4s = "";
		try { buildMemoryRecord({ ids: [a2.id], entry_hashes: [a2.hash], content_hash: batchHashOf([a2]), author: "broker-rule", rule: "trial-floor", drafts: ["d1"] } as any, "", 0, now); } catch (e: any) { e1s = String(e?.message); }
		try { buildMemoryRecord({ ids: [a2.id], entry_hashes: [a2.hash], content_hash: batchHashOf([a2]), author: "broker-rule", rule: "trial-floor", assertion: asr } as any, "", 0, now); } catch (e: any) { e2s = String(e?.message); }
		try { buildMemoryRecord({ ids: [a2.id], entry_hashes: [a2.hash], content_hash: batchHashOf([a2]), author: "broker-rule", rule: "nope" } as any, "", 0, now); } catch (e: any) { e3s = String(e?.message); }
		try { buildMemoryRecord({ ids: [a2.id, a3.id], entry_hashes: [a2.hash, a3.hash], content_hash: batchHashOf([a2, a3]), author: "broker-rule", rule: "trial-harm" } as any, "", 0, now); } catch (e: any) { e4s = String(e?.message); }
		check("suspend R1: buildMemoryRecord refuses a broker-rule record with drafts, with an assertion, with an unknown rule, or over more than one entry",
			/no drafts or assertion/.test(e1s) && /no drafts or assertion/.test(e2s) && /rule/.test(e3s) && /one entry/.test(e4s), `${e1s} | ${e2s} | ${e3s} | ${e4s}`);
		// A suspend line appended without the broker's record (the store's own append, as a hand edit would): an integrity failure.
		const sh = createMemory(join(root, "memory-suspend-hand"), { now: () => now, scrub: (t) => t, planExists: () => true });
		const h1 = sh.append("entry", c(1), { author: "claude-code" });
		const hChain = chainOf([...liveChain.map(({ hash: _h, sig: _s, ...u }) => u as UnsealedRecord), rec([h1], { author: "claude-code" })], key);
		const hOk = verifyChain(hChain, pub, creds, [], { memory: memoryFileViewOf(sh) });
		sh.append("suspend" as any, null, { author: "broker-rule", target: "m1", reason: "by hand" } as any);
		const hBad = verifyChain(hChain, pub, creds, [], { memory: memoryFileViewOf(sh) });
		check("suspend R1: a suspend line with no audit record (written beside the broker) is an integrity failure naming it",
			hOk.ok && !hBad.ok && hBad.kind === "integrity" && /m2/.test(hBad.why) && /no audit memory record/.test(hBad.why), `${failText(hOk)} | ${failText(hBad)}`);
	}
	let threw = "";
	try { buildMemoryRecord({ ids: ["m4"], entry_hashes: [e1.hash], content_hash: batchHash, author: "owner", drafts: ["d1"], assertion: { ...assertion, origin: CONSOLE } }, "", 0, now); } catch (e: any) { threw = String(e?.message); }
	let threw2 = "";
	try { buildMemoryRecord({ ids: ["m4"], entry_hashes: [e1.hash], content_hash: batchHash, author: "claude-code", assertion }, "", 0, now); } catch (e: any) { threw2 = String(e?.message); }
	check("memory 3.3: buildMemoryRecord refuses an owner assertion at another origin or for another batch, and a Claude Code record with an assertion", /origin/.test(threw) && /no drafts or assertion/.test(threw2) && MEMORY_ORIGIN === ORIGIN_BROKER, `${threw} | ${threw2}`);

	// Controller ruling 1: an UNKEYED rewrite of entries.jsonl (the store's own hash chain recomputed, so the store reads it
	// happily) is caught by the audit verify; so is an entry appended without the broker's record, and a broken file.
	const file = join(mdir, "entries.jsonl");
	const original = readFileSync(file, "utf8");
	{
		const lines = original.trim().split("\n").map((l) => JSON.parse(l));
		lines[0].title = "Rewritten lesson";
		let prev = "0".repeat(64);
		for (const l of lines) { delete l.hash; l.prev = prev; l.hash = entryHash(l); prev = l.hash; }
		writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
		const sv = store.verifyFile();
		const r = verifyChain(mchain, pub, creds, [], { memory: view() });
		check("memory 3.3: an unkeyed rewrite of entries.jsonl (store hash chain recomputed, so the store still reads it) is an integrity failure at the record that wrote m1",
			sv.ok && !r.ok && r.kind === "integrity" && r.seq === idx1 && /rewritten/.test(r.why), `${JSON.stringify(sv)} ${failText(r)}`);
		writeFileSync(file, original);
	}
	{
		store.append("entry", c(4), { author: "claude-code" }); // no audit record for m4
		const r = verifyChain(mchain, pub, creds, [], { memory: view() });
		check("memory 3.3: an entry appended without its audit record is an integrity failure (no audit memory record covers it)", !r.ok && r.kind === "integrity" && /m4/.test(r.why) && /no audit memory record/.test(r.why), failText(r));
		writeFileSync(file, original);
		const cut = original.trim().split("\n").slice(0, 2).join("\n") + "\n";
		writeFileSync(file, cut);
		const rc = verifyChain(mchain, pub, creds, [], { memory: view() });
		check("memory 3.3: entries cut from the end of entries.jsonl are an integrity failure at the record that names them", !rc.ok && rc.kind === "integrity" && rc.seq === idx2 && /holds only 2/.test(rc.why), failText(rc));
		writeFileSync(file, original + '{"id":"m4","kind"');
		const rt = verifyChain(mchain, pub, creds, [], { memory: view() });
		check("memory 3.3: a torn entries.jsonl is an integrity failure naming the file", !rt.ok && rt.kind === "integrity" && /entries.jsonl does not verify/.test(rt.why), failText(rt));
		writeFileSync(file, original);
	}

	// createAudit: memoryBlocked / recordMemory, and view()'s verify reads the memory dep (its result is part of the cache key).
	{
		const cd = join(root, "memaudit");
		mkdirSync(join(cd, "audit"), { recursive: true }); mkdirSync(join(cd, "plans"), { recursive: true });
		writeFileSync(join(cd, "audit", "key.pub"), publicPem(key));
		const md = join(cd, "memory");
		const st = createMemory(md, { now: () => now, scrub: (t) => t, planExists: () => true });
		const none = createAudit({ file: join(cd, "audit", "none.jsonl"), pubFile: join(cd, "audit", "key.pub"), key: null, keyNote: "no audit key (test)", planDir: join(cd, "plans"), warn: () => {} });
		none.start();
		let noKeyThrew = false;
		try { none.recordMemory({ ids: ["m1"], entry_hashes: ["a".repeat(64)], content_hash: "b".repeat(64), author: "claude-code" }); } catch { noKeyThrew = true; }
		check("memory 3.3: with no audit key memoryBlocked says why and recordMemory throws (the routes answer 503 before writing)", none.memoryBlocked() === "no audit key (test)" && noKeyThrew && !existsSync(join(cd, "audit", "none.jsonl")));
		const a = createAudit({ file: join(cd, "audit", "chain.jsonl"), pubFile: join(cd, "audit", "key.pub"), key, planDir: join(cd, "plans"), warn: () => {}, logText: () => "",
			memory: () => memoryFileViewOf(st), verifyCacheMs: 0 });
		a.start();
		const e = st.append("entry", c(1), { author: "claude-code" });
		const rec = a.recordMemory({ ids: [e.id], entry_hashes: [e.hash], content_hash: contentHash([c(1)]), author: "claude-code" });
		const vin = { credentials: creds, retiredError: null };
		const v1 = (a.view(5, vin) as any);
		check("memory 3.3: recordMemory appends one sealed memory record after genesis and the view's verify compares it with the store (ok, memory_file checked); the light record says via claude-code",
			a.memoryBlocked() === null && rec.seq === 1 && v1.verify?.ok === true && v1.verify?.memory_file === "checked" && v1.records?.[0]?.outcome === "memory" && v1.records?.[0]?.approval?.via === "claude-code",
			JSON.stringify(v1.verify).slice(0, 300));
		st.append("entry", c(2), { author: "claude-code" }); // an entry with no record
		const v2 = (a.view(5, vin) as any).verify;
		check("memory 3.3: the view's verify sees an entry appended without the broker (never a cached ok)", v2?.ok === false && v2?.kind === "integrity" && /m2/.test(String(v2?.why)), JSON.stringify(v2).slice(0, 300));
		const a2 = createAudit({ file: join(cd, "audit", "chain.jsonl"), pubFile: join(cd, "audit", "key.pub"), key: other, planDir: join(cd, "plans"), warn: () => {}, logText: () => "" });
		a2.start();
		check("memory 3.3: an audit key that does not match key.pub blocks memory writes (appends are off)", /does not match/.test(String(a2.memoryBlocked())));
	}
}
