// patch-lock.ts: is the monthly patch run's lock (patch.lock) really held?
//
// patch.lock is a directory that scripts/patch-monthly.sh creates for the length of a run. Until 2026-12-01 its mere
// existence counted as "a patch run is in progress": a run that was killed, or cut off by a restart of the Mac, left
// the directory behind, and the broker then refused every plan and told the guard that all VMs were busy until the
// next nightly run cleared it (the review of 2026-12-01). The run now records who holds the lock, and the lock counts
// as held only while that run lives.
//
// The rule below must stay the same as `patch_lock_held` in projects/xcpng-migration/scripts/patch-lock.sh (the zsh
// side: patch-monthly.sh and with-ops-lock.sh). Both are checked against the same cases: the broker self-test (with a
// fake process list) and the parity test described in that script's header (real processes, both languages).
//
//   - no directory                                   -> free
//   - no readable owner record (`owner`: "<pid> <pgid> <epoch>")
//       directory younger than 6 h                   -> HELD (a run between mkdir and writing its record, or an old-style lock)
//       older                                        -> free (a dead run of the old kind)
//   - the process list cannot be read                -> HELD (when in doubt, nothing else starts)
//   - the owner pid is alive AND is a patch script   -> HELD (the command is checked, so a reused pid does not hold it)
//   - a pgid is recorded and a patch script in that
//     process group is alive                         -> HELD (the parent was killed but its patch-linux/-windows child
//                                                       is still changing a VM; launchd starts the run as a group leader)
//   - otherwise                                      -> free (the directory is a leftover; the next run removes it)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Processes whose command line names one of these scripts are "the patch run". */
const PATCH_SCRIPT = /patch-(monthly|linux|windows)\.sh/;
/** A lock without an owner record is believed for this long (the old 6 h rule of patch-monthly.sh). */
const NO_OWNER_MAX_MS = 6 * 3600_000;

/** Every process as "pid pgid command" lines, or null when ps did not work. Synchronous on purpose: the callers are
 *  synchronous lock checks, and it only runs while a patch.lock directory with an owner record exists. */
export function psList(): string | null {
	try { return execFileSync("/bin/ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 }) || null; }
	catch { return null; }
}

/** True while the patch run that owns `patchLock` (a directory path) is alive; see the rule table above.
 *  `ps` is the process list source (the self-test passes a fake). Never throws, never changes the directory. */
export function patchLockHeld(patchLock: string, ps: () => string | null = psList): boolean {
	if (!existsSync(patchLock)) return false;
	let pid = 0, pgid = 0;
	try {
		const f = readFileSync(join(patchLock, "owner"), "utf8").trim().split(/\s+/);
		if (/^[1-9]\d*$/.test(f[0] ?? "")) { pid = Number(f[0]); pgid = /^[1-9]\d*$/.test(f[1] ?? "") ? Number(f[1]) : 0; }
	} catch { /* no record: handled below */ }
	if (!pid) {
		try { return Date.now() - statSync(patchLock).mtimeMs <= NO_OWNER_MAX_MS; } catch { return existsSync(patchLock); }
	}
	const out = ps();
	if (!out) return true;
	return out.split("\n").some((l) => {
		const m = l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
		return !!m && (Number(m[1]) === pid || (pgid > 0 && Number(m[2]) === pgid)) && PATCH_SCRIPT.test(m[3]);
	});
}
