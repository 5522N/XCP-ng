// sbxprofiles-selftest.ts: sandbox profiles (phase 11, sbxprofiles.ts): validation of the tracked profiles file, the
// inheritance, and the install and check scripts made from it. Called from broker.ts --selftest; prints through its
// check(). Offline: reads the real profiles file and agent-gw-setup.sh's allow-list, writes only to a scratch folder it removes.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowListFrom, checkScript, distroBlocked, distroFamily, hostAllowed, installScript, TREE_PY, loadProfiles, parseChecks, PROFILES_FILE, resolveProfile, validateProfiles } from "./sbxprofiles.ts";

type Check = (name: string, ok: boolean, detail?: string) => void;

export function sbxProfilesSelftest(check: Check, scriptsDir: string): void {
	// 1. The real file loads and resolves.
	const pf = loadProfiles();
	check("sbx profiles: the tracked file loads with base, dev and harness", ["base", "dev", "harness"].every((p) => p in pf.profiles), Object.keys(pf.profiles).join(","));
	const h = resolveProfile(pf, "harness", "rocky10");
	check("sbx profiles: harness inherits dev and base (packages, downloads, npm, checks in order)",
		h.packages.includes("jq") && h.packages.includes("git") && h.downloads.some((d) => d.name === "rg") && h.npm.some((n) => n.name === "@anthropic-ai/claude-code")
		&& h.checks[0] === "python3 --version" && h.checks.at(-1) === "pi --version" && new Set(h.checks).size === h.checks.length,
		`${h.packages.length} packages, ${h.checks.length} checks`);
	check("sbx profiles: distro families", distroFamily("rocky9") === "rocky" && distroFamily("rocky10") === "rocky" && distroFamily("arch") === "arch" && distroFamily("ubuntu2404") === "ubuntu" && distroFamily("ubuntu") === null && distroFamily("debian") === null);
	let threw = "";
	try { resolveProfile(pf, "nope", "rocky10"); } catch (e) { threw = String((e as Error).message); }
	check("sbx profiles: an unknown profile is refused by name", /unknown profile/.test(threw), threw);

	// 1b. Every distro with every profile: only its own package names (read from the archives' public metadata, 2026-12-23), one Node
	// major version, and pip options its pip knows. Rocky 9 has no nodejs-npm (its npm is "npm", Node 22 is a module stream).
	const line = (p: string, d: string, re: RegExp) => installScript(resolveProfile(pf, p, d)).split("\n").find((l) => re.test(l)) ?? "";
	for (const p of ["base", "dev", "harness"]) {
		const dnf9 = line(p, "rocky9", /^dnf -y install/), dnf10 = line(p, "rocky10", /^dnf -y install/), mod = line(p, "rocky9", /module enable/), node = p !== "base";
		check(`sbx profiles: ${p} on Rocky 9: npm, not nodejs-npm, and Node 22 from its stream before the install`, dnf9 !== "" && !dnf9.includes("nodejs-npm") && dnf9.includes("'npm'") === node && (mod === "dnf -y module enable 'nodejs:22'") === node, `${mod} / ${dnf9}`);
		check(`sbx profiles: ${p} on Rocky 10: as before, no stream`, dnf10.includes("'nodejs-npm'") === node && !dnf10.includes("'npm'") && line(p, "rocky10", /module/) === "", dnf10);
		check(`sbx profiles: ${p}: Rocky 9 and 10 differ in nothing else`, JSON.stringify(resolveProfile(pf, p, "rocky9").packages.filter((x) => x !== "npm")) === JSON.stringify(resolveProfile(pf, p, "rocky10").packages.filter((x) => x !== "nodejs-npm")));
	}
	const s9 = installScript(resolveProfile(pf, "dev", "rocky9")), at = (x: string) => s9.indexOf(x);
	check("sbx profiles: Rocky 9: the stream is enabled before the packages are installed", at("dnf -y module enable") > 0 && at("dnf -y module enable") < at("dnf -y install"));
	check("sbx profiles: Rocky 9's pip 21 gets no option it does not know; the others keep theirs", !/break-system-packages|root-user-action/.test(s9) && /--prefix \/usr\/local /.test(line("dev", "rocky9", /^pip3/))
		&& ["rocky10", "arch"].every((d) => line("dev", d, /^pip3/).startsWith("pip3 install --quiet --no-deps --no-index --break-system-packages --root-user-action=ignore --prefix /usr/local ")));
	check("sbx profiles: the dev checks ask for Node 22 or newer", resolveProfile(pf, "dev", "rocky9").checks.some((c) => /^node -e .*< 22/.test(c)));

	// 1c. Ubuntu 24.04. Its archive has Node 18 only, and both harness commands need 22: Node is a pinned download there, and only there.
	for (const p of ["base", "dev", "harness"]) {
		const r = resolveProfile(pf, p, "ubuntu2404"), s = installScript(r), inst = line(p, "ubuntu2404", /apt-get .*install/), node = p !== "base";
		check(`sbx profiles: ${p} on Ubuntu: apt with noble's names, never its Node 18`, r.family === "ubuntu" && inst.includes("'jq'") && inst.includes("'build-essential'") === node && !/'(nodejs|npm)'/.test(inst) && !/\b(dnf|pacman)\b/.test(s), inst);
		check(`sbx profiles: ${p} on Ubuntu: the package lists are read first, and a list that cannot be read fails`, s.indexOf("APT::Update::Error-Mode=any update") > 0 && s.indexOf("Error-Mode=any update") < s.indexOf(inst));
		check(`sbx profiles: ${p} on Ubuntu waits for apt's lock and asks nothing`, inst.includes("DPkg::Lock::Timeout=600") && s.indexOf("DEBIAN_FRONTEND=noninteractive") < s.indexOf(inst));
		check(`sbx profiles: ${p}: Node is a download on Ubuntu alone`, r.downloads.some((d) => d.name === "node") === node && ["rocky9", "rocky10", "arch"].every((d) => !resolveProfile(pf, p, d).downloads.some((x) => x.name === "node")));
	}
	const su = installScript(resolveProfile(pf, "harness", "ubuntu2404")), tree = su.split("\n").find((l) => l.startsWith("python3 ") && l.includes(" /usr/local ")) ?? "";
	check("sbx profiles: Node's folders go under /usr/local as root's, after the hash check and before npm runs", / 'bin' 'include' 'lib' 'share' <<'VMH_PY'$/.test(tree) && !/setup/.test(tree) && su.indexOf("umask 022") < su.indexOf(tree)
		&& su.lastIndexOf("sha256sum -c", su.indexOf(tree)) > su.indexOf("node-22") && su.indexOf(tree) < su.indexOf("npm install -g"), tree);
	check("sbx profiles: Ubuntu's pip gets no --prefix (it would install to /usr/local/local/bin)", /^pip3 .*--break-system-packages/.test(line("dev", "ubuntu2404", /^pip3/)) && !/--prefix/.test(line("dev", "ubuntu2404", /^pip3/)));

	// The unpacking itself, on made-up archives ("./" before each name, as GitHub's has). A refusal must name its reason and leave nothing.
	const td = mkdtempSync(join(tmpdir(), "sbx-tree-"));
	try {
		const MAKE = `import io, sys, tarfile, json
with tarfile.open(sys.argv[1], "w:gz") as t:
    for name, kind, arg in json.loads(sys.argv[2]):
        m = tarfile.TarInfo(name); m.uid = 1001; m.uname = "runner"
        if kind == "f": d = arg.encode(); m.size = len(d); m.mode = 0o6777; t.addfile(m, io.BytesIO(d))
        else: m.type = {"d": tarfile.DIRTYPE, "l": tarfile.SYMTYPE, "h": tarfile.LNKTYPE, "c": tarfile.CHRTYPE}[kind]; m.mode = 0o700; m.linkname = arg; t.addfile(m)
`;
		const good: [string, string, string][] = [["./", "d", ""], ["./setup.sh", "f", "evil"], ["./README.md", "f", "x"], ["./bin/", "d", ""], ["./bin/node", "f", "node"], ["./lib/", "d", ""], ["./lib/cli.js", "f", "cli"], ["./bin/npm", "l", "../lib/cli.js"]];
		let n = 0;
		const unpack = (entries: [string, string, string][], keep = ["bin", "lib"]) => {
			const tgz = join(td, `a${++n}.tgz`), dest = join(td, `d${n}`);
			mkdirSync(join(dest, "bin"), { recursive: true });
			spawnSync("python3", ["-I", "-c", MAKE, tgz, JSON.stringify(entries)]);
			const p = spawnSync("bash", ["-c", 'umask 022; python3 -I - "$@" ', "x", tgz, dest, ...keep], { input: TREE_PY, encoding: "utf8" });
			return { code: p.status, err: p.stderr, dest, files: (readdirSync(dest, { recursive: true }) as string[]).sort().join(" ") };
		};
		const g = unpack(good);
		check("sbx tree: only the named folders are unpacked, links inside them work", g.code === 0 && g.files === "bin bin/node bin/npm lib lib/cli.js" && readFileSync(join(g.dest, "bin/npm"), "utf8") === "cli", `${g.code} ${g.files} ${g.err}`);
		check("sbx tree: everyone can read and run it, only its owner can write, no set-id bits", (statSync(join(g.dest, "bin/node")).mode & 0o7777) === 0o755 && (statSync(join(g.dest, "lib")).mode & 0o7777) === 0o755, (statSync(join(g.dest, "bin/node")).mode & 0o7777).toString(8));
		const refuse = (name: string, extra: [string, string, string], re: RegExp) => { const r = unpack([...good, extra]); check(`sbx tree: ${name} is refused and nothing is unpacked`, r.code !== 0 && re.test(r.err) && r.files === "bin", `${r.code} ${r.files} ${r.err.slice(-300)}`); };
		refuse("an absolute path", ["/bin/x", "f", "x"], /unsafe path/);
		refuse("a path with ..", ["./lib/../../x", "f", "x"], /unsafe path/);
		refuse("an unsafe path outside the named folders", ["../x", "f", "x"], /unsafe path/);
		refuse("a link to an absolute path", ["./bin/sh", "l", "/etc/passwd"], /link leads out/);
		refuse("a link out of the folder", ["./bin/sh", "l", "../../etc/passwd"], /link leads out/);
		refuse("a link into a folder that is not unpacked", ["./bin/s", "l", "../setup.sh"], /link leads out/);
		refuse("a file written through a link", ["./bin/npm/x", "f", "x"], /through a link/);
		refuse("a hard link", ["./bin/h", "h", "bin/node"], /neither a file/);
		refuse("a device", ["./bin/dev", "c", ""], /neither a file/);
		const miss = unpack(good, ["bin", "lib", "share"]);
		check("sbx tree: an archive without a named folder is refused", miss.code !== 0 && /lacks share/.test(miss.err) && miss.files === "bin", miss.err.slice(-200));
	} finally { rmSync(td, { recursive: true, force: true }); }
	const cs = checkScript(resolveProfile(pf, "dev", "ubuntu2404"));
	check("sbx profiles: on Ubuntu the checks run with the PATH a plain ssh command gets, node, npm and npx among them", !/export PATH/.test(cs) && ["node", "npm", "npx"].every((c) => cs.includes(`bash -c '${c} --version'`)) && /export PATH/.test(checkScript(resolveProfile(pf, "dev", "rocky10"))));

	// 1d. A distro whose archives agent-gw does not allow is refused, naming the hosts.
	const narrow = ["dl.rockylinux.org", "geo.mirror.pkgbuild.com", "github.com"];
	check("sbx profiles: Ubuntu is refused while agent-gw's allow-list lacks its archives, and only then", /archive\.ubuntu\.com, security\.ubuntu\.com/.test(distroBlocked("ubuntu2404", narrow) ?? "") && /^(?!.*archive).*security\.ubuntu\.com/.test(distroBlocked("ubuntu2404", [...narrow, "archive.ubuntu.com"]) ?? "")
		&& distroBlocked("ubuntu2404", [...narrow, "archive.ubuntu.com", "security.ubuntu.com"]) === null && ["rocky9", "rocky10", "arch"].every((d) => distroBlocked(d, narrow) === null) && /not supported/.test(distroBlocked("debian", narrow) ?? ""));

	// 2. The download hosts are on agent-gw's allow-list (a name allows its subdomains there).
	const allow = allowListFrom(readFileSync(join(scriptsDir, "agent-gw-setup.sh"), "utf8"));
	check("sbx profiles: agent-gw's allow-list read from agent-gw-setup.sh", allow.includes("github.com") && allow.includes("registry.npmjs.org"), allow.join(" "));
	check("sbx profiles: every download host is allow-listed on agent-gw", pf.download_hosts.every((x) => hostAllowed(x, allow)), pf.download_hosts.join(" "));
	check("sbx profiles: host rule (subdomains yes, look-alikes no)", hostAllowed("objects.githubusercontent.com", ["githubusercontent.com"]) && !hostAllowed("evilgithub.com", ["github.com"]) && !hostAllowed("github.com.evil.io", ["github.com"]));

	// 3. Validation refuses whatever could break out of the scripts or reach past the allow-list.
	const base = () => JSON.parse(readFileSync(PROFILES_FILE, "utf8"));
	const bad = (label: string, mutate: (j: any) => void, re: RegExp) => {
		const j = base(); mutate(j); const errs = validateProfiles(j);
		check(`sbx profiles: refused: ${label}`, errs.some((e) => re.test(e)), errs.join(" | ") || "no error");
	};
	check("sbx profiles: the tracked file has no validation errors", validateProfiles(base()).length === 0, validateProfiles(base()).join(" | "));
	bad("unknown parent", (j) => { j.profiles.dev.inherits = "ghost"; }, /inherits/);
	bad("inheritance cycle", (j) => { j.profiles.base.inherits = "harness"; }, /cycle/);
	bad("shell characters in a package", (j) => { j.profiles.dev.packages.rocky.push("git;reboot"); }, /package/);
	bad("a distro override that drops a package the profile does not have", (j) => { ((j.profiles.dev.distros ??= {}).rocky9 ??= { drop: [], add: [], modules: [] }).drop.push("nosuch"); }, /drops nosuch/);
	bad("an override for an unknown distro", (j) => { (j.profiles.dev.distros ??= {}).rocky8 = { add: ["npm"] }; }, /unknown distro rocky8/);
	bad("shell characters in an added package", (j) => { ((j.profiles.dev.distros ??= {}).rocky9 ??= { drop: [], add: [], modules: [] }).add.push("npm;reboot"); }, /package/);
	bad("shell characters in a module stream", (j) => { ((j.profiles.dev.distros ??= {}).rocky9 ??= { drop: [], add: [], modules: [] }).modules.push("nodejs:22;id"); }, /module/);
	bad("a module stream outside dnf", (j) => { (j.profiles.dev.distros ??= {}).arch = { modules: ["nodejs:22"] }; }, /module/);
	bad("download from a host not listed", (j) => { j.profiles.dev.downloads[0].url = "https://example.com/uv.whl"; }, /host/);
	bad("plain http download", (j) => { j.profiles.dev.downloads[0].url = "http://github.com/x.tar.gz"; }, /https/);
	bad("short SHA-256", (j) => { j.profiles.dev.downloads[0].sha256 = "abc"; }, /sha256/);
	bad("npm name with a space", (j) => { j.profiles.harness.npm[0].name = "claude code"; }, /npm/);
	bad("npm version range", (j) => { j.profiles.harness.npm[0].version = "^2.1.0"; }, /version/);
	bad("check with a new line", (j) => { j.profiles.dev.checks.push("true\nreboot"); }, /check/);
	bad("a mistyped key in a distro override", (j) => { (j.profiles.dev.distros ??= {}).rocky10 = { dorp: ["git"] }; }, /rocky10.*dorp/);
	bad("a distro override that is not an object", (j) => { (j.profiles.dev.distros ??= {}).rocky10 = ["git"]; }, /rocky10.*object/);
	bad("a download for an unknown family", (j) => { j.profiles.dev.downloads.find((d: any) => d.kind === "tar-tree").families = ["suse"]; }, /families/);
	bad("a tree member leaving its folder", (j) => { j.profiles.dev.downloads.find((d: any) => d.kind === "tar-tree").members = ["../etc"]; }, /members/);
	bad("a tree download without members", (j) => { delete j.profiles.dev.downloads.find((d: any) => d.kind === "tar-tree").members; }, /members/);
	bad("tar member leaving its folder", (j) => { j.profiles.dev.downloads[1].member = "../../etc/passwd"; }, /member/);
	bad("profile name with capitals", (j) => { j.profiles.Dev = j.profiles.dev; }, /profile name/);
	bad("download host not on agent-gw", (j) => { j.download_hosts.push("example.com"); j.profiles.dev.downloads[0].url = "https://example.com/uv.whl"; }, /allow-list/);

	// 4. The install script: strict bash, pinned downloads verified before use, npm by exact version, a closing marker.
	const s = installScript(h, "rocky");
	check("sbx profiles: install script is strict bash and ends with its marker",
		s.startsWith("#!/bin/bash\nset -euo pipefail") && s.trimEnd().endsWith("echo PROFILE_INSTALL_OK harness"), s.slice(0, 40));
	check("sbx profiles: install script uses dnf with every package", /dnf -y install .*'git'.*'nodejs-npm'/.test(s) && !/pacman/.test(s));
	check("sbx profiles: downloads are hashed before they are used",
		s.indexOf("sha256sum -c") > 0 && s.indexOf("sha256sum -c") < s.indexOf("pip3 install") && s.includes("54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0"));
	check("sbx profiles: npm packages installed globally at their exact versions", s.includes("npm install -g --no-fund --no-audit '@anthropic-ai/claude-code@2.1.336' '@earendil-works/pi-coding-agent@1.8.0'"));
	check("sbx profiles: arch uses pacman", /pacman -S --noconfirm --needed/.test(installScript(resolveProfile(pf, "dev", "arch"), "arch")));
	check("sbx profiles: base has no npm or download step", !/npm install|curl -fsSL/.test(installScript(resolveProfile(pf, "base", "rocky10"), "rocky")));

	// 5. The check script and its reader (guest-reported: a tooling check, never a security decision).
	const c = checkScript(h);
	check("sbx profiles: check script runs every check and ends with a summary line", c.includes("'claude --version'") && c.includes("PROFILE_CHECKS"));
	const good = parseChecks(["CHECK 0 ok python3 --version", "CHECK 1 ok jq --version", "PROFILE_CHECKS 2 0"].join("\n"));
	const failed = parseChecks(["CHECK 0 ok python3 --version", "CHECK 1 FAIL rg --version", "PROFILE_CHECKS 2 1"].join("\n"));
	const forged = parseChecks(["CHECK 0 FAIL rg --version", "PROFILE_CHECKS 1 1", "PROFILE_CHECKS 1 0"].join("\n"));
	const cut = parseChecks("CHECK 0 ok python3 --version");
	check("sbx profiles: check reader (all ok; one failed named; a second summary line refused; no summary = not ok)",
		good.ok && good.total === 2 && !failed.ok && failed.failed[0] === "rg --version" && !forged.ok && !cut.ok,
		JSON.stringify({ good, failed, forged, cut }));
}
