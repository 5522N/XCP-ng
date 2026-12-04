// guestops.ts: the two plan verbs that change the INSIDE of an agent-built VM (owner's decision, 2026-12-03:
// "Both"). Until then the agent had no way into a non-sandbox VM but fixed read-only diagnostics (guest_diag).
//
//   vm_setup  a TYPED set-up: users (sudo, SSH keys, a password kept in the Keychain), packages from the distribution's
//             own repositories, a Rust toolchain, global npm packages, services to enable. Every field is checked here
//             (and again by scripts/vm-guest-op.sh); the model never writes shell. The routine path.
//   vm_exec   ONE shell command line, written by the model, shown to the owner WHOLE on the approval card, run exactly
//             as shown (as ops, or as root), with a time limit. The fallback for what the typed fields cannot say.
//
// Both: only on a RUNNING VM tagged `agent-built` and NOT `sandbox` (sandboxes have sandbox_exec) nor `contained`;
// never xo or the long-lived guests (they are not agent-built). Never by policy: every plan needs the owner's Touch ID.
// The job script checks the VM's identity (its uuid as the guest's hypervisor reports it), snapshots it first, and
// deletes the snapshot only when everything passed (VMSETUP_OK / VMEXEC_OK); on failure the snapshot is kept.
import { createHash } from "node:crypto";

export const GUEST_OP_VERBS = new Set(["vm_setup", "vm_exec"]);
/** Distributions the job script knows how to set up (the `distro` XO reports for the guest). */
// Stage 5 (2026-12-04): RHEL (dnf) and Debian (apt; the Xen Orchestra VM) as well. vm-guest-op.sh maps each to its
// package manager and admin group (wheel; sudo on Debian).
export const SETUP_DISTROS = /^(rocky|arch|rhel|debian)$/;

// Limits: generous for real use, small enough that the whole plan fits on one approval card.
export const SETUP_MAX = { users: 5, keys: 5, packages: 50, npm: 20, services: 10 } as const;
// A new user's name: the usual Linux rule (useradd's default NAME_REGEX), at most 32 characters.
export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
// Names that already mean something on every agent-built VM: never created, changed or given keys by a plan.
export const RESERVED_USERS: ReadonlySet<string> = new Set(["root", "ops", "bin", "daemon", "nobody", "sshd", "systemd-network", "dbus", "polkitd", "jump"]);
// An OpenSSH public key line: type, base64 blob, optional comment of plain characters (no quotes, no options such as
// command="…" in front: a key with options could restrict or change what a login runs, which the owner would not see).
export const SSH_KEY_RE = /^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|sk-ssh-ed25519@openssh\.com|ssh-rsa) [A-Za-z0-9+/]{40,1100}={0,2}( [\w.@:+-]{1,80})?$/;
// A package name as pacman and dnf spell them (no version operators, no paths, no options).
export const PKG_RE = /^[a-z0-9][a-z0-9+._-]{0,99}$/;
// An npm package name, optionally scoped; no version ranges, URLs, paths or git specs.
export const NPM_RE = /^(@[a-z0-9][a-z0-9._-]{0,50}\/)?[a-z0-9][a-z0-9._-]{0,100}$/;
// A systemd unit to enable and start: a plain unit name (".service" added when there is no suffix).
export const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,80}$/;

// password: make a password for a NEW user (one that does not exist on the VM yet); reset_password: replace an existing
// user's password too. The job script decides "new" on the guest and keeps a new value as <item>_PENDING until it is proven.
export type SetupUser = { name: string; sudo: boolean; password: boolean; reset_password: boolean; ssh_keys: string[]; rust: boolean };
export type SetupSpec = { users: SetupUser[]; packages: string[]; npm_global: string[]; services: string[] };

/** The SHA-256 fingerprint of an OpenSSH public key, as `ssh-keygen -lf` prints it (for the approval card). */
export function keyFingerprint(line: string): string {
	const blob = Buffer.from(line.split(" ")[1] ?? "", "base64");
	return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

const list = (v: unknown, what: string, max: number, re: RegExp, rule: string, bad: (m: string) => Error): string[] => {
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v)) throw bad(`${what}: a list`);
	if (v.length > max) throw bad(`${what}: at most ${max}`);
	const out = v.map((x) => String(x ?? "").trim());
	for (const x of out) if (!re.test(x)) throw bad(`${what}: '${x.slice(0, 60)}' is not allowed (${rule})`);
	return [...new Set(out)];
};

/** Check and normalise vm_setup's arguments. Throws bad(...) with the rule that failed; returns the spec the job runs. */
export function checkSetup(a: any, bad: (m: string) => Error): SetupSpec {
	const usersIn = a?.users ?? [];
	if (!Array.isArray(usersIn)) throw bad("users: a list of {name, sudo, password, ssh_keys, rust}");
	if (usersIn.length > SETUP_MAX.users) throw bad(`users: at most ${SETUP_MAX.users}`);
	const users: SetupUser[] = usersIn.map((u: any) => {
		const name = String(u?.name ?? "");
		if (!USER_RE.test(name)) throw bad("user name: 1-32 lower-case letters, digits, _ or -, starting with a letter or _");
		if (RESERVED_USERS.has(name)) throw bad(`user name: ${name} is reserved (a system or management account)`);
		const sudo = u?.sudo === true;
		// A sudo user gets a password by default: sudo asks for it (no passwordless sudo for a plan-made user). The value
		// is made on the Mac and kept in the Keychain; only its hash reaches the VM.
		const password = u?.password === undefined ? sudo : u.password === true;
		const ssh_keys = list(u?.ssh_keys, `${name}'s ssh_keys`, SETUP_MAX.keys, SSH_KEY_RE, "one OpenSSH public key line, no options in front", bad);
		return { name, sudo, password, reset_password: u?.reset_password === true, ssh_keys, rust: u?.rust === true };
	});
	if (new Set(users.map((u) => u.name)).size !== users.length) throw bad("users: each name once");
	const packages = list(a?.packages, "packages", SETUP_MAX.packages, PKG_RE, "plain package names from the distribution's repositories", bad);
	const npm_global = list(a?.npm_global, "npm_global", SETUP_MAX.npm, NPM_RE, "plain npm package names, no versions or URLs", bad);
	const services = list(a?.services, "services", SETUP_MAX.services, UNIT_RE, "plain systemd unit names", bad);
	if (!users.length && !packages.length && !npm_global.length && !services.length) throw bad("nothing to set up: give users, packages, npm_global or services");
	return { users, packages, npm_global, services };
}

/** The approval card's one-line description of a set-up (everything that will change, nothing left out). */
export function describeSetup(vm: string, s: SetupSpec): string {
	const parts: string[] = [];
	for (const u of s.users) {
		const bits = [u.sudo ? "sudo (with password)" : "no sudo",
			u.reset_password ? "NEW password, replacing the current one (kept in the Keychain)" : u.password ? "a password if the user is new (kept in the Keychain)" : "no new password",
			u.ssh_keys.length ? `SSH keys ${u.ssh_keys.map((k) => `${k.split(" ")[0]} ${keyFingerprint(k)}${k.split(" ")[2] ? ` (${k.split(" ")[2]})` : ""}`).join(", ")}` : "no SSH key",
			...(u.rust ? ["Rust toolchain"] : [])];
		parts.push(`user ${u.name}: ${bits.join(", ")}`);
	}
	if (s.packages.length) parts.push(`packages ${s.packages.join(" ")}`);
	if (s.npm_global.length) parts.push(`npm -g ${s.npm_global.join(" ")}`);
	if (s.services.length) parts.push(`enable and start ${s.services.join(" ")}`);
	return `Set up ${vm} (snapshot first, deleted only if every step passes): ${parts.join("; ")}`;
}

export const EXEC_TIMEOUT_MIN = { min: 1, max: 120, default: 30 } as const;
