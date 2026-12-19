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
	lock: { answer: null, readAt: null, failedAt: null, why: null },
	plans: { count: null, readAt: null, failedAt: null, why: null },
};

// ---- the shapes each source accepts (Atlas Task 23, Codex 005-01) -------------------------------------------------------------------
// An answer that arrived but is not of the shape its source needs is a FAILED read, exactly as a transport failure: the last good
// answer is kept, the view says unknown, and the failure carries the reason UNREADABLE. Nothing may establish free, zero or none
// from such an answer. The shapes are what the agent's routes always send on a 2xx (verify-005-authority.md, builder question 1),
// so no legitimate answer is refused.

/** The reason word of a failed read whose answer could not be used (an unparseable body, or a body of the wrong shape). */
export const UNREADABLE = "unreadable answer";
const isObj = (a) => a !== null && typeof a === "object" && !Array.isArray(a);
/** The lock: an object with a boolean `held` (`held: true` with no holder record is legitimate; `stale` and `info` may be absent).
 *  `patch_run`, which names the holder, must be a boolean when present. */
export const lockShapeOk = (a) => isObj(a) && typeof a.held === "boolean" && (a.patch_run === undefined || typeof a.patch_run === "boolean");
/**
 * Final review 2 (D1, Codex 006-01): a list of the right kind can still hold records the console cannot draw (`[null]`, `[{}]`, one
 * bad record among good ones); taken as a good answer it replaced the last good one and then threw while the strip or the tray drew
 * it. So every MEMBER is checked for the fields the readers use before the answer counts as read; one unusable member makes the whole
 * read a failed read ("unreadable answer"): the last good answer is kept and every surface says unknown.
 * A plan (pending, recent, running): an object with a non-empty string `id` (the tray's card key and the approval link's id), a
 * string `verb` and a string `summary`; `status`, when present, a string. The producer guarantees these: the broker's Plan type
 * (broker/plans.ts `Plan`: id, verb, summary and status are required strings), served unchanged by the agent's /api/approvals
 * (src/ui.ts, which only filters the broker's list into pending, recent and running), so no genuine answer is refused.
 */
const planOk = (p) => isObj(p) && typeof p.id === "string" && p.id.length > 0 && typeof p.verb === "string" && typeof p.summary === "string" && (p.status === undefined || typeof p.status === "string");
/** A delegated window (the tray's window card, the window chip): an object with a non-empty string `id`, a string `conversation`, a
 *  list `vms` of objects each with a string `name`; `end` and `note`, when present, strings (`note` may be null). The broker's
 *  Window type (broker/delegations.ts `Window`: id, conversation, vms { name, uuid }[], end and note are required strings), served
 *  as it is by /api/delegations, always meets this. */
const windowOk = (w) => isObj(w) && typeof w.id === "string" && w.id.length > 0 && typeof w.conversation === "string" && Array.isArray(w.vms)
	&& w.vms.every((v) => isObj(v) && typeof v.name === "string") && (w.end === undefined || typeof w.end === "string") && (w.note === undefined || w.note === null || typeof w.note === "string");
const listOf = (x, ok) => Array.isArray(x) && x.every(ok);
/** The plans list: an object whose `pending` is a list; `recent` and `running`, which the tray draws, must be lists when present;
 *  every member a usable plan (D1). */
export const plansShapeOk = (a) => isObj(a) && listOf(a.pending, planOk) && (a.recent === undefined || listOf(a.recent, planOk)) && (a.running === undefined || listOf(a.running, planOk));
/** The delegated windows: a list of usable windows (D1). */
export const windowsShapeOk = (a) => listOf(a, windowOk);

/**
 * Record one lock read. ok: whether it answered; answer: the answer when ok; now: the time (ms, default Date.now()); why: the
 * reason a failure is known by (null: none; UNREADABLE for an answer that could not be used).
 * A failure keeps the last good answer (for "last good: …") and stamps failedAt, so the view says unknown, never free.
 * Task 23 (Codex 005-01): an `ok` call whose answer is not of the lock's shape (lockShapeOk) is recorded as a failure with the
 * reason UNREADABLE; before, a missing or non-object answer was turned into an explicit free.
 * @returns the new view (lockView())
 */
export function noteLock(ok, answer = null, now = Date.now(), rec = authority.lock, why = null) {
	if (ok && !lockShapeOk(answer)) { ok = false; why = UNREADABLE; }
	if (ok) { rec.answer = answer; rec.readAt = now; rec.failedAt = null; rec.why = null; }
	else { rec.failedAt = now; rec.why = why ?? null; }
	return lockView(rec);
}
/** Record one plans-list read (count: the number of pending plans when ok). Same rule as noteLock: a count that is not a whole
 *  number 0 or more is a failed read with the reason UNREADABLE (Task 23: never coerced to a known 0). */
export function notePlans(ok, count = null, now = Date.now(), rec = authority.plans, why = null) {
	if (ok && !(Number.isInteger(count) && count >= 0)) { ok = false; why = UNREADABLE; }
	if (ok) { rec.count = count; rec.readAt = now; rec.failedAt = null; rec.why = null; }
	else { rec.failedAt = now; rec.why = why ?? null; }
	return plansView(rec);
}

/** Who holds the lock, in the header's words: "patch run" for the patch run, else the holder's own text, else "held". */
const holderOf = (a) => (a?.patch_run ? "patch run" : String(a?.info?.holder ?? "held"));
/** The answer's own state and holder (no quality judgement). */
const lockFacts = (a) => (a?.held ? { state: "held", holder: holderOf(a), patchRun: Boolean(a.patch_run), rawHolder: a.info?.holder ?? null } : { state: "free", holder: null, patchRun: false, rawHolder: null });

/**
 * The lock as every reader must see it.
 * @returns {{ state: "held"|"free"|"unknown", holder: string|null, patchRun: boolean, rawHolder: string|null,
 *             readAt: number|null, failedAt: number|null, last: null | { state, holder, patchRun, rawHolder, at }, why: string|null }}
 *   holder/patchRun/rawHolder describe the CURRENT holder (held only; null/false otherwise, unknown included).
 *   last is the last good answer (also set while current, so a reader can show the read time).
 */
export function lockView(rec = authority.lock) {
	const last = rec.answer && rec.readAt !== null ? { ...lockFacts(rec.answer), at: rec.readAt } : null;
	// (why: the reason the newest failure is known by, Task 23; null while the newest read answered well)
	if (rec.failedAt !== null || !last) return { state: "unknown", holder: null, patchRun: false, rawHolder: null, readAt: rec.readAt, failedAt: rec.failedAt, last, why: rec.failedAt !== null ? rec.why ?? null : null };
	return { state: last.state, holder: last.holder, patchRun: last.patchRun, rawHolder: last.rawHolder, readAt: rec.readAt, failedAt: null, last, why: null };
}

/**
 * The plans waiting as every reader must see them.
 * @returns {{ state: "known"|"unknown", count: number|null, readAt, failedAt, last: null | { count, at }, why: string|null }}
 *   count is null while unknown (a reader must never show the last count as current).
 */
export function plansView(rec = authority.plans) {
	const last = rec.count !== null && rec.readAt !== null ? { count: rec.count, at: rec.readAt } : null;
	if (rec.failedAt !== null || !last) return { state: "unknown", count: null, readAt: rec.readAt, failedAt: rec.failedAt, last, why: rec.failedAt !== null ? rec.why ?? null : null };
	return { state: "known", count: last.count, readAt: rec.readAt, failedAt: null, last, why: null };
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
