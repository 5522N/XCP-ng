// authority.js: the console's ONE model of the broker's operation lock and of the plans waiting for the owner (Atlas Task 19;
// Codex review 004-01 and 004-02). Import-clean: no DOM, timer or storage at import, and it imports nothing, so
// web-dev/units-test.mjs checks it in Node.
//
// Why: before Task 19 the header said "lock · unknown" after a failed read while the 3D scene, which copied the last answer
// bare, still said "free" (and a first-load failure, with no answer at all, read as free too). Every reader now asks this
// module instead, and the answer carries its evidence quality:
//
//   held / free  the newest read answered well; `holder` and `patchRun` describe the holder when held.
//   unknown      the newest read failed, or no read has answered yet. `last` carries the last good answer and its time
//                ({ state: "held" | "free", holder, patchRun, at }), or null when there never was one ("never read").
//
// The plans waiting work the same way: `known` with a count, or `unknown` with the last good count and its time.
//
// Writers (the only two): runtime.js readLock() calls noteLock(); reviews.js refreshReviews() calls notePlans() for the read it
// takes (its sequence rule decides which answer is current; this module only records what it is told). Readers: the header's
// lock chip and the evidence panel (runtime.js), the reviews tray (reviews.js), the activity strip (activity.js) and the 3D
// scene's cards, labels, LEDs and control flow (scene3d.js). Nothing else reads the lock answer or the plans list raw.
//
// Times are epoch milliseconds; the word helpers take the clock formatter as an argument (default: 24-hour HH:MM in en-GB), so
// tests can use the same formatter the page does.

/** Default clock formatter: "HH:MM" (24-hour). */
export const hhmmOf = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 5);

/**
 * The records. lock.answer: the last GOOD lock answer ({ held, patch_run, info: { holder } }) or null; lock.readAt: when that
 * answer arrived (null before the first); lock.failedAt: when the newest read failed (null once a read answers well).
 * plans: the same for the plans list, keeping only the count of pending plans (the cards themselves stay in approvals.js).
 */
export const authority = {
	lock: { answer: null, readAt: null, failedAt: null },
	plans: { count: null, readAt: null, failedAt: null },
};

/**
 * Record one lock read. ok: whether it answered; answer: the answer when ok; now: the time (ms, default Date.now()).
 * A failure keeps the last good answer (for "last good: …") and stamps failedAt, so the view says unknown, never free.
 * @returns the new view (lockView())
 */
export function noteLock(ok, answer = null, now = Date.now(), rec = authority.lock) {
	if (ok) { rec.answer = answer && typeof answer === "object" ? answer : { held: false }; rec.readAt = now; rec.failedAt = null; }
	else rec.failedAt = now;
	return lockView(rec);
}
/** Record one plans-list read (count: the number of pending plans when ok). Same rule as noteLock. */
export function notePlans(ok, count = 0, now = Date.now(), rec = authority.plans) {
	if (ok) { rec.count = Number.isFinite(count) ? count : 0; rec.readAt = now; rec.failedAt = null; }
	else rec.failedAt = now;
	return plansView(rec);
}

/** Who holds the lock, in the header's words: "patch run" for the patch run, else the holder's own text, else "held". */
const holderOf = (a) => (a?.patch_run ? "patch run" : String(a?.info?.holder ?? "held"));
/** The answer's own state and holder (no quality judgement). */
const lockFacts = (a) => (a?.held ? { state: "held", holder: holderOf(a), patchRun: Boolean(a.patch_run), rawHolder: a.info?.holder ?? null } : { state: "free", holder: null, patchRun: false, rawHolder: null });

/**
 * The lock as every reader must see it.
 * @returns {{ state: "held"|"free"|"unknown", holder: string|null, patchRun: boolean, rawHolder: string|null,
 *             readAt: number|null, failedAt: number|null, last: null | { state, holder, patchRun, rawHolder, at } }}
 *   holder/patchRun/rawHolder describe the CURRENT holder (held only; null/false otherwise, unknown included).
 *   last is the last good answer (also set while current, so a reader can show the read time).
 */
export function lockView(rec = authority.lock) {
	const last = rec.answer && rec.readAt !== null ? { ...lockFacts(rec.answer), at: rec.readAt } : null;
	if (rec.failedAt !== null || !last) return { state: "unknown", holder: null, patchRun: false, rawHolder: null, readAt: rec.readAt, failedAt: rec.failedAt, last };
	return { state: last.state, holder: last.holder, patchRun: last.patchRun, rawHolder: last.rawHolder, readAt: rec.readAt, failedAt: null, last };
}

/**
 * The plans waiting as every reader must see them.
 * @returns {{ state: "known"|"unknown", count: number|null, readAt, failedAt, last: null | { count, at } }}
 *   count is null while unknown (a reader must never show the last count as current).
 */
export function plansView(rec = authority.plans) {
	const last = rec.count !== null && rec.readAt !== null ? { count: rec.count, at: rec.readAt } : null;
	if (rec.failedAt !== null || !last) return { state: "unknown", count: null, readAt: rec.readAt, failedAt: rec.failedAt, last };
	return { state: "known", count: last.count, readAt: rec.readAt, failedAt: null, last };
}

/**
 * The unknown lock in words (the scene's cards and labels, Task 19 requirement 2):
 * "unknown (last good: held by <holder>, HH:MM)", "unknown (last good: free, HH:MM)" or "unknown (never read)".
 * For a known lock: "held by <holder>" or "free".
 */
export function lockWords(v, hhmm = hhmmOf) {
	if (v.state === "held") return `held by ${v.holder}`;
	if (v.state === "free") return "free";
	if (!v.last) return "unknown (never read)";
	return `unknown (last good: ${v.last.state === "held" ? `held by ${v.last.holder}` : "free"}, ${hhmm(v.last.at)})`;
}

/**
 * The plans waiting in words: "N" when known; "unknown, last good N at HH:MM" or "unknown (never read)" (the brief gives no words
 * for "never read"; these follow the lock's).
 */
export function plansWords(v, hhmm = hhmmOf) {
	if (v.state === "known") return String(v.count);
	return v.last ? `unknown, last good ${v.last.count} at ${hhmm(v.last.at)}` : "unknown (never read)";
}

/**
 * One source of the reviews tray (Task 19 requirement 4): null when its latest read answered well; otherwise the line that
 * replaces the tray's assurance: "Could not read <label> · last good HH:MM" ("· never read" when there was no good read), with
 * the reason in brackets when one is known (a delegations 404: "windows: route not found").
 * @param s { label, readAt: number|null, failedAt: number|null, reason?: string|null }
 */
export function sourceLine(s, hhmm = hhmmOf) {
	const good = s.failedAt === null && s.readAt !== null;
	if (good) return null;
	if (s.failedAt === null) return null; // not read yet and not failed: nothing to say (the tray says nothing as if current either)
	return `Could not read ${s.label}${s.reason ? ` (${s.reason})` : ""} · ${s.readAt !== null ? `last good ${hhmm(s.readAt)}` : "never read"}`;
}
/** Whether the tray may say "Nothing waits for you": every source's latest read answered well. */
export const allGood = (sources) => sources.every((s) => s.failedAt === null && s.readAt !== null);
