// sbxaccess.ts: per-owner SSH certificates for harnesses (phase 11, PHASE11.md).
//
// A harness (Claude Code or Pi on the Mac, through `sbx`) keeps its OWN ed25519 key pair; only the public half comes
// here. The broker signs it with the sandbox CA (private key in the Keychain item SANDBOX_CA_KEY, made by sbx-ca.sh;
// loaded only for the signature) as a USER certificate:
//   - one principal, sbx-<owner>: every sandbox built since phase 11 accepts it for user ops only when its own principal
//     file names its owner (new-vm.sh), and agent-gw's jump user lets it open TCP 22 on that owner's subnet only
//     (agw_jump_keys), so a certificate for one owner opens nothing of another's;
//   - valid from 5 minutes back (clock skew) to the lifetime asked, at most 8 hours (owner's decision D11-2: no Touch ID,
//     like create and reset inside the quota);
//   - extensions: a terminal and port forwarding only (the jump hop is a forward; a harness may forward a dev server's
//     port). No agent or X11 forwarding, no user rc. No source-address: the same certificate is presented at two hops
//     with different client addresses (the Mac at the jump host, agent-gw inside); it is short-lived instead;
//   - key id sbx:<owner>:<sandbox>:<time>, which sshd logs on the sandbox and the jump host at every login.
// The CA key is written to a private temporary folder (0700, file 0600) for ssh-keygen and removed at once, success or
// failure; it is never printed, logged or returned. Every certificate is recorded (the access record: who, which
// sandbox, until when, the key's fingerprint), which is also the "last access" the monitoring reports.
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomInt } from "node:crypto";

export const MAX_TTL_MIN = 480;
export const DEFAULT_TTL_MIN = 240;
const BACKDATE_MS = 5 * 60_000;

/** The certificate principal of an owner (the same text the sandboxes' principal files and the jump user's lines hold). */
export const principalFor = (owner: string) => `sbx-${owner}`;

/** The request's public key (comment dropped) and lifetime, or an error naming what is wrong. */
export function validateAccessBody(b: any, caPub?: string): { publicKey: string; ttlMin: number } {
	const raw = typeof b?.public_key === "string" ? b.public_key.trim() : "";
	if (!raw) throw new Error("public_key is required: the harness's own ssh-ed25519 public key (one line)");
	if (/[\r\n]/.test(raw)) throw new Error("public_key must be one line: one ssh-ed25519 public key");
	const m = raw.match(/^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [\x20-\x7e]{0,100})?$/);
	if (!m) throw new Error("public_key must be one ssh-ed25519 public key line (no options, no other key type)");
	const blob = Buffer.from(m[1], "base64");
	// The wire format of an ed25519 public key: string "ssh-ed25519" (4-byte length 11), then the 32-byte key.
	if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.subarray(4, 15).toString() !== "ssh-ed25519" || blob.readUInt32BE(15) !== 32)
		throw new Error("public_key is not an ed25519 key");
	if (caPub && caPub.split(/\s+/)[1] === m[1]) throw new Error("public_key is the sandbox CA's own key: use the harness's key");
	const ttl = b?.ttl_min === undefined ? DEFAULT_TTL_MIN : b.ttl_min;
	if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_MIN) throw new Error(`ttl_min must be a whole number of minutes, 1-${MAX_TTL_MIN}`);
	return { publicKey: `ssh-ed25519 ${m[1]}`, ttlMin: ttl };
}

export type SignedCert = { certificate: string; principal: string; key_id: string; serial: string; valid_after: string; valid_before: string };

/** ssh-keygen's absolute UTC time form (YYYYMMDDHHMMSSZ). */
const sshTime = (ms: number) => `${new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;

/** Sign `publicKey` with the CA (base64 of the OpenSSH private key file). Throws "signing failed: …" without the key. */
export async function signCertificate(caB64: string, r: { owner: string; sandbox: string; publicKey: string; ttlMin: number; now: number }): Promise<SignedCert> {
	const dir = mkdtempSync(join(tmpdir(), "sbxca-"));
	try {
		chmodSync(dir, 0o700);
		const key = Buffer.from(caB64, "base64");
		if (!key.toString("latin1").startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) throw new Error("signing failed: the CA key is not an OpenSSH private key");
		writeFileSync(join(dir, "ca"), key, { mode: 0o600 });
		writeFileSync(join(dir, "user.pub"), `${r.publicKey}\n`, { mode: 0o600 });
		const base = Math.floor(r.now / 1000) * 1000, from = base - BACKDATE_MS, to = base + r.ttlMin * 60_000;
		const principal = principalFor(r.owner);
		const keyId = `sbx:${r.owner}:${r.sandbox}:${new Date(base).toISOString()}`;
		const serial = String(BigInt(base) * 1000n + BigInt(randomInt(1000)));
		try {
			execFileSync("ssh-keygen", ["-q", "-s", join(dir, "ca"), "-I", keyId, "-n", principal, "-V", `${sshTime(from)}:${sshTime(to)}`, "-z", serial,
				"-O", "clear", "-O", "permit-pty", "-O", "permit-port-forwarding", join(dir, "user.pub")], { stdio: ["ignore", "ignore", "pipe"], timeout: 15_000 });
		} catch (e: any) { throw new Error(`signing failed: ssh-keygen exit ${e?.status ?? "?"}`); }
		const certificate = readFileSync(join(dir, "user-cert.pub"), "utf8").trim();
		if (!certificate.startsWith("ssh-ed25519-cert-v01@openssh.com ")) throw new Error("signing failed: no certificate written");
		return { certificate, principal, key_id: keyId, serial, valid_after: new Date(from).toISOString(), valid_before: new Date(to).toISOString() };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export type AccessRec = { at: string; owner: string; sandbox: string; key_id: string; valid_before: string; fingerprint: string };

/** Append one certificate to the access record (JSON lines, mode 0600). */
export function accessRecord(file: string, rec: AccessRec): void {
	appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
}
/** The newest certificate per sandbox from the access record (damaged lines skipped; no file = none). */
export function lastAccess(file: string): Record<string, AccessRec> {
	const out: Record<string, AccessRec> = {};
	if (!existsSync(file)) return out;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const r = JSON.parse(line) as AccessRec;
			if (typeof r?.sandbox !== "string" || typeof r.at !== "string") continue;
			if (!out[r.sandbox] || out[r.sandbox].at < r.at) out[r.sandbox] = r;
		} catch { /* a damaged line is skipped */ }
	}
	return out;
}
