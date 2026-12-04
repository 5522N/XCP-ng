// xoupdates.ts: is the Xen Orchestra VM's own software behind? (housekeeping, 2026-12-04; owner's decision "OS only,
// report XO": Debian's unattended-upgrades keeps patching the VM's operating system, and the agent REPORTS when Xen
// Orchestra or Node.js fall behind; updating them stays an owner-approved change, Touch ID each time.)
//
// Why a separate check: XO is built from source (/opt/xo/xen-orchestra, a git checkout of master, by xo-vm/xo-build.sh)
// and Node.js is the nodejs.org binary in /opt/node (linked from /usr/local/bin): neither is a Debian package, so apt,
// unattended-upgrades and the inventory's "pending updates" never see them. A reboot that Debian asks for IS already in
// the inventory (patch.reboot_needed on the xo entry), so it is not repeated here.
//
// What it does, every 6 h (first run 5 min after start), read-only:
//   1. reads three facts from the xo VM over its admin login (xoadmin, sudo -n), with the fixed script XO_READ on stdin:
//      the checkout's commit and commit date, xo-server's version (packages/xo-server/package.json), and `node --version`;
//   2. fetches, from THIS Mac, master's xo-server package.json (raw.githubusercontent.com) and nodejs.org's release index;
//   3. compares: xo_behind = installed xo-server older than master's; node_behind = installed Node older than the newest
//      LTS release (a newer major than the newest LTS counts as not behind).
// Every value that comes back (from the guest or the internet) must match a strict shape (a 40-hex commit, a date, a
// semantic version) or it is dropped: it is data, never instructions, and nothing from it is executed.
// The result is kept in <stateDir>/xo-updates.json and attached to the xo VM's entry in GET /v1/inventory as
// `xo_updates`, where the agent's inventory duty reads it.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The fixed read, run as `bash -s` through the xo VM's admin login. No "${" (template interpolation) appears in it.
 *  The checkout's files are read AS USER xo (sudo -n -u xo): an update made through the agent's gate (umask 077) leaves the
 *  files it changed readable by xo only (seen 2026-12-04 17:39: package.json mode 600, xo_server came back null). */
export const XO_READ = String.raw`export LC_ALL=C
echo "== commit"; sudo -n -u xo git -C /opt/xo/xen-orchestra log -1 --format='%H %cs' 2>/dev/null | head -1
echo "== xo_server"; sudo -n -u xo sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' /opt/xo/xen-orchestra/packages/xo-server/package.json 2>/dev/null | head -1
echo "== node"; /usr/local/bin/node --version 2>/dev/null | head -1
echo "== end"
`;
export const XO_PKG_URL = "https://raw.githubusercontent.com/vatesfr/xen-orchestra/master/packages/xo-server/package.json";
export const NODE_INDEX_URL = "https://nodejs.org/dist/index.json";
export const XO_UPDATES_EVERY_MS = 6 * 3600_000;
export const XO_UPDATES_FIRST_MS = 5 * 60_000;
/** The largest download accepted (nodejs.org's index is about 0.4 MB in 2026). */
export const FETCH_MAX_BYTES = 4 * 1024 * 1024;

const SEMVER = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,5})$/;
export type Installed = { commit: string | null; commit_date: string | null; xo_server: string | null; node: string | null };
export type Upstream = { xo_server: string | null; node_lts: string | null };
export type XoUpdates = {
	checked_at: string; status: "ok" | "failed"; detail?: string;
	installed: Installed | null; upstream: Upstream | null;
	/** true = behind, false = current, null = cannot tell (a value missing on either side). */
	xo_behind: boolean | null; node_behind: boolean | null;
};
export type RunResult = { code: number; out: string; err: string };

/** a < b for "1.2.3" / "v1.2.3"; null when either is not a plain semantic version. */
export function semverLess(a: string | null, b: string | null): boolean | null {
	const x = SEMVER.exec(String(a ?? "")), y = SEMVER.exec(String(b ?? ""));
	if (!x || !y) return null;
	for (let i = 1; i <= 3; i++) { const d = Number(x[i]) - Number(y[i]); if (d) return d < 0; }
	return false;
}
const ver = (s: unknown): string | null => { const t = String(s ?? "").trim(); return SEMVER.test(t) ? t : null; };

/** The guest's answer to XO_READ: "== <name>" sections, each value checked for its shape (anything else is null). */
export function parseXoRead(text: string): Installed {
	const sec = new Map<string, string>(); let cur = "";
	for (const line of String(text).split("\n")) {
		const m = /^== ([a-z_]+)$/.exec(line.trim());
		if (m) { cur = m[1]; sec.set(cur, ""); continue; }
		if (cur && !sec.get(cur)) sec.set(cur, line.trim());
	}
	const cm = /^([0-9a-f]{40}) (\d{4}-\d{2}-\d{2})$/.exec(sec.get("commit") ?? "");
	return { commit: cm ? cm[1] : null, commit_date: cm ? cm[2] : null, xo_server: ver(sec.get("xo_server")), node: ver(sec.get("node")) };
}
/** Master's xo-server package.json and nodejs.org's index (newest first): the versions, or null for a bad shape. */
export function parseUpstream(pkgText: string | null, indexText: string | null): Upstream {
	let xo: string | null = null, lts: string | null = null;
	try { const p = JSON.parse(String(pkgText)); xo = p && typeof p === "object" ? ver(p.version) : null; } catch { /* stays null */ }
	try {
		const idx = JSON.parse(String(indexText));
		if (Array.isArray(idx)) {
			// The newest LTS: the highest version among releases with an LTS codename (lts is false for the others).
			for (const r of idx) {
				const v = r && typeof r === "object" && r.lts !== false && r.lts !== undefined ? ver(r.version) : null;
				if (v && (lts === null || semverLess(lts, v) === true)) lts = v;
			}
		}
	} catch { /* stays null */ }
	return { xo_server: xo, node_lts: lts };
}
/** The comparison. A Node release NEWER than the newest LTS (a Current line) is not behind. */
export function compare(inst: Installed, up: Upstream): Pick<XoUpdates, "xo_behind" | "node_behind"> {
	return { xo_behind: semverLess(inst.xo_server, up.xo_server), node_behind: semverLess(inst.node, up.node_lts) };
}

export type XoUpdatesDeps = {
	stateDir: string;
	/** run XO_READ on the xo VM (stdin), or throw when there is no such VM or address */
	read: (script: string) => Promise<RunResult>;
	/** GET a URL as text, at most FETCH_MAX_BYTES, with a time limit; throws on any failure */
	fetchText: (url: string) => Promise<string>;
	now?: () => number;
	log?: (line: string) => void;
};
export function createXoUpdates(d: XoUpdatesDeps) {
	const file = join(d.stateDir, "xo-updates.json");
	const now = d.now ?? Date.now;
	let last: XoUpdates | null = null;
	try { if (existsSync(file)) last = JSON.parse(readFileSync(file, "utf8")); } catch { last = null; }
	let running = false, timer: ReturnType<typeof setTimeout> | undefined;
	const save = (r: XoUpdates) => { const t = `${file}.tmp`; writeFileSync(t, JSON.stringify(r, null, 1), { mode: 0o600 }); renameSync(t, file); };
	async function check(): Promise<XoUpdates> {
		const at = new Date(now()).toISOString();
		let r: XoUpdates;
		try {
			const rr = await d.read(XO_READ);
			if (rr.code !== 0 || !/^== end$/m.test(rr.out)) throw new Error(`the read on xo ended with exit ${rr.code}`);
			const installed = parseXoRead(rr.out);
			const [pkg, idx] = await Promise.all([d.fetchText(XO_PKG_URL).catch(() => null), d.fetchText(NODE_INDEX_URL).catch(() => null)]);
			const upstream = parseUpstream(pkg, idx);
			const missing = [installed.xo_server ? "" : "installed xo-server", installed.node ? "" : "installed Node", upstream.xo_server ? "" : "master's xo-server (GitHub)", upstream.node_lts ? "" : "the newest Node LTS (nodejs.org)"].filter(Boolean);
			r = { checked_at: at, status: "ok", installed, upstream, ...compare(installed, upstream), ...(missing.length ? { detail: `could not read: ${missing.join(", ")}` } : {}) };
		} catch (e) {
			r = { checked_at: at, status: "failed", detail: String((e as Error)?.message ?? e).replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 200), installed: null, upstream: null, xo_behind: null, node_behind: null };
		}
		last = r;
		try { save(r); } catch (e) { d.log?.(`xo-updates: could not save: ${String((e as Error)?.message ?? e).slice(0, 120)}`); }
		return r;
	}
	return {
		/** the latest result (null before the first check) */
		latest: () => last,
		/** run one check now (one at a time; a second call while one runs returns the latest result) */
		async run(): Promise<XoUpdates | null> { if (running) return last; running = true; try { return await check(); } finally { running = false; } },
		start(first = XO_UPDATES_FIRST_MS, every = XO_UPDATES_EVERY_MS) {
			const tick = () => { this.run().catch(() => undefined).finally(() => { timer = setTimeout(tick, every); timer.unref?.(); }); };
			timer = setTimeout(tick, first); timer.unref?.();
		},
		stop() { if (timer) clearTimeout(timer); },
	};
}

type Check = (name: string, ok: boolean, detail?: string) => void;
/** Self-test (no network, no guest): parsing, the version rule, the shapes refused, and one check end to end. */
export async function xoUpdatesSelftest(check: Check, tmpDir: string) {
	check("xo-updates: semverLess orders versions numerically and refuses other shapes",
		semverLess("5.214.1", "5.215.0") === true && semverLess("v26.13.1", "v26.9.0") === false && semverLess("1.2.3", "1.2.3") === false && semverLess("1.2", "1.2.3") === null && semverLess("1.2.3-rc1", "1.2.4") === null);
	const good = "== commit\n54051163e04adfb6e2090d465d697ad19940e492 2026-11-27\n== xo_server\n5.214.1\n== node\nv26.13.1\n== end\n";
	const p = parseXoRead(good);
	check("xo-updates: the guest's read is parsed", p.commit === "54051163e04adfb6e2090d465d697ad19940e492" && p.commit_date === "2026-11-27" && p.xo_server === "5.214.1" && p.node === "v26.13.1", JSON.stringify(p));
	const bad = parseXoRead("== commit\n$(rm -rf /) 2026\n== xo_server\n5.214.1; echo x\n== node\nv26\n== end\n");
	check("xo-updates: values of the wrong shape from the guest are dropped", bad.commit === null && bad.xo_server === null && bad.node === null, JSON.stringify(bad));
	const idx = JSON.stringify([{ version: "v27.1.0", lts: false }, { version: "v26.14.0", lts: "Yak" }, { version: "v24.20.0", lts: "Krypton" }, { version: "v26.13.1", lts: "Yak" }]);
	const up = parseUpstream(JSON.stringify({ name: "xo-server", version: "5.215.0" }), idx);
	check("xo-updates: master's xo-server version and the newest LTS (not the newest Current) are read", up.xo_server === "5.215.0" && up.node_lts === "v26.14.0", JSON.stringify(up));
	const junk = parseUpstream("<html>", JSON.stringify([{ version: "v99.0.0; x", lts: "Z" }]));
	check("xo-updates: a page that is not the expected JSON gives nulls", junk.xo_server === null && junk.node_lts === null, JSON.stringify(junk));
	const c1 = compare(p, up), c2 = compare({ ...p, node: "v27.1.0" }, up), c3 = compare(p, { xo_server: null, node_lts: "v26.13.1" });
	check("xo-updates: behind / current / cannot tell", c1.xo_behind === true && c1.node_behind === true && c2.node_behind === false && c3.xo_behind === null && c3.node_behind === false, JSON.stringify([c1, c2, c3]));
	let fetched: string[] = [];
	const xu = createXoUpdates({ stateDir: tmpDir, now: () => Date.parse("2026-12-04T18:00:00Z"),
		read: async (s) => ({ code: s === XO_READ ? 0 : 1, out: good, err: "" }),
		fetchText: async (u) => { fetched.push(u); return u === XO_PKG_URL ? JSON.stringify({ version: "5.214.1" }) : idx; } });
	const r = await xu.run();
	check("xo-updates: one check end to end: XO current, Node behind, kept in xo-updates.json",
		r?.status === "ok" && r.xo_behind === false && r.node_behind === true && !r.detail && fetched.length === 2 && JSON.parse(readFileSync(join(tmpDir, "xo-updates.json"), "utf8")).node_behind === true, JSON.stringify(r));
	const xf = createXoUpdates({ stateDir: tmpDir, read: async () => { throw new Error("no address\nfor xo"); }, fetchText: async () => "" });
	const rf = await xf.run();
	check("xo-updates: a failed read is status failed, one clean line, nothing judged", rf?.status === "failed" && rf.detail === "no address?for xo" && rf.xo_behind === null, JSON.stringify(rf));
	const xn = createXoUpdates({ stateDir: tmpDir, read: async () => ({ code: 0, out: good, err: "" }), fetchText: async () => { throw new Error("offline"); } });
	const rn = await xn.run();
	check("xo-updates: the internet unreachable: installed values kept, nothing judged, the gap named",
		rn?.status === "ok" && rn.installed?.xo_server === "5.214.1" && rn.xo_behind === null && rn.node_behind === null && /GitHub/.test(rn.detail ?? "") && /nodejs\.org/.test(rn.detail ?? ""), JSON.stringify(rn));
}
