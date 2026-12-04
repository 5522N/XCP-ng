// sbxprofiles-selftest.ts: sandbox profiles (phase 11, sbxprofiles.ts): validation of the tracked profiles file, the
// inheritance, and the install and check scripts made from it. Called from broker.ts --selftest; prints through its
// check(). Offline: reads the real profiles file and agent-gw-setup.sh's allow-list, writes nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { allowListFrom, checkScript, distroFamily, hostAllowed, installScript, loadProfiles, parseChecks, PROFILES_FILE, resolveProfile, validateProfiles } from "./sbxprofiles.ts";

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
	check("sbx profiles: distro families", distroFamily("rocky9") === "rocky" && distroFamily("rocky10") === "rocky" && distroFamily("arch") === "arch" && distroFamily("debian") === null);
	let threw = "";
	try { resolveProfile(pf, "nope", "rocky10"); } catch (e) { threw = String((e as Error).message); }
	check("sbx profiles: an unknown profile is refused by name", /unknown profile/.test(threw), threw);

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
	bad("download from a host not listed", (j) => { j.profiles.dev.downloads[0].url = "https://example.com/uv.whl"; }, /host/);
	bad("plain http download", (j) => { j.profiles.dev.downloads[0].url = "http://github.com/x.tar.gz"; }, /https/);
	bad("short SHA-256", (j) => { j.profiles.dev.downloads[0].sha256 = "abc"; }, /sha256/);
	bad("npm name with a space", (j) => { j.profiles.harness.npm[0].name = "claude code"; }, /npm/);
	bad("npm version range", (j) => { j.profiles.harness.npm[0].version = "^2.1.0"; }, /version/);
	bad("check with a new line", (j) => { j.profiles.dev.checks.push("true\nreboot"); }, /check/);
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
