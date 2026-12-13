// webauthn-selftest.ts: checks for roadmap 3.2 Task 1 (derivable WebAuthn challenges and per-route origins, webauthn.ts).
//
// Called from broker.ts --selftest through its check(). Every passkey here is a SOFTWARE P-256 key against a SCRATCH store in
// a temporary folder (never the live passkeys.json), and nothing reaches the host, the Keychain or a real authenticator.
//
// What is proven:
//   - A challenge is derivable: options.publicKey.challenge = challengeFor(purpose, nonce) = base64url(SHA-256(purpose "\n" nonce)).
//   - An assertion is accepted only at the origin its options were issued for (ORIGIN_BROKER or ORIGIN_CONSOLE), for the purpose
//     it was issued for, once, and only with user presence AND user verification.
//   - verifyAssertion returns what the audit chain (Task 2) keeps: credential, purpose, nonce and the raw assertion fields.
//   - verifyStoredAssertion (pure: no challenge map, no clock) re-checks such a kept assertion later: true for the kept one, false
//     for any changed byte, purpose, nonce, origin or credential.
//   - The console path keeps working at ORIGIN_CONSOLE (registration, register-extra and approvals); stage 2 removes it (Task 5).
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { challengeFor, createWebAuthn, ORIGIN_BROKER, ORIGIN_CONSOLE, RP_ID, verifyStoredAssertion, WebAuthnError } from "./webauthn.ts";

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
		check("webauthn 3.2: ORIGIN_BROKER is exactly http://localhost:8471; ORIGIN_CONSOLE keeps today's default (WEBAUTHN_ORIGIN or http://localhost:8470)",
			ORIGIN_BROKER === "http://localhost:8471" && ORIGIN_CONSOLE === (process.env.WEBAUTHN_ORIGIN ?? "http://localhost:8470"), `${ORIGIN_BROKER} ${ORIGIN_CONSOLE}`);

		// challengeFor: deterministic, base64url(SHA-256(purpose + "\n" + nonce)), different for another purpose or nonce.
		const n1 = randomBytes(32).toString("base64url");
		const c1 = challengeFor("approve:p-abcdefghij:00ff", n1);
		check("webauthn 3.2: challengeFor is deterministic and equals base64url(SHA-256(purpose \\n nonce))",
			c1 === challengeFor("approve:p-abcdefghij:00ff", n1) && c1 === H(`approve:p-abcdefghij:00ff\n${n1}`).toString("base64url") && /^[A-Za-z0-9_-]{43}$/.test(c1), c1);
		check("webauthn 3.2: challengeFor differs for another purpose or another nonce",
			c1 !== challengeFor("approve:p-abcdefghij:00fe", n1) && c1 !== challengeFor("approve:p-abcdefghij:00ff", randomBytes(32).toString("base64url")));

		// One store, registered at the BROKER origin (trust on first use), then a second passkey at the CONSOLE origin
		// (register-extra signed by the first): both origins work, each on its own options.
		const wa = createWebAuthn(join(dir, "passkeys.json"));
		const k1 = softKey(), k2 = softKey();
		const regB = wa.registrationOptions(ORIGIN_BROKER);
		check("webauthn 3.2: registration options carry a nonce and a challenge derived from it (purpose register)",
			typeof regB.nonce === "string" && Buffer.from(regB.nonce, "base64url").length === 32 && regB.publicKey.challenge === challengeFor("register", regB.nonce));
		const regAtWrong = outcome(() => wa.register(regBody(k1, regB.publicKey.challenge, ORIGIN_CONSOLE), ORIGIN_CONSOLE));
		check("webauthn 3.2: registration options issued for the broker origin are refused at the console origin", regAtWrong.startsWith("refused"), regAtWrong);
		const regB2 = wa.registrationOptions(ORIGIN_BROKER);
		const regOk = outcome(() => wa.register(regBody(k1, regB2.publicKey.challenge, ORIGIN_BROKER), ORIGIN_BROKER));
		check("webauthn 3.2: first registration accepted at the broker origin", regOk === "ok" && wa.count() === 1, regOk);
		const regC = wa.registrationOptions(ORIGIN_CONSOLE);
		const ex = (regC as any).existing;
		check("webauthn 3.2: a later registration's existing-assertion options are derivable too (purpose register-extra)",
			regC.existing_assertion_required === true && ex && ex.publicKey.challenge === challengeFor("register-extra", ex.nonce));
		const regExtra = outcome(() => wa.register(regBody(k2, regC.publicKey.challenge, ORIGIN_CONSOLE, assertWith(k1, ex.publicKey.challenge, ORIGIN_CONSOLE)), ORIGIN_CONSOLE));
		check("webauthn 3.2: the console path keeps working: register-extra at the console origin accepted", regExtra === "ok" && wa.count() === 2, regExtra);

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
		const w2 = outcome(() => wa.verifyAssertion(assertWith(k1, o3.publicKey.challenge, ORIGIN_BROKER), "assert-test", ORIGIN_CONSOLE));
		const o4 = wa.assertionOptions("assert-test", ORIGIN_BROKER);
		const w3 = outcome(() => wa.verifyAssertion(assertWith(k1, o4.publicKey.challenge, ORIGIN_CONSOLE), "assert-test", ORIGIN_CONSOLE));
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

		// The console path (stage 1): options and verify at ORIGIN_CONSOLE, as the existing routes call it.
		const oc = wa.assertionOptions("assert-test", ORIGIN_CONSOLE);
		const cOk = outcome(() => wa.verifyAssertion(assertWith(k2, oc.publicKey.challenge, ORIGIN_CONSOLE), "assert-test", ORIGIN_CONSOLE));
		check("webauthn 3.2: the console path keeps working: an assertion at the console origin is accepted there", cOk === "ok", cOk);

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
			&& !verifyStoredAssertion(raw, cred, purpose, nonce, ORIGIN_CONSOLE));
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
			const wc = createWebAuthn(join(dir, "passkeys-cap.json"), { now: () => t, maxChallenges: 6, maxConsoleChallenges: 2 }); // broker pool 4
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
			// Fix round 1 (I3b): separate pools. The console pool (2 here) fills and refuses with its own text, while the broker
			// pool (4 here, one live from above) still issues; and a full broker pool does not stop the console.
			t += 121_000;
			const c1 = outcome(() => wc.assertionOptions("assert-test", ORIGIN_CONSOLE)), c2 = outcome(() => wc.assertionOptions("assert-test", ORIGIN_CONSOLE));
			let cFull: any; try { wc.assertionOptions("assert-test", ORIGIN_CONSOLE); } catch (e) { cFull = e; }
			const bStill = outcome(() => wc.assertionOptions("assert-test", ORIGIN_BROKER));
			check("webauthn 3.2 fix 1: a full console pool refuses console options (429, says the console) while the broker pool still issues",
				c1 === "ok" && c2 === "ok" && cFull instanceof WebAuthnError && cFull.status === 429 && /console/.test(cFull.message) && bStill === "ok", `${cFull?.message} / ${bStill}`);
			t += 121_000;
			[0, 1, 2, 3].forEach(() => wc.assertionOptions("assert-test", ORIGIN_BROKER));
			const bFull = outcome(() => wc.assertionOptions("assert-test", ORIGIN_BROKER)), cStill = outcome(() => wc.assertionOptions("assert-test", ORIGIN_CONSOLE));
			check("webauthn 3.2 fix 1: a full broker pool refuses broker options while the console pool still issues", bFull.startsWith("refused") && cStill === "ok", `${bFull} / ${cStill}`);
			const n = randomBytes(32).toString("base64url"), pu = "assert-test";
			const sa = assertWith(kc, challengeFor(pu, n), ORIGIN_BROKER), cr = wc.credentials()[0];
			check("webauthn 3.2 T3: verifyStoredAssertion accepts a well-formed nonce (control)", verifyStoredAssertion(sa, cr, pu, n, ORIGIN_BROKER) === true);
			const shortN = n.slice(0, 42), longN = `${n}A`, badN = `${n.slice(0, 42)}+`;
			const sShort = assertWith(kc, challengeFor(pu, shortN), ORIGIN_BROKER), sLong = assertWith(kc, challengeFor(pu, longN), ORIGIN_BROKER), sBad = assertWith(kc, challengeFor(pu, badN), ORIGIN_BROKER);
			check("webauthn 3.2 T3: verifyStoredAssertion refuses a nonce that is not 43 base64url characters (even with a valid signature over its challenge)",
				!verifyStoredAssertion(sShort, cr, pu, shortN, ORIGIN_BROKER) && !verifyStoredAssertion(sLong, cr, pu, longN, ORIGIN_BROKER) && !verifyStoredAssertion(sBad, cr, pu, badN, ORIGIN_BROKER));
			const nlP = "approve:p-abcdefghij:00\nextra", sNl = assertWith(kc, challengeFor(nlP, n), ORIGIN_BROKER);
			check("webauthn 3.2 T3: verifyStoredAssertion refuses a purpose containing a newline (even with a valid signature over its challenge)",
				!verifyStoredAssertion(sNl, cr, nlP, n, ORIGIN_BROKER));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
