// lib.ts: the pure parts of the `sbx` command (phase 11, PHASE11.md), kept apart so sbx-test.ts can test them without a
// broker, a Keychain or a network: argument parsing, the ssh config and known_hosts files `sbx` writes, certificate
// freshness, and the status view.
//
// The ssh files are what make a sandbox reachable by any tool that speaks ssh (ssh, scp, rsync, git, VS Code Remote):
//   ~/.ssh/vmh000-sbx/config-<owner>   one `Host sbx-<name>` block per sandbox of that owner that trusts harness
//                                      certificates; the jump hop through agent-gw is in each block's ProxyCommand
//   ~/.ssh/vmh000-sbx/known_hosts      the sandboxes' host keys as RECORDED at build time (broker host_key), under the
//                                      alias sbx-<name>, and agent-gw's key under vmh000-sbx-jump: both hops are checked
//                                      strictly, nothing is ever trusted on first use
// Values from the broker are checked before they reach these files: a name or address that could add a config line
// is refused, not escaped.

export type Args = { cmd: string; pos: string[]; flags: Record<string, string | true>; rest: string[] };

/** Flags that take no value (everything else takes the next word, or =value). */
const BARE = new Set(["wait", "json", "all", "force", "help", "no-cert"]);

export function parseArgs(argv: string[]): Args {
	const out: Args = { cmd: "", pos: [], flags: {}, rest: [] };
	for (let i = 0; i < argv.length; i++) {
		const w = argv[i];
		if (w === "--") { out.rest = argv.slice(i + 1); break; }
		if (w.startsWith("--")) {
			const eq = w.indexOf("=");
			if (eq > 2) { out.flags[w.slice(2, eq)] = w.slice(eq + 1); continue; }
			const k = w.slice(2);
			if (BARE.has(k) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) out.flags[k] = true;
			else out.flags[k] = argv[++i];
			continue;
		}
		if (!out.cmd) out.cmd = w; else out.pos.push(w);
	}
	if (!out.cmd) out.cmd = "help";
	return out;
}

/** An owner name the broker accepts for sandbox work (and not one of the agent's own conversations). */
export const validOwner = (o: string) => /^[a-z][a-z0-9-]{0,30}$/.test(o) && o !== "triage" && o !== "watch";

export type Sbx = { name: string; owner: string | null; ip: string | null; host_key: string | null; ca_trusted?: boolean; power_state?: string; [k: string]: unknown };
export type Paths = { dir: string; key: string; cert: string; known: string };

const NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const IP_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const BLOB_RE = /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/;
const PATH_RE = /^[A-Za-z0-9._/ -]+$/;

/** The sandboxes of `owner` a harness certificate can open: built since phase 11 (CA trust), with an address and a
 *  recorded host key. Any malformed field throws (it would otherwise reach an ssh config file). */
function reachable(owner: string, list: Sbx[]): Sbx[] {
	const mine = list.filter((s) => s.owner === owner && s.ca_trusted === true && s.ip && s.host_key);
	for (const s of mine) {
		if (!NAME_RE.test(s.name)) throw new Error(`refusing sandbox name ${JSON.stringify(s.name).slice(0, 60)}`);
		if (!IP_RE.test(String(s.ip))) throw new Error(`refusing address ${JSON.stringify(s.ip).slice(0, 60)} of ${s.name}`);
		if (!BLOB_RE.test(String(s.host_key))) throw new Error(`refusing host key of ${s.name}`);
	}
	return mine;
}

/** The ssh config for one owner's sandboxes. `agw` is agent-gw's address (the jump host). */
export function sshConfig(owner: string, list: Sbx[], agw: string, p: Paths): string {
	if (!IP_RE.test(agw)) throw new Error("refusing the jump host address");
	for (const v of [p.key, p.cert, p.known]) if (!PATH_RE.test(v)) throw new Error(`refusing path ${v}`);
	const jump = ["ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes", `-i ${p.key}`, `-o CertificateFile=${p.cert}`, `-o UserKnownHostsFile=${p.known}`,
		"-o HostKeyAlias=vmh000-sbx-jump -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519", `-W %h:%p jump@${agw}`].join(" ");
	const head = [`# Written by sbx (phase 11) for owner ${owner}; rewritten by every \`sbx config\`, \`sbx new\` and \`sbx ssh\`. Do not edit.`,
		"# Use: ssh -F <this file> sbx-<name>, or put `Include ~/.ssh/vmh000-sbx/config` at the top of ~/.ssh/config.", ""];
	const blocks = reachable(owner, list).map((s) => [
		`Host sbx-${s.name}`,
		`  HostName ${s.ip}`,
		"  User ops",
		`  IdentityFile ${p.key}`,
		`  CertificateFile ${p.cert}`,
		"  IdentitiesOnly yes",
		`  UserKnownHostsFile ${p.known}`,
		`  HostKeyAlias sbx-${s.name}`,
		"  StrictHostKeyChecking yes",
		"  HostKeyAlgorithms ssh-ed25519",
		"  ForwardAgent no",
		"  ForwardX11 no",
		"  ServerAliveInterval 30",
		`  ProxyCommand ${jump}`,
		""].join("\n"));
	return `${head.join("\n")}${blocks.join("\n")}`;
}

/** known_hosts for one owner's sandboxes (recorded keys, by alias) and the jump host. */
export function knownHosts(owner: string, list: Sbx[], jumpKey: string): string {
	if (!/^ssh-ed25519 AAAA[A-Za-z0-9+/]+=*$/.test(jumpKey)) throw new Error("the jump host's key must be one ssh-ed25519 key");
	return [`vmh000-sbx-jump ${jumpKey}`, ...reachable(owner, list).map((s) => `sbx-${s.name} ssh-ed25519 ${s.host_key}`), ""].join("\n");
}

/** A certificate is used while it has more than `marginMin` minutes left; otherwise (or unknown) a new one is asked for. */
export function certFresh(validBefore: string | null | undefined, now: number, marginMin = 30): boolean {
	const t = validBefore ? Date.parse(validBefore) : NaN;
	return Number.isFinite(t) && t - now > marginMin * 60_000;
}

/** The status of one sandbox with its figures at the top level (what `sbx status --json` prints). */
export function flattenStatus(s: any): Record<string, unknown> {
	const { metrics, ...rest } = s ?? {};
	return { ...rest, ...(metrics ?? {}) };
}

const fmtBps = (x: unknown) => (typeof x === "number" ? (x >= 1048576 ? `${(x / 1048576).toFixed(1)}M` : x >= 1024 ? `${(x / 1024).toFixed(1)}K` : `${Math.round(x)}`) : "-");
/** One line of `sbx ls`. */
export function statusLine(s: Record<string, any>): string {
	const eg = s.egress_1h ? `${s.egress_1h.allow}/${s.egress_1h.drop + s.egress_1h.lan_drop}` : "-";
	return [s.name.padEnd(22), String(s.power_state ?? "?").padEnd(8), String(s.profile ?? "-").padEnd(8), String(s.ip ?? "-").padEnd(15),
		`cpu ${typeof s.cpu_pct === "number" ? `${s.cpu_pct}%` : "-"}`.padEnd(10), `mem ${s.memory_used_mib ?? "-"}/${s.memory_total_mib ?? "-"}M`.padEnd(16),
		`net ${fmtBps(s.net_rx_bps)}/${fmtBps(s.net_tx_bps)}`.padEnd(14), `egress ${eg}`.padEnd(12), s.expires ? `expires ${s.expires}${s.expired ? " (EXPIRED)" : ""}` : ""].join(" ").trimEnd();
}

/** The new-vm.sh distro name for a sandbox's reported OS (the profile checks are the same across Rocky releases). */
export function checkDistro(os: unknown): "rocky10" | "arch" | "ubuntu2404" {
	const s = String(os ?? "");
	return /ubuntu/i.test(s) ? "ubuntu2404" : /arch/i.test(s) ? "arch" : "rocky10";
}
