// webauthn-selftest.ts: checks for roadmap 3.2 Task 1 (derivable WebAuthn challenges and per-route origins, webauthn.ts).
//
// Called from broker.ts --selftest through its check(). Every passkey here is a SOFTWARE P-256 key against a SCRATCH store in
// a temporary folder (never the live passkeys.json), and nothing reaches the host, the Keychain or a real authenticator.
//
// What is proven:
//   - A challenge is derivable: options.publicKey.challenge = challengeFor(purpose, nonce) = base64url(SHA-256(purpose "\n" nonce)).
//   - An assertion is accepted only at the origin its options were issued for, for the purpose it was issued for, once, and only
//     with user presence AND user verification.
//   - verifyAssertion returns what the audit chain (Task 2) keeps: credential, purpose, nonce and the raw assertion fields.
//   - verifyStoredAssertion (pure: no challenge map, no clock) re-checks such a kept assertion later: true for the kept one, false
//     for any changed byte, purpose, nonce, origin or credential.
//   - Stage 2 (roadmap 3.2 Task 5): the console origin is gone from every LIVE ceremony. Options, registration and verify at
//     http://localhost:8470 are refused (no challenge issued); only ORIGIN_BROKER (or a store's test-only `origin`) is live.
//     verifyStoredAssertion still re-checks an assertion signed at the console origin in stage 1, so old audit records verify.
//   - The challenge cap is the broker origin's alone (the console's pool of 64 went with the console's routes).
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as webauthnModule from "./webauthn.ts";
import { challengeFor, createWebAuthn, MAX_CHALLENGES, ORIGIN_BROKER, RP_ID, verifyStoredAssertion, WebAuthnError } from "./webauthn.ts";

/** The console's origin in stage 1, as a LITERAL (webauthn.ts no longer exports it): every live ceremony must refuse it now,
 *  while a kept stage-1 assertion signed there must still re-verify (audit.ts AUDIT_ORIGINS keeps the same literal). */
const CONSOLE = "http://localhost:8470";

type Check = (name: string, ok: boolean, detail?: string) => void;
type Soft = { privateKey: KeyObject; spki: Buffer; credId: Buffer };

const H = (x: Buffer | string) => createHash("sha256").update(x).digest();
/** Authenticator data: RP ID hash | flags | counter (0), plus attested credential data for a registration. */
const authData = (flags: number, credId?: Buffer, rp = RP_ID) => Buffer.concat([H(rp), Buffer.from([flags]), Buffer.alloc(4),
	...(credId ? [Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from([0xa0])] : [])]);
const cdj = (type: string, challenge: string, origin: string, extra: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ type, challenge, origin, ...extra }));
const softKey = (): Soft => {
	const kp = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return { privateKey: kp.privateKey, spki: kp.publicKey.export({ type: "spki", format: "der" }) as Buffer, credId: randomBytes(16) };
};
const regBody = (k: Soft, challenge: string, origin: string, existing?: unknown) => ({
	id: k.credId.toString("base64url"), publicKey: k.spki.toString("base64url"), publicKeyAlgorithm: -7, label: "selftest",
	clientDataJSON: cdj("webauthn.create", challenge, origin).toString("base64url"),
	authenticatorData: authData(0x45, k.credId).toString("base64url"), ...(existing ? { existing_assertion: existing } : {}) });
/** A signed assertion; `over` changes one thing at a time (flags, origin, RP ID, extra clientData fields). */
const assertWith = (k: Soft, challenge: string, origin: string, over: { flags?: number; rp?: string; extra?: Record<string, unknown> } = {}) => {
	const ad = authData(over.flags ?? 0x05, undefined, over.rp), c = cdj("webauthn.get", challenge, origin, over.extra);
	return { id: k.credId.toString("base64url"), clientDataJSON: c.toString("base64url"), authenticatorData: ad.toString("base64url"),
		signature: sign("sha256", Buffer.concat([ad, H(c)]), k.privateKey).toString("base64url") };
};
/** "ok", "refused: …" (a WebAuthnError: HTTP 400) or "crash: …" (anything else: HTTP 500). */
const outcome = (f: () => unknown) => { try { f(); return "ok"; } catch (e: any) { return e instanceof WebAuthnError ? `refused: ${e.message}` : `crash: ${e?.constructor?.name}: ${e?.message}`; } };
/** A copy of a base64url value with one byte changed (bit 0 flipped). */
const flip = (s: string, i: number) => { const b = Buffer.from(s, "base64url"); b[i] ^= 1; return b.toString("base64url"); };

export function webauthnSelftest(check: Check) {
	const dir = mkdtempSync(join(tmpdir(), "vmh000-webauthn-selftest-"));
	try {
		check("webauthn 3.2: ORIGIN_BROKER is exactly http://localhost:8471", ORIGIN_BROKER === "http://localhost:8471", ORIGIN_BROKER);
		check("webauthn 3.2 stage 2: webauthn.ts exports no console origin and no console pool any more (ORIGIN_CONSOLE, MAX_CONSOLE_CHALLENGES)",
			!("ORIGIN_CONSOLE" in webauthnModule) && !("MAX_CONSOLE_CHALLENGES" in webauthnModule), Object.keys(webauthnModule).join(","));

		// challengeFor: deterministic, base64url(SHA-256(purpose + "\n" + nonce)), different for another purpose or nonce.
		const n1 = randomBytes(32).toString("base64url");
		const c1 = challengeFor("approve:p-abcdefghij:00ff", n1);
		check("webauthn 3.2: challengeFor is deterministic and equals base64url(SHA-256(purpose \\n nonce))",
			c1 === challengeFor("approve:p-abcdefghij:00ff", n1) && c1 === H(`approve:p-abcdefghij:00ff\n${n1}`).toString("base64url") && /^[A-Za-z0-9_-]{43}$/.test(c1), c1);
		check("webauthn 3.2: challengeFor differs for another purpose or another nonce",
			c1 !== challengeFor("approve:p-abcdefghij:00fe", n1) && c1 !== challengeFor("approve:p-abcdefghij:00ff", randomBytes(32).toString("base64url")));

		// One store, registered at the BROKER origin (trust on first use), then a second passkey (register-extra signed by the
		// first), also at the broker origin: the only live origin since stage 2.
		const wa = createWebAuthn(join(dir, "passkeys.json"));
		const k1 = softKey(), k2 = softKey();
		const regB = wa.registrationOptions(ORIGIN_BROKER);
		check("webauthn 3.2: registration options carry a nonce and a challenge derived from it (purpose register)",
			typeof regB.nonce === "string" && Buffer.from(regB.nonce, "base64url").length === 32 && regB.publicKey.challenge === challengeFor("register", regB.nonce));
		const regAtWrong = outcome(() => wa.register(regBody(k1, regB.publicKey.challenge, CONSOLE), CONSOLE));
		check("webauthn 3.2: registration options issued for the broker origin are refused at the console origin", regAtWrong.startsWith("refused"), regAtWrong);
		const regB2 = wa.registrationOptions(ORIGIN_BROKER);
		const regOk = outcome(() => wa.register(regBody(k1, regB2.publicKey.challenge, ORIGIN_BROKER), ORIGIN_BROKER));
		check("webauthn 3.2: first registration accepted at the broker origin", regOk === "ok" && wa.count() === 1, regOk);
		const regC = wa.registrationOptions(ORIGIN_BROKER);
		const ex = (regC as any).existing;
		check("webauthn 3.2: a later registration's existing-assertion options are derivable too (purpose register-extra)",
			regC.existing_assertion_required === true && ex && ex.publicKey.challenge === challengeFor("register-extra", ex.nonce));
		const regExtra = outcome(() => wa.register(regBody(k2, regC.publicKey.challenge, ORIGIN_BROKER, assertWith(k1, ex.publicKey.challenge, ORIGIN_BROKER)), ORIGIN_BROKER));
		check("webauthn 3.2: register-extra at the broker origin accepted (signed for by the first passkey)", regExtra === "ok" && wa.count() === 2, regExtra);

		// Assertions at the broker origin.
		const purpose = `approve:p-abcdefghij:${"ab".repeat(32)}`;
		const o = wa.assertionOptions(purpose, ORIGIN_BROKER);
		check("webauthn 3.2: assertion options return { publicKey, nonce } with challenge = challengeFor(purpose, nonce)",
			typeof o.nonce === "string" && Buffer.from(o.nonce, "base64url").length === 32 && o.publicKey.challenge === challengeFor(purpose, o.nonce) && o.publicKey.rpId === RP_ID);
		const good = assertWith(k1, o.publicKey.challenge, ORIGIN_BROKER);
		let res: any;
		const okRes = outcome(() => { res = wa.verifyAssertion(good, purpose, ORIGIN_BROKER); });
		check("webauthn 3.2: an assertion at the right origin for the right purpose is accepted", okRes === "ok", okRes);
		check("webauthn 3.2: verifyAssertion returns credential, purpose, nonce and the raw assertion fields",
			res?.credential?.id === k1.credId.toString("base64url") && res?.purpose === purpose && res?.nonce === o.nonce
			&& res?.raw?.authenticatorData === good.authenticatorData && res?.raw?.clientDataJSON === good.clientDataJSON && res?.raw?.signature === good.signature
			&& Object.keys(res?.raw ?? {}).sort().join(",") === "authenticatorData,clientDataJSON,signature");
		const replay = outcome(() => wa.verifyAssertion(good, purpose, ORIGIN_BROKER));
		check("webauthn 3.2: the same challenge reused is refused (single use)", replay.startsWith("refused"), replay);

		// Wrong origin, three ways: clientData names the other origin; the verify call names the other origin; options issued for
		// one origin, clientData AND verify naming the other (the issued origin is kept with the nonce).
		const o2 = wa.assertionOptions("assert-test", ORIGIN_BROKER);
		const w1 = outcome(() => wa.verifyAssertion(assertWith(k1, o2.publicKey.challenge, "http://127.0.0.1:8471"), "assert-test", ORIGIN_BROKER));
		const o3 = wa.assertionOptions("assert-test", ORIGIN_BROKER);
		const w2 = outcome(() => wa.verifyAssertion(assertWith(k1, o3.publicKey.challenge, ORIGIN_BROKER), "assert-test", CONSOLE));
		const o4 = wa.assertionOptions("assert-test", ORIGIN_BROKER);
		const w3 = outcome(() => wa.verifyAssertion(assertWith(k1, o4.publicKey.challenge, CONSOLE), "assert-test", CONSOLE));
		check("webauthn 3.2: wrong origin refused (clientData origin, verify origin, or an origin other than the one issued for)",
			w1.startsWith("refused") && w2.startsWith("refused") && w3.startsWith("refused"), `${w1} | ${w2} | ${w3}`);

		const o5 = wa.assertionOptions("approve:p-other00000:00", ORIGIN_BROKER);
		const wp = outcome(() => wa.verifyAssertion(assertWith(k1, o5.publicKey.challenge, ORIGIN_BROKER), purpose, ORIGIN_BROKER));
		check("webauthn 3.2: a challenge issued for another purpose is refused", wp.startsWith("refused"), wp);
		const o6 = wa.assertionOptions("assert-test", ORIGIN_BROKER);
		const uv = outcome(() => wa.verifyAssertion(assertWith(k1, o6.publicKey.challenge, ORIGIN_BROKER, { flags: 0x01 }), "assert-test", ORIGIN_BROKER));
		check("webauthn 3.2: an assertion without the UV flag is refused", uv.startsWith("refused"), uv);
		const forged = outcome(() => wa.verifyAssertion(assertWith(k1, challengeFor("assert-test", randomBytes(32).toString("base64url")), ORIGIN_BROKER), "assert-test", ORIGIN_BROKER));
		check("webauthn 3.2: a well-formed challenge for a nonce the broker never issued is refused", forged.startsWith("refused"), forged);

		// Stage 2 (Task 5, controller note 1): the console origin is refused by EVERY live ceremony, and none of them issues a
		// challenge for it: registration options, registration, assertion options (any purpose: a test, register-extra, an
		// approval) and verify. A correctly signed assertion naming the console origin is refused as well.
		{
			const live0 = wa.liveChallenges();
			const cRegOpts = outcome(() => wa.registrationOptions(CONSOLE));
			const cOpts = ["assert-test", "register-extra", purpose].map((pu) => outcome(() => wa.assertionOptions(pu, CONSOLE)));
			const liveAfterOpts = wa.liveChallenges();
			const ob = wa.assertionOptions("assert-test", ORIGIN_BROKER);
			const cVerify = outcome(() => wa.verifyAssertion(assertWith(k2, ob.publicKey.challenge, CONSOLE), "assert-test", CONSOLE));
			const rb = wa.registrationOptions(ORIGIN_BROKER);
			const cReg = outcome(() => wa.register(regBody(softKey(), rb.publicKey.challenge, CONSOLE, assertWith(k1, (rb as any).existing.publicKey.challenge, CONSOLE)), CONSOLE));
			const all = [cRegOpts, ...cOpts, cVerify, cReg];
			check("webauthn 3.2 stage 2: the console origin is refused by every live ceremony (registration options, registration, assertion options for any purpose, verify)",
				all.every((x) => x.startsWith("refused")) && wa.count() === 2, all.join(" | "));
			check("webauthn 3.2 stage 2: the refusal names the broker's approval page, and no challenge is ever issued for the console origin",
				/http:\/\/localhost:8471\/approve\//.test(cRegOpts) && cOpts.every((x) => /localhost:8471\/approve\//.test(x)) && liveAfterOpts === live0, `${cRegOpts}; live ${liveAfterOpts} (was ${live0})`);
			// A store bound to another origin (the dev page check's http://localhost:<port>) accepts only that one, never the broker's.
			const wo = createWebAuthn(join(dir, "passkeys-origin.json"), { origin: "http://localhost:18471" });
			const woB = outcome(() => wo.registrationOptions(ORIGIN_BROKER)), woOk = outcome(() => wo.registrationOptions("http://localhost:18471"));
			check("webauthn 3.2 stage 2: a store's test-only `origin` is its ONE live origin (the broker origin refused there)", woB.startsWith("refused") && woOk === "ok", `${woB} / ${woOk}`);
		}

		// verifyStoredAssertion: pure re-verification of the kept assertion (after the live challenge was consumed).
		const cred = res?.credential, raw = res?.raw, nonce = res?.nonce;
		check("webauthn 3.2: verifyStoredAssertion is true for the kept assertion (after its challenge was consumed)",
			!!cred && verifyStoredAssertion(raw, cred, purpose, nonce, ORIGIN_BROKER) === true);
		let changedAny = 0, total = 0;
		for (const f of ["authenticatorData", "clientDataJSON", "signature"] as const) {
			const len = Buffer.from(raw?.[f] ?? "", "base64url").length;
			for (let i = 0; i < len; i++) { total++; if (verifyStoredAssertion({ ...raw, [f]: flip(raw[f], i) }, cred, purpose, nonce, ORIGIN_BROKER)) changedAny++; }
		}
		check("webauthn 3.2: verifyStoredAssertion is false for every single changed byte of authenticatorData, clientDataJSON or signature",
			total > 100 && changedAny === 0, `${changedAny} of ${total} changed bytes still verified`);
		check("webauthn 3.2: verifyStoredAssertion is false for another purpose, another nonce or another origin",
			!verifyStoredAssertion(raw, cred, `approve:p-abcdefghij:${"ab".repeat(31)}ac`, nonce, ORIGIN_BROKER)
			&& !verifyStoredAssertion(raw, cred, purpose, randomBytes(32).toString("base64url"), ORIGIN_BROKER)
			&& !verifyStoredAssertion(raw, cred, purpose, nonce, CONSOLE));
		const otherCred = wa.verifyAssertion(assertWith(k2, wa.assertionOptions("assert-test", ORIGIN_BROKER).publicKey.challenge, ORIGIN_BROKER), "assert-test", ORIGIN_BROKER).credential;
		check("webauthn 3.2: verifyStoredAssertion is false against another credential's key", !verifyStoredAssertion(raw, otherCred, purpose, nonce, ORIGIN_BROKER));
		// Signed assertions that are otherwise valid but miss one rule: no UV, cross-origin, wrong type, other RP ID.
		const nS = randomBytes(32).toString("base64url"), chS = challengeFor(purpose, nS);
		const noUv = assertWith(k1, chS, ORIGIN_BROKER, { flags: 0x01 }), xo = assertWith(k1, chS, ORIGIN_BROKER, { extra: { crossOrigin: true } });
		const rp = assertWith(k1, chS, ORIGIN_BROKER, { rp: "evil.example" });
		const ty = (() => { const ad = authData(0x05), c = cdj("webauthn.create", chS, ORIGIN_BROKER);
			return { clientDataJSON: c.toString("base64url"), authenticatorData: ad.toString("base64url"), signature: sign("sha256", Buffer.concat([ad, H(c)]), k1.privateKey).toString("base64url") }; })();
		const fresh = assertWith(k1, chS, ORIGIN_BROKER);
		check("webauthn 3.2: verifyStoredAssertion refuses signed assertions without UV, cross-origin, of type webauthn.create or for another RP ID (and accepts the same one without the fault)",
			verifyStoredAssertion(fresh, cred, purpose, nS, ORIGIN_BROKER) && !verifyStoredAssertion(noUv, cred, purpose, nS, ORIGIN_BROKER)
			&& !verifyStoredAssertion(xo, cred, purpose, nS, ORIGIN_BROKER) && !verifyStoredAssertion(ty, cred, purpose, nS, ORIGIN_BROKER)
			&& !verifyStoredAssertion(rp, cred, purpose, nS, ORIGIN_BROKER));
		const junk = [null, undefined, {}, { authenticatorData: "!!", clientDataJSON: "x", signature: "y" }, { ...raw, clientDataJSON: Buffer.from("null").toString("base64url") }];
		check("webauthn 3.2: verifyStoredAssertion returns false (never throws) for malformed input",
			junk.every((j) => outcome(() => { if (verifyStoredAssertion(j as any, cred, purpose, nonce, ORIGIN_BROKER) !== false) throw new Error("not false"); }) === "ok")
			&& outcome(() => { if (verifyStoredAssertion(raw, null as any, purpose, nonce, ORIGIN_BROKER) !== false) throw new Error("not false"); }) === "ok");

		// Roadmap 3.2 Task 3 (folded from Task 1's review): the challenge map is keyed by the derived challenge, capped, swept on
		// issue AND on verify, with an injectable clock; verifyStoredAssertion refuses a malformed nonce or a purpose with a newline.
		{
			let t = 1_000_000;
			const wc = createWebAuthn(join(dir, "passkeys-cap.json"), { now: () => t, maxChallenges: 4 }); // the broker origin holds the whole cap
			const kc = softKey();
			wc.register(regBody(kc, wc.registrationOptions(ORIGIN_BROKER).publicKey.challenge, ORIGIN_BROKER), ORIGIN_BROKER);
			check("webauthn 3.2 T3: the live challenge count is visible (liveChallenges) and a used challenge is gone", wc.liveChallenges() === 0, String(wc.liveChallenges()));
			const opts4 = [0, 1, 2, 3].map(() => wc.assertionOptions("assert-test", ORIGIN_BROKER));
			let capErr: any;
			try { wc.assertionOptions("assert-test", ORIGIN_BROKER); } catch (e) { capErr = e; }
			check("webauthn 3.2 T3: a full challenge map refuses new options with a WebAuthnError of status 429",
				capErr instanceof WebAuthnError && (capErr as any).status === 429 && wc.liveChallenges() === 4, `${capErr?.message} status ${(capErr as any)?.status}`);
			const live = outcome(() => wc.verifyAssertion(assertWith(kc, opts4[0].publicKey.challenge, ORIGIN_BROKER), "assert-test", ORIGIN_BROKER));
			check("webauthn 3.2 T3: a challenge from the full map still verifies (and frees its slot)", live === "ok" && wc.liveChallenges() === 3, live);
			t += 121_000; // past the 2-minute life of the other three
			const late = outcome(() => wc.verifyAssertion(assertWith(kc, opts4[1].publicKey.challenge, ORIGIN_BROKER), "assert-test", ORIGIN_BROKER));
			check("webauthn 3.2 T3: an expired challenge is refused (injected clock) and the verify sweeps every expired entry",
				late.startsWith("refused") && wc.liveChallenges() === 0, `${late}; ${wc.liveChallenges()} live`);
			[0, 1, 2, 3].forEach(() => wc.assertionOptions("assert-test", ORIGIN_BROKER));
			t += 121_000;
			const after = outcome(() => wc.assertionOptions("assert-test", ORIGIN_BROKER));
			check("webauthn 3.2 T3: once the entries have expired, new options are issued again (swept on issue)", after === "ok" && wc.liveChallenges() === 1, after);
			// Stage 2 (controller note 3): the console's pool went with its routes; the broker origin gets the WHOLE cap (4 here),
			// a fifth is refused with the broker page's own 429 text, and the console origin is not a pool any more but a refusal.
			t += 121_000;
			const whole = [0, 1, 2, 3].map(() => outcome(() => wc.assertionOptions("assert-test", ORIGIN_BROKER)));
			let bFull: any; try { wc.assertionOptions("assert-test", ORIGIN_BROKER); } catch (e) { bFull = e; }
			const cGone = outcome(() => wc.assertionOptions("assert-test", CONSOLE));
			check("webauthn 3.2 stage 2: the broker origin holds the whole cap (4 of 4 issued, the fifth 429 naming another local program); the console origin is refused, not pooled",
				whole.every((x) => x === "ok") && bFull instanceof WebAuthnError && bFull.status === 429 && /another local program/.test(bFull.message) && cGone.startsWith("refused") && !/429|full/.test(cGone),
				`${whole.join(",")} / ${bFull?.message} / ${cGone}`);
			check("webauthn 3.2 stage 2: the default cap is MAX_CHALLENGES (256), all of it the broker origin's", MAX_CHALLENGES === 256);
			const n = randomBytes(32).toString("base64url"), pu = "assert-test";
			const sa = assertWith(kc, challengeFor(pu, n), ORIGIN_BROKER), cr = wc.credentials()[0];
			check("webauthn 3.2 T3: verifyStoredAssertion accepts a well-formed nonce (control)", verifyStoredAssertion(sa, cr, pu, n, ORIGIN_BROKER) === true);
			const shortN = n.slice(0, 42), longN = `${n}A`, badN = `${n.slice(0, 42)}+`;
			const sShort = assertWith(kc, challengeFor(pu, shortN), ORIGIN_BROKER), sLong = assertWith(kc, challengeFor(pu, longN), ORIGIN_BROKER), sBad = assertWith(kc, challengeFor(pu, badN), ORIGIN_BROKER);
			check("webauthn 3.2 T3: verifyStoredAssertion refuses a nonce that is not 43 base64url characters (even with a valid signature over its challenge)",
				!verifyStoredAssertion(sShort, cr, pu, shortN, ORIGIN_BROKER) && !verifyStoredAssertion(sLong, cr, pu, longN, ORIGIN_BROKER) && !verifyStoredAssertion(sBad, cr, pu, badN, ORIGIN_BROKER));
			const nlP = "approve:p-abcdefghij:00\nextra", sNl = assertWith(kc, challengeFor(nlP, n), ORIGIN_BROKER);
			// Controller note 1: a stage-1 assertion, signed at the console origin over a derived challenge, still re-verifies with
			// verifyStoredAssertion at that origin (old audit records), though no live ceremony accepts the origin any more.
			const sC = assertWith(kc, challengeFor(pu, n), CONSOLE);
			check("webauthn 3.2 stage 2: verifyStoredAssertion still verifies a kept stage-1 assertion signed at the console origin (and not at the broker origin)",
				verifyStoredAssertion(sC, cr, pu, n, CONSOLE) === true && verifyStoredAssertion(sC, cr, pu, n, ORIGIN_BROKER) === false);
			check("webauthn 3.2 T3: verifyStoredAssertion refuses a purpose containing a newline (even with a valid signature over its challenge)",
				!verifyStoredAssertion(sNl, cr, nlP, n, ORIGIN_BROKER));
		}
		{
			// Final review I2a: a retired passkey. A scratch store with two soft passkeys; retire() takes the second out: it lands
			// in the retired file next to the store (public fields and retired_at only, mode 600), no live ceremony offers or
			// accepts it any more (allowCredentials, verifyAssertion), and retiredCredentials() gives it to the verifier.
			const wr = createWebAuthn(join(dir, "passkeys-retire.json"));
			const ka = softKey(), kb = softKey();
			wr.register(regBody(ka, wr.registrationOptions(ORIGIN_BROKER).publicKey.challenge, ORIGIN_BROKER), ORIGIN_BROKER);
			const ro = wr.registrationOptions(ORIGIN_BROKER) as any;
			wr.register(regBody(kb, ro.publicKey.challenge, ORIGIN_BROKER, assertWith(ka, ro.existing.publicKey.challenge, ORIGIN_BROKER)), ORIGIN_BROKER);
			const idB = kb.credId.toString("base64url");
			const gone = wr.retire(idB);
			const file = webauthnModule.retiredFileOf(join(dir, "passkeys-retire.json"));
			const kept = JSON.parse(readFileSync(file, "utf8"));
			const fields = Object.keys(kept.credentials[0]).sort().join(",");
			check("webauthn I2a: retire() moves a passkey to passkeys-retired.json next to the store (public fields and retired_at only, mode 600)",
				file.endsWith("passkeys-retire-retired.json") && wr.count() === 1 && gone.id === idB && kept.credentials.length === 1 && kept.credentials[0].id === idB
				&& fields === "alg,created,fingerprint,id,label,retired_at,spki" && (statSync(file).mode & 0o777) === 0o600, fields);
			const opts = wr.assertionOptions("assert-test", ORIGIN_BROKER);
			const byB = outcome(() => wr.verifyAssertion(assertWith(kb, opts.publicKey.challenge, ORIGIN_BROKER), "assert-test", ORIGIN_BROKER));
			check("webauthn I2a: a retired passkey is never offered (allowCredentials) nor accepted by a live ceremony",
				!opts.publicKey.allowCredentials.some((c: any) => c.id === idB) && byB.startsWith("refused"), byB);
			check("webauthn I2a: retiredCredentials() gives the verifier the retired public key; credentials() no longer has it",
				wr.retiredCredentials().length === 1 && wr.retiredCredentials()[0].spki === kept.credentials[0].spki && !wr.credentials().some((c) => c.id === idB));
			const again = outcome(() => wr.retire(idB));
			check("webauthn I2a: retiring an id the store does not hold is refused, and the retired file keeps one entry", again.startsWith("refused") && wr.retiredCredentials().length === 1, again);
			writeFileSync(file, "{damaged");
			const damaged = outcome(() => wr.retiredCredentials());
			const noRetire = outcome(() => wr.retire(ka.credId.toString("base64url")));
			check("webauthn I2a: a damaged retired file is a refusal for the verifier and for retire() (the store keeps its passkey)",
				damaged.startsWith("refused") && noRetire.startsWith("refused") && wr.count() === 1, `${damaged} / ${noRetire}`);
		}
		{
			// Approval follow-up F9: a passkey removed from the store BY HAND (not through retire or save) is noticed against the
			// snapshot next to the store and moved to the retired file (retired_at = when noticed, note "vanished"), once.
			const store = join(dir, "passkeys-vanish.json");
			const seen: unknown[][] = [];
			let clock = Date.UTC(2026, 11, 13, 20, 0);
			const wv = createWebAuthn(store, { now: () => clock, onVanished: (g) => { seen.push(g); } });
			const ka = softKey(), kb = softKey();
			wv.register(regBody(ka, wv.registrationOptions(ORIGIN_BROKER).publicKey.challenge, ORIGIN_BROKER), ORIGIN_BROKER);
			const ro = wv.registrationOptions(ORIGIN_BROKER) as any;
			wv.register(regBody(kb, ro.publicKey.challenge, ORIGIN_BROKER, assertWith(ka, ro.existing.publicKey.challenge, ORIGIN_BROKER)), ORIGIN_BROKER);
			const snap = webauthnModule.seenFileOf(store);
			const sn = JSON.parse(readFileSync(snap, "utf8"));
			check("F9: every save writes the snapshot next to the store (public fields only, mode 600)",
				snap.endsWith("passkeys-vanish-seen.json") && sn.credentials.length === 2 && Object.keys(sn.credentials[0]).sort().join(",") === "alg,created,fingerprint,id,label,spki" && (statSync(snap).mode & 0o777) === 0o600);
			check("F9: with nothing removed, reconcile() retires nothing and notifies nothing", wv.reconcile().length === 0 && seen.length === 0 && wv.retiredCredentials().length === 0);
			// The owner edits passkeys.json by hand: passkey B is gone.
			const idB = kb.credId.toString("base64url");
			const st = JSON.parse(readFileSync(store, "utf8")); st.credentials = st.credentials.filter((c: any) => c.id !== idB); writeFileSync(store, JSON.stringify(st));
			clock += 60_000;
			const gone = wv.reconcile();
			const ret = wv.retiredCredentials();
			check("F9: a passkey removed by hand is retired at the next check (retired_at = detection, note vanished, its public key kept) and notified once",
				gone.length === 1 && gone[0].id === idB && ret.length === 1 && ret[0].id === idB && ret[0].retired_at === new Date(clock).toISOString() && ret[0].note === "vanished"
				&& typeof ret[0].spki === "string" && seen.length === 1 && (seen[0] as any[]).length === 1, JSON.stringify(ret));
			check("F9: the next check finds nothing new (the snapshot follows the store; no second notice)", wv.reconcile().length === 0 && seen.length === 1 && wv.retiredCredentials().length === 1);
			{
				// Fix round (review minor): B restored by hand (from .bak), then removed by hand again: its retired_at moves to the
				// second removal (the first kept in earlier_retired_at), so what it approved while back in the store still proves out.
				const firstAt = wv.retiredCredentials()[0].retired_at;
				const stR = JSON.parse(readFileSync(store, "utf8")); stR.credentials.push({ id: idB, spki: ret[0].spki, alg: ret[0].alg, created: ret[0].created, label: ret[0].label, fingerprint: ret[0].fingerprint }); writeFileSync(store, JSON.stringify(stR));
				wv.reconcile(); // the snapshot now holds B again
				clock += 3_600_000;
				const stX = JSON.parse(readFileSync(store, "utf8")); stX.credentials = stX.credentials.filter((c: any) => c.id !== idB); writeFileSync(store, JSON.stringify(stX));
				const again2 = wv.reconcile();
				const r2 = wv.retiredCredentials().find((c) => c.id === idB) as any;
				check("fix round: a passkey that vanishes again after a restore gets the later retired_at (one entry; the first kept as earlier_retired_at) and a notice",
					again2.length === 1 && wv.retiredCredentials().length === 1 && r2.retired_at === new Date(clock).toISOString() && JSON.stringify(r2.earlier_retired_at) === JSON.stringify([firstAt]) && seen.length === 2,
					JSON.stringify(r2));
			}
			// A hand edit followed by a save through the module (a registration) before any start: save() reconciles first.
			const kc = softKey();
			const idA = ka.credId.toString("base64url");
			const st2 = JSON.parse(readFileSync(store, "utf8")); st2.credentials = []; writeFileSync(store, JSON.stringify(st2)); // the first-use switch's empty store
			const regC = outcome(() => wv.register(regBody(kc, wv.registrationOptions(ORIGIN_BROKER).publicKey.challenge, ORIGIN_BROKER), ORIGIN_BROKER));
			check("F9: a save after a hand edit retires the vanished passkey first (none lost from the snapshot)",
				regC === "ok" && wv.retiredCredentials().some((c) => c.id === idA && c.note === "vanished") && seen.length === 3, regC);
			// A store that cannot be read retires nothing and keeps the snapshot.
			const before = readFileSync(snap, "utf8");
			writeFileSync(store, "{damaged");
			const none = wv.reconcile();
			check("F9: a damaged store retires nothing and leaves the snapshot as it was", none.length === 0 && readFileSync(snap, "utf8") === before && seen.length === 3);
			// No snapshot yet (the first start after this change): only the snapshot is written.
			const fresh = join(dir, "passkeys-fresh.json");
			writeFileSync(fresh, JSON.stringify({ credentials: [] }));
			const wf = createWebAuthn(fresh, { onVanished: () => { seen.push([]); } });
			check("F9: the first check with no snapshot only writes one", wf.reconcile().length === 0 && JSON.parse(readFileSync(webauthnModule.seenFileOf(fresh), "utf8")).credentials.length === 0 && seen.length === 3);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
