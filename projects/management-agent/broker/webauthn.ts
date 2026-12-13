// webauthn.ts: passkey registration and assertion checks for the vmh000 broker (PHASE5.md).
//
// The broker is the only judge of an approval, so the passkeys live here, on the Mac, not in the agent
// container. No dependencies: the browser sends the credential's public key as SPKI (getPublicKey())
// and the authenticator data directly (getAuthenticatorData()), so no CBOR parsing is needed, and
// signatures are verified with node:crypto (ES256 and RS256).
//
// Rules:
//   - RP ID "localhost" (an IP cannot be an RP ID). Every options and verify call names its origin (roadmap 3.2, Rulings B
//     and C), and since stage 2 (Task 5) a store has ONE live origin: ORIGIN_BROKER (http://localhost:8471, the broker's own
//     approval page). Any other origin is refused by every live ceremony before a challenge is issued or consumed; the
//     console's origin (http://localhost:8470) went with the console's approve and passkey routes. A test may bind a scratch
//     store to another origin (createWebAuthn's `origin`: the dev page check runs at http://localhost:<port>). The PURE
//     verifyStoredAssertion still takes any origin it is given: audit.ts re-checks stage-1 approvals kept at the console's
//     origin (its AUDIT_ORIGINS keeps that literal). A challenge is accepted only at the origin it was issued for.
//   - Challenges are DERIVABLE (roadmap 3.2, Ruling A): challenge = base64url(SHA-256(purpose + "\n" + nonce)) with a random
//     32-byte nonce. The purpose names what is signed (register, register-extra, assert-test, approve:<planId>:<digest>), so
//     a kept assertion plus its purpose and nonce PROVES what the authenticator signed: verifyStoredAssertion() re-checks it
//     later with no server state. The server keeps challenge -> {nonce, purpose, origin, expires} (single use, 2 minutes,
//     at most MAX_CHALLENGES live: roadmap 3.2 Task 3). Replay
//     protection comes from these, NOT from the signature counter (passkeys often report 0).
//   - Every ceremony requires user presence AND user verification (flags UP and UV: Touch ID / PIN).
//   - Registration is trust-on-first-use: the first credential needs nothing more here; every later one needs an assertion
//     from an already registered credential (purpose register-extra). Since stage 2 the only route that registers is the
//     broker page's (ceremony.ts), which allows the FIRST one only while the broker runs with PASSKEY_FIRST_USE=1.
//   - The store is a JSON file (default ~/.local/share/vmh000-xcpng/passkeys.json, mode 600). Tests use a
//     scratch file so a test key can never become the live trust anchor.
//   - Retired passkeys (roadmap 3.2 final review I2a): a credential that leaves the store through this module (retire(), or
//     any save that drops one) is first appended to the retired file next to it (retiredFileOf: passkeys-retired.json, mode
//     600): id, PUBLIC key, algorithm, label, fingerprint, created and retired_at; never private material (the store holds
//     none). Only the audit verifier reads it (retiredCredentials()), so approvals that passkey signed still verify after it
//     is gone. A retired credential never approves again: no live ceremony (allowCredentials, verifyAssertion, register)
//     reads that file. A hand edit of passkeys.json bypasses save(); since the approval follow-up (F9) the store keeps a
//     snapshot of its public entries in the seen file next to it (seenFileOf: passkeys-seen.json, mode 600), rewritten on
//     every save(), and reconcile() (the broker calls it at start; save() calls it first) moves any credential that is in the
//     snapshot but gone from the store into the retired file (retired_at = when it was noticed, note "vanished") and reports
//     it through opts.onVanished (the broker writes LOG.md and pushes once). A store that cannot be read retires nothing.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export const RP_ID = "localhost";
/** The broker's own approval page (roadmap 3.2): the one live origin since stage 2 (Task 5). */
export const ORIGIN_BROKER = "http://localhost:8471";
const CHALLENGE_TTL_MS = 120_000;

export type Credential = { id: string; spki: string; alg: number; created: string; label: string; fingerprint: string };
/** The three fields of an assertion the audit chain keeps (base64url, exactly as the browser sent them). */
export type RawAssertion = { authenticatorData: string; clientDataJSON: string; signature: string };
/** What a verified assertion proves: which credential signed which purpose, with the nonce and raw fields to re-check it. */
export type VerifiedAssertion = { credential: Credential; purpose: string; nonce: string; raw: RawAssertion };
type Store = { credentials: Credential[] };
/** A credential that left the store, as kept for the audit verifier (final review I2a). `note` (F9): "vanished" when it left
 *  by a hand edit of the store and was retired when the broker noticed (retired_at is then that moment, not the edit's). */
export type RetiredCredential = Credential & { retired_at: string; note?: string };
/** F9: the snapshot of the store's public entries next to it: <store name without .json>-seen.json (passkeys-seen.json). */
export const seenFileOf = (storeFile: string): string => `${storeFile.replace(/\.json$/, "")}-seen.json`;
/** The retired-credentials file next to a store: <store name without .json>-retired.json (passkeys-retired.json). */
export const retiredFileOf = (storeFile: string): string => `${storeFile.replace(/\.json$/, "")}-retired.json`;
/** Read a retired file: [] when it does not exist; a damaged one throws (a verifier must not silently lose old keys). Exported
 *  for the CLI's audit verify, which reads the files directly. Public keys only. */
export function readRetired(file: string): RetiredCredential[] {
	if (!existsSync(file)) return [];
	let s: any;
	try { s = JSON.parse(readFileSync(file, "utf8")); } catch { s = undefined; }
	if (!s || typeof s !== "object" || !Array.isArray(s.credentials)) throw new WebAuthnError(`the retired passkey file (${file.split("/").pop()}) is unreadable or damaged`);
	return s.credentials.filter((c: any) => c && typeof c === "object" && typeof c.id === "string" && typeof c.spki === "string");
}
/** Fix round (review minor): append `leaving` credentials to a retired list. One already there left the store AGAIN (it was
 *  restored, e.g. from passkeys.json.bak, and removed once more): its retired_at moves to this later time (the earlier one is
 *  kept in `earlier_retired_at`), so approvals it made while it was back in the store still prove out. Returns the new list
 *  and the entries added or refreshed. */
function mergeRetired(old: RetiredCredential[], leaving: RetiredCredential[]): { list: RetiredCredential[]; changed: RetiredCredential[] } {
	const list = old.map((c) => ({ ...c }));
	const changed: RetiredCredential[] = [];
	for (const c of leaving) {
		const i = list.findIndex((x) => x.id === c.id);
		if (i < 0) { list.push(c); changed.push(c); continue; }
		const prev = list[i];
		if (Date.parse(c.retired_at) > Date.parse(prev.retired_at)) {
			const earlier = [...(Array.isArray((prev as any).earlier_retired_at) ? (prev as any).earlier_retired_at : []), prev.retired_at];
			list[i] = { ...prev, retired_at: c.retired_at, ...(c.note ? { note: c.note } : {}), earlier_retired_at: earlier } as RetiredCredential;
			changed.push(list[i]);
		}
	}
	return { list, changed };
}
/** Atomic write of a small JSON file, mode 600 (the store's own way: temporary file, flush, rename). */
function writeJsonAtomic(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.tmp`;
	const fd = openSync(tmp, "w", 0o600);
	try { writeSync(fd, JSON.stringify(value, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
	renameSync(tmp, file);
	chmodSync(file, 0o600);
}
/** A refused ceremony. `status` is the HTTP status the broker answers with: 400 (anything wrong with the request) unless
 *  stated, 429 when the challenge map is full (roadmap 3.2 Task 3: a loopback caller cannot grow it without bound). */
export class WebAuthnError extends Error {
	status: number;
	constructor(message: string, status = 400) { super(message); this.status = status; }
}
/** Roadmap 3.2 Task 3: the most live (unexpired, unused) challenges the broker holds at once. The tokenless options routes are
 *  rate-limited to 20 a minute each (ceremony.ts); three such routes at 2-minute life, registration issuing two, stay under
 *  160, so the owner never meets the cap in normal use. A full map refuses new options with 429 after sweeping. Since stage 2
 *  (Task 5) the whole cap is the broker origin's: the console's own pool of 64 went with the console's routes. */
export const MAX_CHALLENGES = 256;
/** Task 5: the fixed refusal of a live ceremony at any origin but the store's own (the console's, above all). */
const ONLY_BROKER_PAGE = "passkey ceremonies run only on the broker's approval page: http://localhost:8471/approve/";

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: unknown, what: string) => {
	if (typeof s !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(s) || s.length > 16384) throw new WebAuthnError(`${what} is not base64url`);
	return Buffer.from(s, "base64url");
};
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

/** The challenge for one purpose and nonce: base64url(SHA-256(purpose + "\n" + nonce)). Deterministic, so anyone holding
 *  the purpose and nonce can recompute it (the audit verifier does). The nonce is the base64url text the broker issued. */
export function challengeFor(purpose: string, nonce: string): string {
	return b64u(sha256(`${purpose}\n${nonce}`));
}

/** Parse clientDataJSON and check type, origin and cross-origin (not the challenge: the caller decides how to match it).
 *  Returns the challenge it names. Throws WebAuthnError for anything wrong. */
function checkClientData(clientDataJSON: Buffer, type: "webauthn.create" | "webauthn.get", origin: string): string {
	let cd: any;
	try { cd = JSON.parse(clientDataJSON.toString("utf8")); } catch { throw new WebAuthnError("clientDataJSON is not JSON"); }
	// JSON such as null, 1 or [] parses too; reading its fields then threw a TypeError (HTTP 500) (E106).
	if (!cd || typeof cd !== "object" || Array.isArray(cd) || typeof cd.challenge !== "string") throw new WebAuthnError("clientDataJSON is not an object with a challenge");
	if (cd.type !== type) throw new WebAuthnError(`wrong ceremony type ${cd.type}`);
	if (cd.origin !== origin) throw new WebAuthnError(`wrong origin ${cd.origin}`);
	if (cd.crossOrigin === true) throw new WebAuthnError("cross-origin ceremony refused");
	return cd.challenge;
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
/** The signature over authenticatorData | SHA-256(clientDataJSON) with the credential's stored key. Throws if it fails. */
function checkSignature(cred: Credential, authData: Buffer, clientDataJSON: Buffer, sig: Buffer) {
	// A stored key the verifier cannot use (one enrolled before the check in register(), E107) made verify() throw
	// ("invalid digest"), an HTTP 500. It is a refusal: such a key can never approve anything.
	let ok = false;
	try { ok = verify("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), createPublicKey({ key: Buffer.from(cred.spki, "base64url"), format: "der", type: "spki" }), sig); }
	catch { throw new WebAuthnError("this passkey's stored key cannot verify signatures; register a new passkey"); }
	if (!ok) throw new WebAuthnError("signature does not verify");
}
/** Every check of a webauthn.get assertion except the server's challenge bookkeeping: clientData (type, the expected
 *  challenge, origin, not cross-origin), authenticator data (RP ID hash, UP, UV) and the signature. Shared by the live
 *  verify and verifyStoredAssertion, so the two can never drift apart. Throws WebAuthnError. */
function checkAssertion(raw: RawAssertion, cred: Credential, expectedChallenge: string, origin: string) {
	const clientDataJSON = fromB64u(raw?.clientDataJSON, "clientDataJSON");
	const authData = fromB64u(raw?.authenticatorData, "authenticatorData");
	const sig = fromB64u(raw?.signature, "signature");
	if (checkClientData(clientDataJSON, "webauthn.get", origin) !== expectedChallenge) throw new WebAuthnError("challenge was issued for something else");
	checkAuthData(authData);
	checkSignature(cred, authData, clientDataJSON, sig);
}

/** PURE re-verification of a kept assertion (no challenge map, no clock, no store): recompute the challenge from purpose
 *  and nonce, then run exactly the live checks. True only if all pass; never throws (malformed input is false). The audit
 *  verifier uses it to prove that the owner's authenticator signed a plan's digest. Single use and expiry are NOT checked
 *  here: they were the live verify's job at approval time. */
export function verifyStoredAssertion(raw: RawAssertion, credential: Credential, purpose: string, nonce: string, origin: string): boolean {
	try {
		if (!raw || typeof raw !== "object" || !credential || typeof credential.spki !== "string") return false;
		if (typeof purpose !== "string" || typeof nonce !== "string" || typeof origin !== "string") return false;
		// Roadmap 3.2 Task 3 (Task 1 review): only a nonce of the shape the broker issues (32 bytes, base64url, 43 characters)
		// and a purpose of one line. A purpose holding "\n" could be split differently from the challenge rule's own "\n"
		// (purpose "a\nb" with nonce "c" and purpose "a" with nonce "b\nc" hash the same text): refused outright.
		if (!/^[A-Za-z0-9_-]{43}$/.test(nonce) || purpose.includes("\n")) return false;
		checkAssertion(raw, credential, challengeFor(purpose, nonce), origin);
		return true;
	} catch { return false; }
}

/** `opts` (roadmap 3.2 Task 3): `now` the clock for challenge expiry (default Date.now; the self-test injects one), and
 *  `maxChallenges` the cap on live challenges (default MAX_CHALLENGES; the self-test makes it small). Task 5: `origin` the
 *  store's ONE live origin (default ORIGIN_BROKER; only the dev page check, which runs Chrome at http://localhost:<port>, and
 *  tests pass another). Production never passes it. */
export function createWebAuthn(storeFile: string, opts: { now?: () => number; maxChallenges?: number; origin?: string; onVanished?: (gone: RetiredCredential[]) => void } = {}) {
	const now = opts.now ?? Date.now;
	const cap = opts.maxChallenges ?? MAX_CHALLENGES;
	const liveOrigin = opts.origin ?? ORIGIN_BROKER;
	/** Task 5: every live ceremony (options, registration, verify) is at the store's own origin or nothing: refused before any
	 *  challenge is issued or consumed, so a caller naming the console's old origin cannot even start one. */
	const onlyLive = (origin: string) => { if (origin !== liveOrigin) throw new WebAuthnError(ONLY_BROKER_PAGE); };
	// derived challenge -> what it was issued for (roadmap 3.2 Task 3: keyed by the challenge clientDataJSON names, so a
	// lookup is one map read, not a hash per entry). Single use: an entry is removed when an assertion names its challenge,
	// whatever the outcome; expired entries are swept whenever one is issued AND whenever one is verified.
	const challenges = new Map<string, { nonce: string; purpose: string; origin: string; expires: number }>();
	const sweep = () => { const t = now(); for (const [c, v] of challenges) if (v.expires < t) challenges.delete(c); };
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
	const retiredFile = retiredFileOf(storeFile);
	const seenFile = seenFileOf(storeFile);
	/** F9: the public fields of a credential (all the store holds; never private material). */
	const pub = ({ id, spki, alg, created, label, fingerprint }: Credential): Credential => ({ id, spki, alg, created, label, fingerprint });
	const writeSeen = (creds: Credential[]) => writeJsonAtomic(seenFile, { at: new Date(now()).toISOString(), credentials: creds.map(pub) });
	/** F9: compare the store on disk with the last snapshot. Credentials in the snapshot that the store no longer holds (a hand
	 *  edit) and that are not retired yet are appended to the retired file (retired_at now, note "vanished") BEFORE the
	 *  snapshot is rewritten, so a crash in between retires them at the next call instead of losing them. Returns them (and
	 *  calls opts.onVanished once with all of them). A store that cannot be read retires nothing and keeps the snapshot. No
	 *  snapshot yet (the first start after this change): only the snapshot is written. A damaged snapshot is replaced by the
	 *  store's entries (logged): what vanished before cannot be known. */
	function reconcile(): RetiredCredential[] {
		let s: Store;
		try { s = load(); } catch { return []; }
		const sn = existsSync(seenFile) ? (() => { try { return JSON.parse(readFileSync(seenFile, "utf8")); } catch { return undefined; } })() : null;
		if (sn === null) { writeSeen(s.credentials); return []; }
		if (!sn || typeof sn !== "object" || !Array.isArray(sn.credentials)) {
			console.error(`${new Date().toISOString()} webauthn: the passkey snapshot ${seenFile.split("/").pop()} is damaged; it is rewritten from the store (a passkey removed by hand before now cannot be noticed)`);
			writeSeen(s.credentials); return [];
		}
		const ids = new Set(s.credentials.map((c) => c.id));
		const gone = (sn.credentials as any[]).filter((c) => c && typeof c === "object" && typeof c.id === "string" && typeof c.spki === "string" && !ids.has(c.id));
		let added: RetiredCredential[] = [];
		if (gone.length) {
			const old = readRetired(retiredFile); // throws on a damaged retired file: nothing is lost (the snapshot is kept)
			const at = new Date(now()).toISOString();
			const m = mergeRetired(old, gone.map((c) => ({ ...pub(c), retired_at: at, note: "vanished" })));
			added = m.changed;
			if (added.length) writeJsonAtomic(retiredFile, { credentials: m.list });
		}
		writeSeen(s.credentials);
		if (added.length) { try { opts.onVanished?.(added.map((c) => ({ ...c }))); } catch { /* a notice never stops the store */ } }
		return added;
	}
	const save = (s: Store) => {
		mkdirSync(dirname(storeFile), { recursive: true });
		// F9: a credential removed by hand since the last save is retired first (the snapshot is about to be rewritten).
		reconcile();
		// Final review I2a: every credential this save drops is appended to the retired file FIRST (a crash between the two
		// leaves it in both files, never in neither). Only the public fields are copied; an id already retired is not added again.
		let before: Credential[] = [];
		try { before = existsSync(storeFile) ? (JSON.parse(readFileSync(storeFile, "utf8"))?.credentials ?? []) : []; } catch { before = []; }
		const keep = new Set(s.credentials.map((c) => c.id));
		const leaving = (Array.isArray(before) ? before : []).filter((c) => c && typeof c.id === "string" && !keep.has(c.id));
		if (leaving.length) {
			const old = readRetired(retiredFile);
			const at = new Date(now()).toISOString();
			const m = mergeRetired(old, leaving.map(({ id, spki, alg, created, label, fingerprint }) => ({ id, spki, alg, created, label, fingerprint, retired_at: at })));
			if (m.changed.length) writeJsonAtomic(retiredFile, { credentials: m.list });
		}
		const tmp = `${storeFile}.tmp`;
		const fd = openSync(tmp, "w", 0o600);
		try { writeSync(fd, JSON.stringify(s, null, 1)); fsyncSync(fd); } finally { closeSync(fd); }
		if (existsSync(storeFile)) { writeFileSync(`${storeFile}.bak`, readFileSync(storeFile), { mode: 0o600 }); chmodSync(`${storeFile}.bak`, 0o600); }
		renameSync(tmp, storeFile);
		writeSeen(s.credentials); // F9: the snapshot follows every save
	};

	/** A new single-use nonce for one purpose at one origin; returns the nonce and its derived challenge. */
	function issue(purpose: string, origin: string): { nonce: string; challenge: string } {
		onlyLive(origin);
		sweep();
		// One origin, one pool: the whole cap (Task 5; the console's pool went with its routes).
		if (challenges.size >= cap) throw new WebAuthnError("too many passkey ceremonies started on the broker page at once: probably another local program is calling it; wait two minutes and try again", 429);
		const nonce = b64u(randomBytes(32));
		const challenge = challengeFor(purpose, nonce);
		challenges.set(challenge, { nonce, purpose, origin, expires: now() + CHALLENGE_TTL_MS });
		return { nonce, challenge };
	}
	/** Find and consume the entry for the challenge clientDataJSON names; it must exist, be unexpired, have been issued at this
	 *  origin and for this purpose. Returns its nonce. The lookup itself sweeps every expired entry. */
	function consume(challenge: string, purpose: string, origin: string): string {
		const entry = challenges.get(challenge);
		challenges.delete(challenge); // single use, whatever the outcome
		const expired = !!entry && entry.expires < now();
		sweep();
		if (!entry || expired) throw new WebAuthnError("unknown, used or expired challenge");
		if (entry.origin !== origin) throw new WebAuthnError("challenge was issued for another origin");
		if (entry.purpose !== purpose) throw new WebAuthnError("challenge was issued for something else");
		return entry.nonce;
	}
	const fingerprint = (spki: Buffer) => sha256(spki).toString("hex").slice(0, 16).replace(/(.{4})(?=.)/g, "$1:");

	/** Options for navigator.credentials.create() at one origin. With credentials already registered, it also returns an
	 *  assertion challenge that one of them must sign (purpose register-extra, same origin). */
	function registrationOptions(origin: string) {
		onlyLive(origin);
		const s = load();
		const { nonce, challenge } = issue("register", origin);
		return {
			nonce,
			publicKey: {
				challenge,
				rp: { id: RP_ID, name: "vmh000 broker" },
				user: { id: b64u(Buffer.from("vmh000-owner")), name: "vmh000 owner", displayName: "vmh000 owner" },
				pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
				authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
				attestation: "none", timeout: CHALLENGE_TTL_MS,
				excludeCredentials: s.credentials.map((c) => ({ type: "public-key", id: c.id })),
			},
			existing_assertion_required: s.credentials.length > 0,
			existing: s.credentials.length > 0 ? assertionOptions("register-extra", origin) : undefined,
		};
	}

	/** Verify a live assertion for one purpose at one origin (consuming its challenge); returns the credential that signed
	 *  it, the purpose and nonce, and the raw fields, which together let verifyStoredAssertion() re-check it later. */
	function verifyAssertion(a: any, purpose: string, origin: string): VerifiedAssertion {
		onlyLive(origin);
		const s = load();
		const cred = s.credentials.find((c) => c.id === a?.id);
		if (!cred) throw new WebAuthnError("unknown credential");
		const raw: RawAssertion = { authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature };
		const clientDataJSON = fromB64u(raw.clientDataJSON, "clientDataJSON");
		fromB64u(raw.authenticatorData, "authenticatorData");
		fromB64u(raw.signature, "signature");
		const challenge = checkClientData(clientDataJSON, "webauthn.get", origin);
		const nonce = consume(challenge, purpose, origin);
		checkAssertion(raw, cred, challengeFor(purpose, nonce), origin);
		return { credential: cred, purpose, nonce, raw };
	}

	/** Register a credential (navigator.credentials.create() response, flattened by the page) at one origin. */
	function register(r: any, origin: string): Credential {
		onlyLive(origin);
		const s = load();
		if (s.credentials.length > 0) {
			// Trust on first use: later credentials need an existing one's assertion first.
			if (!r?.existing_assertion) throw new WebAuthnError("a passkey is already registered: sign with it to add another");
			verifyAssertion(r.existing_assertion, "register-extra", origin);
		}
		const clientDataJSON = fromB64u(r?.clientDataJSON, "clientDataJSON");
		const authData = fromB64u(r?.authenticatorData, "authenticatorData");
		const spki = fromB64u(r?.publicKey, "publicKey");
		const credId = fromB64u(r?.id, "credential id");
		const alg = Number(r?.publicKeyAlgorithm);
		if (alg !== -7 && alg !== -257) throw new WebAuthnError(`unsupported algorithm ${alg}`);
		consume(checkClientData(clientDataJSON, "webauthn.create", origin), "register", origin);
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

	/** Options for navigator.credentials.get() for one purpose at one origin: { publicKey, nonce }. The nonce is not secret
	 *  (the challenge is derived from it and the purpose); the page need not send it back. */
	function assertionOptions(purpose: string, origin: string) {
		onlyLive(origin);
		const s = load();
		if (!s.credentials.length) throw new WebAuthnError("no passkey registered yet");
		const { nonce, challenge } = issue(purpose, origin);
		return { nonce, publicKey: { challenge, rpId: RP_ID, userVerification: "required", timeout: CHALLENGE_TTL_MS,
			allowCredentials: s.credentials.map((c) => ({ type: "public-key", id: c.id })) } };
	}

	const list = () => load().credentials.map(({ id, created, label, fingerprint, alg }) => ({ id: `${id.slice(0, 8)}…`, created, label, fingerprint, alg: alg === -7 ? "ES256" : "RS256" }));
	// Roadmap 3.2 (Task 2): the full credentials (ids and PUBLIC keys only) for the audit verifier, from THIS store (the
	// self-test's scratch store in the self-test, never the live one there).
	const credentials = (): Credential[] => load().credentials.map((c) => ({ ...c }));
	/** Final review I2a: take one credential (by its full id) out of the store; it is kept in the retired file first (save).
	 *  No route calls this: removing a passkey is the owner's, on the Mac. Refuses an id the store does not hold. */
	function retire(id: string): RetiredCredential {
		const s = load();
		const c = s.credentials.find((x) => x.id === id);
		if (!c) throw new WebAuthnError("no such passkey in the store");
		save({ ...s, credentials: s.credentials.filter((x) => x.id !== id) });
		return readRetired(retiredFile).find((x) => x.id === id) ?? { ...c, retired_at: new Date(now()).toISOString() };
	}
	/** Final review I2a: the retired credentials (public keys only), for the audit verifier ALONE: never offered to or accepted
	 *  by a live ceremony. Throws when the retired file is damaged. */
	const retiredCredentials = (): RetiredCredential[] => readRetired(retiredFile).map((c) => ({ ...c }));
	return { registrationOptions, register, assertionOptions, verifyAssertion, list, credentials, retire, retiredCredentials, reconcile, count: () => load().credentials.length,
		/** Roadmap 3.2 Task 3: how many challenges are live (issued, unused; expired ones count until the next sweep). */
		liveChallenges: () => challenges.size };
}
