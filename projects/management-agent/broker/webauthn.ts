// webauthn.ts: passkey registration and assertion checks for the vmh000 broker (PHASE5.md).
//
// The broker is the only judge of an approval, so the passkeys live here, on the Mac, not in the agent
// container. No dependencies: the browser sends the credential's public key as SPKI (getPublicKey())
// and the authenticator data directly (getAuthenticatorData()), so no CBOR parsing is needed, and
// signatures are verified with node:crypto (ES256 and RS256).
//
// Rules:
//   - RP ID "localhost", origin exactly ORIGIN (default http://localhost:8470; an IP cannot be an RP ID).
//   - Challenges are random, single-use, bound to a purpose (register, register-extra, assert-test,
//     approve:<planId>) and expire after 2 minutes. Replay protection comes from these, NOT from the
//     signature counter (passkeys often report 0).
//   - Every ceremony requires user presence AND user verification (flags UP and UV: Touch ID / PIN).
//   - Registration is trust-on-first-use: the first credential needs nothing more; every later one needs
//     an assertion from an already registered credential (purpose register-extra).
//   - The store is a JSON file (default ~/.local/share/vmh000-xcpng/passkeys.json, mode 600). Tests use a
//     scratch file so a test key can never become the live trust anchor.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export const RP_ID = "localhost";
export const ORIGIN = process.env.WEBAUTHN_ORIGIN ?? "http://localhost:8470";
const CHALLENGE_TTL_MS = 120_000;

export type Credential = { id: string; spki: string; alg: number; created: string; label: string; fingerprint: string };
type Store = { credentials: Credential[] };
export class WebAuthnError extends Error {}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: unknown, what: string) => {
	if (typeof s !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(s) || s.length > 16384) throw new WebAuthnError(`${what} is not base64url`);
	return Buffer.from(s, "base64url");
};
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

export function createWebAuthn(storeFile: string) {
	const challenges = new Map<string, { purpose: string; expires: number }>();
	// The store is the trust anchor (E034). A damaged one is a clear, logged refusal, NEVER an empty store: an empty
	// store would mean trust on first use, so anyone could register the "first" passkey. Only a missing file is empty.
	const load = (): Store => {
		if (!existsSync(storeFile)) return { credentials: [] };
		let s: any;
		try { s = JSON.parse(readFileSync(storeFile, "utf8")); } catch { s = undefined; }
		if (!s || typeof s !== "object" || !Array.isArray(s.credentials)) {
			console.error(`${new Date().toISOString()} webauthn: the passkey store ${storeFile} is unreadable or damaged; restore it (the previous version is ${storeFile}.bak)`);
			throw new WebAuthnError("the passkey store (passkeys.json) is unreadable or damaged: no approval or registration until the owner restores it (passkeys.json.bak holds the previous version)");
		}
		return s;
	};
	// Atomic write (E034): the new text goes to a temporary file, is flushed, and is renamed over the store, so a crash
	// leaves the old or the new store, never half of one. The previous version is kept as .bak (mode 600).
	const save = (s: Store) => {
		mkdirSync(dirname(storeFile), { recursive: true });
		const tmp = `${storeFile}.tmp`;
		const fd = openSync(tmp, "w", 0o600);
		try { writeSync(fd, JSON.stringify(s, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
		if (existsSync(storeFile)) { writeFileSync(`${storeFile}.bak`, readFileSync(storeFile), { mode: 0o600 }); chmodSync(`${storeFile}.bak`, 0o600); }
		renameSync(tmp, storeFile);
	};

	/** A new single-use challenge for one purpose. */
	function challenge(purpose: string): string {
		for (const [c, v] of challenges) if (v.expires < Date.now()) challenges.delete(c);
		const c = b64u(randomBytes(32));
		challenges.set(c, { purpose, expires: Date.now() + CHALLENGE_TTL_MS });
		return c;
	}
	/** Consume the challenge named in clientDataJSON; it must exist, be unexpired and match the purpose. */
	function consumeClientData(clientDataJSON: Buffer, type: "webauthn.create" | "webauthn.get", purpose: string) {
		let cd: any;
		try { cd = JSON.parse(clientDataJSON.toString("utf8")); } catch { throw new WebAuthnError("clientDataJSON is not JSON"); }
		// JSON such as null, 1 or [] parses too; reading its fields then threw a TypeError (HTTP 500) (E106).
		if (!cd || typeof cd !== "object" || Array.isArray(cd) || typeof cd.challenge !== "string") throw new WebAuthnError("clientDataJSON is not an object with a challenge");
		if (cd.type !== type) throw new WebAuthnError(`wrong ceremony type ${cd.type}`);
		if (cd.origin !== ORIGIN) throw new WebAuthnError(`wrong origin ${cd.origin}`);
		if (cd.crossOrigin === true) throw new WebAuthnError("cross-origin ceremony refused");
		const entry = challenges.get(cd.challenge);
		challenges.delete(cd.challenge); // single use, whatever the outcome
		if (!entry || entry.expires < Date.now()) throw new WebAuthnError("unknown, used or expired challenge");
		if (entry.purpose !== purpose) throw new WebAuthnError("challenge was issued for something else");
	}
	/** RP ID hash, user present, user verified. Returns the flags byte. */
	function checkAuthData(authData: Buffer): number {
		if (authData.length < 37) throw new WebAuthnError("authenticator data too short");
		if (!authData.subarray(0, 32).equals(sha256(RP_ID))) throw new WebAuthnError("authenticator data is for another RP ID");
		const flags = authData[32];
		if (!(flags & 0x01)) throw new WebAuthnError("user presence flag not set");
		if (!(flags & 0x04)) throw new WebAuthnError("user verification flag not set (Touch ID / PIN required)");
		return flags;
	}
	const fingerprint = (spki: Buffer) => sha256(spki).toString("hex").slice(0, 16).replace(/(.{4})(?=.)/g, "$1:");

	/** Options for navigator.credentials.create(). With credentials already registered, it also returns an
	 *  assertion challenge that one of them must sign (purpose register-extra). */
	function registrationOptions() {
		const s = load();
		return {
			publicKey: {
				challenge: challenge("register"),
				rp: { id: RP_ID, name: "vmh000 broker" },
				user: { id: b64u(Buffer.from("vmh000-owner")), name: "vmh000 owner", displayName: "vmh000 owner" },
				pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
				authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
				attestation: "none", timeout: CHALLENGE_TTL_MS,
				excludeCredentials: s.credentials.map((c) => ({ type: "public-key", id: c.id })),
			},
			existing_assertion_required: s.credentials.length > 0,
			existing: s.credentials.length > 0 ? assertionOptions("register-extra") : undefined,
		};
	}

	/** Verify an assertion for one purpose; returns the credential that signed it. */
	function verifyAssertion(a: any, purpose: string): Credential {
		const s = load();
		const cred = s.credentials.find((c) => c.id === a?.id);
		if (!cred) throw new WebAuthnError("unknown credential");
		const clientDataJSON = fromB64u(a.clientDataJSON, "clientDataJSON");
		const authData = fromB64u(a.authenticatorData, "authenticatorData");
		const sig = fromB64u(a.signature, "signature");
		consumeClientData(clientDataJSON, "webauthn.get", purpose);
		checkAuthData(authData);
		// A stored key the verifier cannot use (one enrolled before the check in register(), E107) made verify() throw
		// ("invalid digest"), an HTTP 500. It is a refusal: such a key can never approve anything.
		let ok = false;
		try { ok = verify("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), createPublicKey({ key: Buffer.from(cred.spki, "base64url"), format: "der", type: "spki" }), sig); }
		catch { throw new WebAuthnError("this passkey's stored key cannot verify signatures; register a new passkey"); }
		if (!ok) throw new WebAuthnError("signature does not verify");
		return cred;
	}

	/** Register a credential (navigator.credentials.create() response, flattened by the page). */
	function register(r: any): Credential {
		const s = load();
		if (s.credentials.length > 0) {
			// Trust on first use: later credentials need an existing one's assertion first.
			if (!r?.existing_assertion) throw new WebAuthnError("a passkey is already registered: sign with it to add another");
			verifyAssertion(r.existing_assertion, "register-extra");
		}
		const clientDataJSON = fromB64u(r?.clientDataJSON, "clientDataJSON");
		const authData = fromB64u(r?.authenticatorData, "authenticatorData");
		const spki = fromB64u(r?.publicKey, "publicKey");
		const credId = fromB64u(r?.id, "credential id");
		const alg = Number(r?.publicKeyAlgorithm);
		if (alg !== -7 && alg !== -257) throw new WebAuthnError(`unsupported algorithm ${alg}`);
		consumeClientData(clientDataJSON, "webauthn.create", "register");
		const flags = checkAuthData(authData);
		if (!(flags & 0x40)) throw new WebAuthnError("no attested credential data");
		// Attested credential data: aaguid (16) | credIdLen (2) | credId | publicKey (COSE, not parsed)
		// The fixed part is 55 bytes; shorter data made readUInt16BE throw a RangeError (HTTP 500) (E034).
		if (authData.length < 55) throw new WebAuthnError("attested credential data too short");
		const len = authData.readUInt16BE(53);
		if (authData.length < 55 + len) throw new WebAuthnError("attested credential data shorter than its credential id");
		if (!authData.subarray(55, 55 + len).equals(credId)) throw new WebAuthnError("credential id does not match the authenticator data");
		let pub: ReturnType<typeof createPublicKey>;
		try { pub = createPublicKey({ key: spki, format: "der", type: "spki" }); } catch { throw new WebAuthnError("public key is not valid SPKI"); }
		// The key must be one the verifier can use for the algorithm claimed (E107): any SPKI parses, and an Ed25519 key
		// enrolled as ES256 made every later approval fail with HTTP 500 (and, as the only passkey, made approval impossible).
		const det = pub.asymmetricKeyDetails ?? {};
		const usable = alg === -7 ? pub.asymmetricKeyType === "ec" && det.namedCurve === "prime256v1"
			: pub.asymmetricKeyType === "rsa" && (det.modulusLength ?? 0) >= 2048;
		if (!usable) throw new WebAuthnError(`public key does not fit algorithm ${alg}: ES256 (-7) needs a P-256 EC key, RS256 (-257) an RSA key of 2048 bits or more`);
		if (s.credentials.some((c) => c.id === b64u(credId))) throw new WebAuthnError("credential already registered");
		const label = String(r?.label ?? "passkey").replace(/[^\w .:-]/g, "").slice(0, 40) || "passkey";
		const c: Credential = { id: b64u(credId), spki: b64u(spki), alg, created: new Date().toISOString(), label, fingerprint: fingerprint(spki) };
		s.credentials.push(c);
		save(s);
		return c;
	}

	/** Options for navigator.credentials.get() for one purpose. */
	function assertionOptions(purpose: string) {
		const s = load();
		if (!s.credentials.length) throw new WebAuthnError("no passkey registered yet");
		return { publicKey: { challenge: challenge(purpose), rpId: RP_ID, userVerification: "required", timeout: CHALLENGE_TTL_MS,
			allowCredentials: s.credentials.map((c) => ({ type: "public-key", id: c.id })) } };
	}

	const list = () => load().credentials.map(({ id, created, label, fingerprint, alg }) => ({ id: `${id.slice(0, 8)}…`, created, label, fingerprint, alg: alg === -7 ? "ES256" : "RS256" }));
	return { registrationOptions, register, assertionOptions, verifyAssertion, list, count: () => load().credentials.length };
}
