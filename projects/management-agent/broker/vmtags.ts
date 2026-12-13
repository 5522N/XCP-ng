// vmtags.ts: the VM tags that decide whether the broker's watchers treat a VM as a guest at all.
//
// Roadmap 2.7 (restore proof, ruling R4): a restore-test copy is a VM restored from a backup and booted with NO network
// (its VIFs are removed before the first start, ruling R3) only to prove the backup boots. It shares its source VM's
// operating system, and so its software, but it is not a guest: the guard, the autopilot, availability history, the
// inventory, the metrics VM collector and the monthly patch run skip it, as they skip sandboxes. The restore job
// (scripts/restore-test.sh) tags the copy `restore-test` (plus no-auto-patch and maintenance) before the first start.
//
// Kept in a module of its own, with no imports, so any watcher (and its self-test) can import it without pulling in a
// larger module (never broker.ts: importing that starts a broker).

/** Tag the restore job puts on every restored copy (ruling R3). */
export const RESTORE_TEST_TAG = "restore-test";
/** Tag every harness sandbox carries (phase 11). */
export const SANDBOX_TAG = "sandbox";

/** Is this VM a restore-test copy? `tags` is the VM's tag list as XO or xe gives it; anything that is not an array of
 *  tags counts as "no tags" (so: not a copy). An exact tag match only: a tag such as "restore-test-old" is not the tag. */
export function isRestoreCopy(tags: unknown): boolean {
	return Array.isArray(tags) && tags.includes(RESTORE_TEST_TAG);
}

/** Is this VM a harness sandbox (tag `sandbox`)? Same contract as isRestoreCopy. */
export function isSandbox(tags: unknown): boolean {
	return Array.isArray(tags) && tags.includes(SANDBOX_TAG);
}

/** Roadmap 2.7 (fix round 1, review I1): ONE name rule for a restore source, so every source the broker accepts gives a copy
 *  name the lock can carry. A source name: a letter or digit first and last, then letters, digits, ".", "_", "-" and single
 *  spaces between them, at most 63 characters (restore-test.sh takes a wider set, [A-Za-z0-9 ._-]{1,64}; the broker refuses
 *  the rest at resolve with this rule's text). The copy's real name, as XO's import writes it, is
 *  "[restore test] <source> (YYYYMMDDTHHMMSSZ)". */
const SOURCE_PART = "[A-Za-z0-9](?:[A-Za-z0-9._-]| (?=[A-Za-z0-9._-])){0,62}";
export const RESTORE_SOURCE_NAME_RE = new RegExp(`^${SOURCE_PART}$`);
export const RESTORE_COPY_NAME_RE = new RegExp(`^\\[restore test\\] ${SOURCE_PART} \\(\\d{8}T\\d{6}Z\\)$`);
export const RESTORE_SOURCE_NAME_RULE = "a restore source's name must start with a letter or digit and hold only letters, digits, dots, dashes, underscores and single spaces between them, at most 63 characters (its copy's name must fit the lock's name rule)";
/** The copy name XO's import gives `source` at `stamp` (YYYYMMDDTHHMMSSZ). */
export const restoreCopyName = (source: string, stamp: string) => `[restore test] ${source} (${stamp})`;

/** A VM name an operation lock may name (owner.json "vms"; broker.ts lockTargets reads it for the guard's "legitimately busy").
 *  F18 kept this strict (exact names of a fixed shape, so a damaged record cannot exempt by an odd value). Roadmap 2.7 (Ruling E)
 *  widens it by exactly one shape: a restore-test copy's real name (RESTORE_COPY_NAME_RE, built from the same source rule).
 *  Plain names keep F18's rule (no spaces: its self-test refuses "x y"), so a source whose name has a space is not named for
 *  the guard while it is restored; the restore never writes to the source, so only its read load goes unattributed. */
export function lockVmNameOk(n: unknown): n is string {
	if (typeof n !== "string") return false;
	if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(n)) return true;
	return RESTORE_COPY_NAME_RE.test(n);
}
