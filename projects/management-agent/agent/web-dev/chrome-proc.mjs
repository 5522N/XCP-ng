// chrome-proc.mjs: DEV ONLY. One way for every browser suite in web-dev/ to start headless Chrome (and any helper process,
// such as serve-dev.mjs) so that nothing outlives the suite, however it ends.
//
//   import { launchChrome, spawnTracked, cleanupNow } from "./chrome-proc.mjs";
//   const { port, udd, chrome } = await launchChrome({ tag: "richtext-page", args: ["--headless=new", "--window-size=1440,900"] });
//
// Why: a suite that died (an uncaught error, Ctrl-C, a TERM from a watchdog) used to leave its Chrome running with parent pid 1,
// and an orphaned headless Chrome stops the owner's own Chrome from opening new pages (CLAUDE.md, 2026-12-16 and 2026-12-17).
//
// How:
// - Chrome (and every spawnTracked child) is spawned DETACHED, so it leads its own process group; its renderer, GPU and
//   utility processes join that group, and one process.kill(-pid, …) reaches all of them.
// - On a normal exit (process.exit, or the event loop running dry) the "exit" handler runs. It is synchronous, so it cannot
//   wait: it SIGKILLs every group still alive and removes the temporary user-data-dirs at once. The suites close Chrome
//   themselves first (chrome.kill() and a short wait), so this is the backstop, not the usual path.
// - On SIGINT, SIGTERM or SIGHUP: SIGTERM every group, wait up to 2 s for them to go, SIGKILL whatever is left, remove the
//   user-data-dirs, then exit with 128 + the signal number (the shell's convention).
// - On an uncaught exception or an unhandled rejection: print it, then the same as a signal, exit code 1. (A rejected
//   top-level await ends the process through "exit", which the first point covers.)
// - Chrome's debugging endpoint is always on an ephemeral port (--remote-debugging-port=0, read back from DevToolsActivePort)
//   and its profile always a fresh mkdtemp folder, so two suites (or two shards, or two worktrees) never share either.
//
// Limits: a SIGKILL of the node process itself runs no handler; its Chrome is then orphaned (ppid 1) and must be killed by hand,
// by its user-data-dir (which carries the suite's tag) or by the cleanup step of CLAUDE.md. Nothing here ever signals a process
// it did not start.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const groups = new Set(); // pids of detached children (each its own process-group leader)
const dirs = new Set(); // temporary user-data-dirs to remove
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True while any process of the group `pid` still exists (signal 0 tests without signalling). */
function groupAlive(pid) { try { process.kill(-pid, 0); return true; } catch (e) { return e.code === "EPERM"; } }
function signalGroup(pid, sig) { try { process.kill(-pid, sig); } catch {} }
function removeDirs() { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} dirs.delete(d); } }

/** Synchronous backstop: SIGKILL every group still alive and remove the profiles (safe to call more than once). */
export function cleanupNow() {
	for (const pid of groups) { if (groupAlive(pid)) signalGroup(pid, "SIGKILL"); groups.delete(pid); }
	removeDirs();
}

/** Graceful path: SIGTERM every group, wait up to `graceMs` for them to end, then SIGKILL the rest; profiles removed. */
export async function cleanupGraceful(graceMs = 2000) {
	for (const pid of groups) signalGroup(pid, "SIGTERM");
	for (const t0 = Date.now(); Date.now() - t0 < graceMs && [...groups].some(groupAlive);) await sleep(50);
	cleanupNow();
}

let installed = false;
function installHandlers() {
	if (installed) return;
	installed = true;
	process.on("exit", cleanupNow);
	const SIGNO = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
	let ending = false;
	const endWith = async (code, why) => {
		if (ending) return; // a second signal during the grace period changes nothing
		ending = true;
		if (why) console.log(`STOP: ${why}; closing the browser and helper processes this run started`);
		await cleanupGraceful();
		process.exit(code);
	};
	for (const [sig, n] of Object.entries(SIGNO)) process.on(sig, () => endWith(128 + n, `received ${sig}`));
	process.on("uncaughtException", (e) => { console.log(`STOP: uncaught exception: ${String(e?.stack ?? e).replace(/\s*\n\s*/g, " | ").slice(0, 400)}`); endWith(1); });
	process.on("unhandledRejection", (e) => { console.log(`STOP: unhandled rejection: ${String(e?.stack ?? e).replace(/\s*\n\s*/g, " | ").slice(0, 400)}`); endWith(1); });
}

/**
 * Spawn a helper process (a dev server) detached in its own group and track it for cleanup.
 * @param {string} cmd  the executable
 * @param {string[]} args  its arguments
 * @param {object} opts  spawn options (detached is forced on)
 * @returns {import("node:child_process").ChildProcess} the child; its group is killed at the latest when this process ends
 */
export function spawnTracked(cmd, args, opts = {}) {
	installHandlers();
	const child = spawn(cmd, args, { ...opts, detached: true });
	if (child.pid) groups.add(child.pid);
	child.once("exit", () => { if (child.pid && !groupAlive(child.pid)) groups.delete(child.pid); });
	return child;
}

/**
 * Start headless Chrome with its own fresh profile and an ephemeral debugging port.
 * @param {{ tag: string, args?: string[], startMs?: number }} o  tag names the profile folder (`<tmpdir>/<tag>-chrome-XXXX`, so a
 *   stray process can be told apart); args are Chrome's flags (without --remote-debugging-*, --user-data-dir or the start URL);
 *   startMs bounds the wait for DevToolsActivePort (default 10 s); dir is the profile's parent folder (default the system's
 *   temporary folder).
 * @returns {Promise<{ chrome: import("node:child_process").ChildProcess, udd: string, port: number, close: () => Promise<void> }>}
 *   close() ends this Chrome's group gracefully (TERM, up to 2 s, KILL) and removes its profile.
 * @throws when Chrome does not write its port in time (the group is killed first)
 */
export async function launchChrome({ tag, args = [], startMs = 10_000, dir = tmpdir() }) {
	installHandlers();
	const udd = mkdtempSync(join(dir, `${tag}-chrome-`));
	dirs.add(udd);
	const chrome = spawnTracked(CHROME, [...args, "--remote-debugging-port=0", `--user-data-dir=${udd}`, "about:blank"], { stdio: "ignore" });
	let port = null;
	for (const t0 = Date.now(); !port && Date.now() - t0 < startMs;) {
		await sleep(50);
		const f = join(udd, "DevToolsActivePort");
		if (existsSync(f)) { const n = Number(readFileSync(f, "utf8").split("\n")[0]); if (n > 0) port = n; }
	}
	if (!port) { cleanupNow(); throw new Error("Chrome did not start (no DevToolsActivePort)"); }
	const close = async () => {
		const pid = chrome.pid;
		signalGroup(pid, "SIGTERM");
		for (const t0 = Date.now(); Date.now() - t0 < 2000 && groupAlive(pid);) await sleep(50);
		if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
		groups.delete(pid);
		try { rmSync(udd, { recursive: true, force: true }); } catch {}
		dirs.delete(udd);
	};
	return { chrome, udd, port, close };
}
