// sbxprofiles.ts: sandbox profiles (phase 11, PHASE11.md): what a sandbox has installed when it is spawned.
//
// The profiles live in projects/xcpng-migration/sandbox-profiles.json (tracked, no site values). This module is the
// one reader of that file: it validates it (so nothing in it can break out of the generated shell scripts or fetch
// from a host agent-gw does not allow), resolves inheritance, and writes the two scripts the rest of the system runs:
//   - the INSTALL script (root, inside a template's sandbox; scripts/sbx-template.sh): distro packages, pinned
//     downloads checked by SHA-256 before use, npm packages at exact versions, then a closing marker line;
//   - the CHECK script (user ops, inside any sandbox; new-vm.sh after a clone, `sbx check`, the phase 11 gate): every
//     check of the profile and its parents, one CHECK line each and one summary line.
// The check result is reported by the guest itself, so it is a TOOLING check only (did the build give the sandbox what
// it should have), never a security decision (AGENTS.md rule 4: nothing that matters is parsed from a guest stream).
//
// Command line (used by the zsh scripts, so the rules live in one place):
//   node sbxprofiles.ts validate | list | ready <distro> | install <profile> <distro> | check <profile> <distro>
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The tracked profiles file and the gateway set-up script whose ALLOW list bounds every download. */
export const PROFILES_FILE = join(HERE, "../../xcpng-migration/sandbox-profiles.json");
export const AGW_SETUP = join(HERE, "../../xcpng-migration/scripts/agent-gw-setup.sh");

export type Family = "rocky" | "arch" | "ubuntu";
const FAMILIES: readonly string[] = ["rocky", "arch", "ubuntu"];
/** kind: wheel (pip), tar-bin (one program, `member`, to /usr/local/bin), tar-tree (whole top folders, `members`, to /usr/local).
 *  families: only for these; none means for all. */
export type Download = { name: string; kind: "wheel" | "tar-bin" | "tar-tree"; version: string; url: string; sha256: string; member?: string; members?: string[]; families?: Family[] };
export type NpmPkg = { name: string; version: string };
/** What ONE distro has different from its family's list: packages to leave out (they must be in the list), packages to add, and dnf module
 *  streams to enable first (Rocky 9 offers newer Node.js only that way). */
export type DistroOverride = { drop?: string[]; add?: string[]; modules?: string[] };
export type Profile = { description?: string; inherits?: string; packages?: { [F in Family]?: string[] }; distros?: Record<string, DistroOverride>; downloads?: Download[]; npm?: NpmPkg[]; checks?: string[] };
export type ProfilesFile = { version: number; download_hosts: string[]; profiles: Record<string, Profile> };
/** A profile flattened for one distro family: its ancestors' items first, duplicates dropped (first one wins). */
export type Resolved = { profile: string; distro: string; family: Family; packages: string[]; modules: string[]; downloads: Download[]; npm: NpmPkg[]; checks: string[] };

// The shapes every value must have. They contain no quote, space, `$`, backtick or control character, so a value can
// never end its quoting in the generated scripts (each is single-quoted there as well).
const PROFILE_RE = /^[a-z][a-z0-9-]{1,30}$/;
const PKG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,80}$/;
const MODULE_RE = /^[a-z0-9][a-z0-9_-]{0,40}:[A-Za-z0-9][A-Za-z0-9._-]{0,20}$/;
const DL_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;
const URL_RE = /^https:\/\/([a-z0-9.-]+)\/[A-Za-z0-9._~%/+-]+$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MEMBER_RE = /^[A-Za-z0-9._+-]+(\/[A-Za-z0-9._+-]+)*$/;
const NPM_RE = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

const DISTRO_NAMES = "rocky9, rocky10, arch, ubuntu2404";
/** The distro family of a new-vm.sh distro name; null for one sandboxes do not support. */
export function distroFamily(distro: string): Family | null {
	return distro === "rocky9" || distro === "rocky10" ? "rocky" : distro === "arch" ? "arch" : distro === "ubuntu2404" ? "ubuntu" : null;
}
/** The hosts a sandbox of a family gets its packages from (new-vm.sh points its repositories there). */
const FAMILY_HOSTS: Record<Family, string[]> = { rocky: ["dl.rockylinux.org"], arch: ["geo.mirror.pkgbuild.com"], ubuntu: ["archive.ubuntu.com", "security.ubuntu.com"] };
/** Why no sandbox of this distro can be built now, or null: without its archives on agent-gw's allow-list its first boot would fail only
 *  after minutes, with the VM already made. */
export function distroBlocked(distro: string, allow: string[] = defaultAllow()): string | null {
	const family = distroFamily(distro);
	if (!family) return `distro ${distro} is not supported for sandboxes (${DISTRO_NAMES})`;
	const missing = FAMILY_HOSTS[family].filter((h) => !hostAllowed(h, allow));
	return missing.length ? `${distro} sandboxes are not available: agent-gw's allow-list lacks ${missing.join(", ")} (agent-gw-setup.sh ALLOW; the owner decides)` : null;
}

/** agent-gw's allow-list, read from the ALLOW=( … ) array in agent-gw-setup.sh (it may span lines). */
export function allowListFrom(script: string): string[] {
	const m = script.match(/^ALLOW=\(([^)]*)\)/m);
	return m ? m[1].split(/\s+/).filter((x) => x && !x.startsWith("#")) : [];
}
/** dnsmasq's rule on agent-gw: a listed name allows itself and every subdomain, nothing else. */
export function hostAllowed(host: string, allow: string[]): boolean {
	return allow.some((a) => host === a || host.endsWith(`.${a}`));
}
function defaultAllow(): string[] {
	try { return allowListFrom(readFileSync(AGW_SETUP, "utf8")); } catch { return []; }
}

/** Every problem with a parsed profiles file (empty: valid). `allow` is agent-gw's allow-list (default: read it). */
export function validateProfiles(j: any, allow: string[] = defaultAllow()): string[] {
	const errs: string[] = [];
	if (!j || typeof j !== "object") return ["the file is not a JSON object"];
	if (j.version !== 1) errs.push("version must be 1");
	const hosts: unknown = j.download_hosts;
	if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === "string" && HOST_RE.test(h))) errs.push("download_hosts must be a list of host names");
	const hostList = Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === "string") : [];
	for (const h of hostList) if (!hostAllowed(h, allow)) errs.push(`download host ${h} is not on agent-gw's allow-list (agent-gw-setup.sh ALLOW)`);
	const ps = j.profiles;
	if (!ps || typeof ps !== "object") return [...errs, "profiles must be an object"];
	for (const [name, p] of Object.entries<any>(ps)) {
		const at = `profile ${name}`;
		if (!PROFILE_RE.test(name)) errs.push(`profile name ${JSON.stringify(name)}: lower-case letters, digits, dashes, 2-31 characters`);
		if (!p || typeof p !== "object") { errs.push(`${at}: not an object`); continue; }
		if (p.description !== undefined && (typeof p.description !== "string" || p.description.length > 300)) errs.push(`${at}: description must be text up to 300 characters`);
		if (p.inherits !== undefined && !(typeof p.inherits === "string" && p.inherits in ps)) errs.push(`${at}: inherits an unknown profile ${JSON.stringify(p.inherits)}`);
		for (const fam of Object.keys(p.packages ?? {})) {
			if (!FAMILIES.includes(fam)) { errs.push(`${at}: packages for unknown distro family ${fam}`); continue; }
			const list = p.packages[fam];
			if (!Array.isArray(list)) { errs.push(`${at}: packages.${fam} must be a list`); continue; }
			for (const x of list) if (typeof x !== "string" || !PKG_RE.test(x)) errs.push(`${at}: package ${JSON.stringify(x)} is not a plain package name`);
		}
		for (const [distro, o] of Object.entries<any>(p.distros ?? {})) {
			const fam = distroFamily(distro), dat = `${at}: distros.${distro}`;
			if (!fam) { errs.push(`${at}: override for unknown distro ${distro}`); continue; }
			if (!o || typeof o !== "object" || Array.isArray(o)) { errs.push(`${dat} must be an object`); continue; }
			for (const k of Object.keys(o)) if (!["drop", "add", "modules"].includes(k)) errs.push(`${dat}: unknown key ${JSON.stringify(k)} (drop, add, modules)`);
			for (const k of ["drop", "add", "modules"]) if (o?.[k] !== undefined && !Array.isArray(o[k])) errs.push(`${dat}.${k} must be a list`);
			const l = (k: string): unknown[] => (Array.isArray(o?.[k]) ? o[k] : []);
			for (const x of [...l("drop"), ...l("add")]) if (typeof x !== "string" || !PKG_RE.test(x)) errs.push(`${dat}: package ${JSON.stringify(x)} is not a plain package name`);
			// A name that is not in this profile's own list is a mistake in one of the two: the install would still ask for the wrong package.
			for (const x of l("drop")) if (!(p.packages?.[fam] ?? []).includes(x)) errs.push(`${dat} drops ${x}, which packages.${fam} does not have`);
			for (const x of l("modules")) if (fam !== "rocky" || typeof x !== "string" || !MODULE_RE.test(x)) errs.push(`${dat}: module ${JSON.stringify(x)} must be name:stream, on a dnf distro`);
		}
		for (const d of p.downloads ?? []) {
			const dn = `${at}: download ${JSON.stringify(d?.name)}`;
			if (!d || typeof d.name !== "string" || !DL_NAME_RE.test(d.name)) errs.push(`${dn}: name must be lower-case letters, digits, dashes`);
			if (!["wheel", "tar-bin", "tar-tree"].includes(d?.kind)) errs.push(`${dn}: kind must be wheel, tar-bin or tar-tree`);
			if (d?.families !== undefined && !(Array.isArray(d.families) && d.families.length && d.families.every((x: unknown) => FAMILIES.includes(x as string)))) errs.push(`${dn}: families must name distro families`);
			if (d?.kind === "tar-tree" && !(Array.isArray(d.members) && d.members.length && d.members.every((x: unknown) => typeof x === "string" && /^[a-z][a-z0-9_-]{0,30}$/.test(x)))) errs.push(`${dn}: members must be plain top folders of the archive`);
			if (typeof d?.version !== "string" || !VERSION_RE.test(d.version)) errs.push(`${dn}: version is not a plain version`);
			if (typeof d?.url !== "string" || !d.url.startsWith("https://")) errs.push(`${dn}: url must be https`);
			else {
				const m = d.url.match(URL_RE);
				if (!m) errs.push(`${dn}: url has characters outside the safe set (https only)`);
				else if (!hostList.includes(m[1])) errs.push(`${dn}: host ${m[1]} is not in download_hosts`);
			}
			if (typeof d?.sha256 !== "string" || !SHA_RE.test(d.sha256)) errs.push(`${dn}: sha256 must be 64 lower-case hex digits`);
			if (d?.kind === "tar-bin" && (typeof d.member !== "string" || !MEMBER_RE.test(d.member) || d.member.split("/").some((s: string) => s === ".." || s === "."))) errs.push(`${dn}: member must be a plain relative path inside the archive`);
		}
		for (const n of p.npm ?? []) {
			if (!n || typeof n.name !== "string" || !NPM_RE.test(n.name)) errs.push(`${at}: npm package name ${JSON.stringify(n?.name)} is not valid`);
			if (typeof n?.version !== "string" || !SEMVER_RE.test(n.version)) errs.push(`${at}: npm ${JSON.stringify(n?.name)} version must be an exact x.y.z`);
		}
		for (const c of p.checks ?? []) {
			if (typeof c !== "string" || !c.trim() || c.length > 200 || /[\u0000-\u001f\u007f']/.test(c)) errs.push(`${at}: check ${JSON.stringify(c)} must be one line without single quotes`);
		}
	}
	// Inheritance cycles (a profile whose chain of parents comes back to itself).
	for (const name of Object.keys(ps)) {
		const seen = new Set<string>();
		for (let cur: string | undefined = name; cur && cur in ps; cur = ps[cur]?.inherits) {
			if (seen.has(cur)) { errs.push(`profile ${name}: inheritance cycle through ${cur}`); break; }
			seen.add(cur);
		}
	}
	return errs;
}

/** The tracked profiles file, validated (a broken file throws with every problem named). */
export function loadProfiles(file = PROFILES_FILE): ProfilesFile {
	const j = JSON.parse(readFileSync(file, "utf8"));
	const errs = validateProfiles(j);
	if (errs.length) throw new Error(`sandbox profiles invalid: ${errs.join("; ")}`);
	return j as ProfilesFile;
}

/** One profile flattened for a distro: the chain from the root ancestor down to the profile, first item wins. */
export function resolveProfile(pf: ProfilesFile, profile: string, distro: string): Resolved {
	const family = distroFamily(distro);
	if (!family) throw new Error(`distro ${distro} is not supported for sandboxes (${DISTRO_NAMES})`);
	if (!(profile in pf.profiles)) throw new Error(`unknown profile ${profile} (known: ${Object.keys(pf.profiles).join(", ")})`);
	const chain: Profile[] = [];
	for (let cur: string | undefined = profile; cur; cur = pf.profiles[cur].inherits) chain.unshift(pf.profiles[cur]);
	const uniq = <T,>(xs: T[], key: (x: T) => string) => { const s = new Set<string>(); return xs.filter((x) => (s.has(key(x)) ? false : (s.add(key(x)), true))); };
	return {
		profile, distro, family,
		packages: uniq(chain.flatMap((p) => { const o = p.distros?.[distro]; return [...(p.packages?.[family] ?? []).filter((x) => !o?.drop?.includes(x)), ...(o?.add ?? [])]; }), (x) => x),
		modules: uniq(chain.flatMap((p) => p.distros?.[distro]?.modules ?? []), (x) => x),
		downloads: uniq(chain.flatMap((p) => p.downloads ?? []).filter((d) => !d.families || d.families.includes(family)), (d) => d.name),
		npm: uniq(chain.flatMap((p) => p.npm ?? []), (n) => n.name),
		checks: uniq(chain.flatMap((p) => p.checks ?? []), (c) => c),
	};
}

/** pip's options for a system-wide install under /usr/local, by distro. Rocky 9 has pip 21.3, which refuses the two newer options. */
const PIP_NEW = "--break-system-packages --root-user-action=ignore --prefix /usr/local";
const PIP_OPTIONS: Record<string, string> = { rocky9: "--prefix /usr/local",
	// Ubuntu's Python adds "local" to any prefix itself: its default is /usr/local, and --prefix /usr/local would mean /usr/local/local.
	ubuntu2404: "--break-system-packages --root-user-action=ignore" };
/** apt for scripts: it asks nothing, restarts nothing (a reboot or a clone follows), waits for dpkg's locks (not for the lists' lock, which `update` tries once: nothing else runs apt in a build), and a package list that cannot
 *  be read is an error (by default apt-get goes on with the old list and says 0). */
const APT_ENV = "export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1", APT = "apt-get -y -o DPkg::Lock::Timeout=600";
const INSTALL: Record<Family, (pkgs: string) => string[]> = {
	rocky: (p) => [`dnf -y install ${p}`],
	arch: (p) => [`pacman -S --noconfirm --needed ${p}`],
	ubuntu: (p) => [APT_ENV, `${APT} -o APT::Update::Error-Mode=any update`, `${APT} install --no-install-recommends ${p}`],
};
/** Single-quoted for bash. Validation already keeps quotes out of every value; this is the second layer. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Unpacks a tar-tree download: `python3 -I - <archive> <destination> <top folder>…`, as root. Every entry of the archive is judged before
 *  anything is written. Refused: an absolute path or a ".." anywhere in the archive; in the wanted folders, a link that leads out of them,
 *  a file that would be written through a link, and anything but files, folders and symbolic links. Python's own "data" filter then checks again
 *  and drops owners (all becomes root's), set-id bits and write access for others; folders follow the umask (022). Nothing is run. */
export const TREE_PY = `import posixpath, sys, tarfile
src, dest, keep = sys.argv[1], sys.argv[2], sys.argv[3:]
def refuse(why, m): sys.exit(f"archive refused: {why}: {ascii(m.name)[:200]}")
with tarfile.open(src, "r:gz") as t:
    take = []
    for m in t.getmembers():
        if m.name.startswith("/") or ".." in m.name.split("/"): refuse("unsafe path", m)
        m.name = posixpath.normpath(m.name)
        if m.name.split("/")[0] not in keep: continue
        if not (m.isreg() or m.isdir() or m.issym()): refuse("neither a file, a folder nor a symbolic link", m)
        if m.issym() and (m.linkname.startswith("/") or posixpath.normpath(posixpath.join(posixpath.dirname(m.name), m.linkname)).split("/")[0] not in keep):
            refuse("link leads out of the unpacked folders", m)
        take.append(m)
    links = {m.name for m in take if m.issym()}
    for m in take:
        parts = m.name.split("/")
        if any("/".join(parts[:i]) in links for i in range(1, len(parts))): refuse("path runs through a link", m)
    lacks = [k for k in keep if not any(m.name.startswith(k + "/") for m in take)]
    if lacks: sys.exit(f"archive refused: it lacks {' '.join(lacks)}")
    t.extractall(dest, members=take, filter="data")
`;

/** The install script (run as root inside the sandbox). Every step fails the script (set -e); the last line printed
 *  is PROFILE_INSTALL_OK <profile> only when everything before it succeeded. */
export function installScript(r: Resolved, family: Family = r.family): string {
	const L = ["#!/bin/bash", "set -euo pipefail", `# sandbox profile ${r.profile} (${family}), written by sbxprofiles.ts; runs as root inside the sandbox.`,
		"export LANG=C.UTF-8", "umask 022"];
	for (const m of r.modules) L.push(`dnf -y module enable ${sq(m)}`);
	if (r.packages.length) L.push(...INSTALL[family](r.packages.map(sq).join(" ")));
	if (r.downloads.length) {
		L.push('tmp=$(mktemp -d)', 'trap \'rm -rf "$tmp"\' EXIT');
		for (const d of r.downloads) {
			const file = d.url.slice(d.url.lastIndexOf("/") + 1);
			L.push(`# ${d.name} ${d.version}: fetched, then its SHA-256 checked before it is used`,
				`curl -fsSL --proto '=https' --retry 3 -o "$tmp"/${sq(file)} ${sq(d.url)}`,
				`(cd "$tmp" && echo ${sq(`${d.sha256}  ${file}`)} | sha256sum -c --quiet -)`);
			if (d.kind === "wheel") L.push(`pip3 install --quiet --no-deps --no-index ${PIP_OPTIONS[r.distro] ?? PIP_NEW} "$tmp"/${sq(file)}`);
			else if (d.kind === "tar-tree") L.push(`python3 -I - "$tmp"/${sq(file)} /usr/local ${d.members!.map(sq).join(" ")} <<'VMH_PY'`, `${TREE_PY}VMH_PY`);
			else L.push(`tar -xzf "$tmp"/${sq(file)} -C "$tmp" ${sq(d.member!)}`, `install -m 0755 "$tmp"/${sq(d.member!)} /usr/local/bin/${sq(d.name)}`);
		}
	}
	if (r.npm.length) L.push(`npm install -g --no-fund --no-audit ${r.npm.map((n) => sq(`${n.name}@${n.version}`)).join(" ")}`);
	// The profile recorded in the sandbox itself (read by `sbx check` to know which checks to run; guest-reported).
	L.push(`printf '%s\\n' ${sq(JSON.stringify({ profile: r.profile, downloads: r.downloads.map((d) => `${d.name} ${d.version}`), npm: r.npm.map((n) => `${n.name}@${n.version}`) }))} > /etc/vmh000-sandbox-profile.json`);
	L.push(`echo PROFILE_INSTALL_OK ${r.profile}`);
	return `${L.join("\n")}\n`;
}

/** The check script (run as user ops): one line per check, then "PROFILE_CHECKS <total> <failed>". */
export function checkScript(r: Resolved): string {
	const L = ["#!/bin/bash", `# sandbox profile ${r.profile}: checks, written by sbxprofiles.ts`,
		// Ubuntu's checks run with the PATH a plain ssh command gets (\`sbx exec\`), so a tool that is not on it fails here.
		...(r.family === "ubuntu" ? [] : ["export PATH=/usr/local/bin:$PATH"]), "f=0"];
	r.checks.forEach((c, i) => L.push(`if bash -c ${sq(c)} >/dev/null 2>&1; then echo ${sq(`CHECK ${i} ok ${c}`)}; else echo ${sq(`CHECK ${i} FAIL ${c}`)}; f=$((f+1)); fi`));
	L.push(`echo "PROFILE_CHECKS ${r.checks.length} $f"`);
	return `${L.join("\n")}\n`;
}

/** Reads a check script's output. ok only with exactly ONE summary line, as the last line, whose counts match the CHECK
 *  lines seen and say nothing failed. */
export function parseChecks(text: string): { ok: boolean; total: number; failed: string[] } {
	const lines = text.split("\n").map((l) => l.trimEnd()).filter(Boolean);
	const checks = lines.filter((l) => /^CHECK \d+ (ok|FAIL) /.test(l));
	const sums = lines.filter((l) => /^PROFILE_CHECKS \d+ \d+$/.test(l));
	const failed = checks.filter((l) => / FAIL /.test(l)).map((l) => l.replace(/^CHECK \d+ FAIL /, ""));
	if (sums.length !== 1 || lines.at(-1) !== sums[0]) return { ok: false, total: checks.length, failed: failed.length ? failed : ["no single summary line at the end"] };
	const [, total, nf] = sums[0].split(" ").map(Number) as unknown as [string, number, number];
	return { ok: nf === 0 && failed.length === 0 && total === checks.length, total, failed };
}

// Command line for the zsh scripts.
if (import.meta.url === `file://${process.argv[1]}`) {
	const [cmd, profile, distro] = process.argv.slice(2);
	try {
		if (cmd === "validate") { const e = validateProfiles(JSON.parse(readFileSync(PROFILES_FILE, "utf8"))); console.log(e.length ? e.join("\n") : "PROFILES_OK"); process.exit(e.length ? 1 : 0); }
		if (cmd === "ready" && profile) { const why = distroBlocked(profile); console.log(why ?? "DISTRO_READY"); process.exit(why ? 1 : 0); }
		const pf = loadProfiles();
		if (cmd === "list") console.log(JSON.stringify(Object.fromEntries(Object.entries(pf.profiles).map(([n, p]) => [n, { inherits: p.inherits ?? null, description: p.description ?? "" }]))));
		else if (cmd === "install" && profile && distro) process.stdout.write(installScript(resolveProfile(pf, profile, distro)));
		else if (cmd === "check" && profile && distro) process.stdout.write(checkScript(resolveProfile(pf, profile, distro)));
		else { console.error("usage: node sbxprofiles.ts validate | list | ready <distro> | install <profile> <distro> | check <profile> <distro>"); process.exit(2); }
	} catch (e) { console.error(`SBXPROFILES_FAILED ${(e as Error).message}`); process.exit(1); }
}
