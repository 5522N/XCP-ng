// chat-logic.js: the transcript's pure rules (Atlas phase 2 Task 9). Import-clean: no DOM, timer or storage at import, and no
// import at all, so web-dev/units-test.mjs runs it under Node. chat.js does the DOM work with these; Tasks 10 and 11 subscribe to
// the stream through the registry below.
//
// Why the registry lives here and not in chat.js: the bundle ORDER puts activity.js and composer.js (Tasks 10 and 11) BEFORE
// chat.js, and build-mockup.mjs refuses an import of a module that comes later. So the subscribers import onEntries/onLive from
// this module (which comes early), and chat.js emits through emitEntries/emitLive. chat.js re-exports onEntries and onLive.

/** How close to the bottom (px) still counts as "at the bottom": the transcript follows new entries only there. */
export const FOLLOW_PX = 48;

/**
 * Is a scroll box at (or within FOLLOW_PX of) its bottom? Arguments are the box's scrollTop, clientHeight and scrollHeight.
 * A box whose content is shorter than itself is always at the bottom. Non-numbers (no box laid out yet) count as following,
 * so a transcript that has not been measured yet still pins to its newest entry.
 */
export function following(scrollTop, clientHeight, scrollHeight) {
	if (![scrollTop, clientHeight, scrollHeight].every((n) => typeof n === "number" && Number.isFinite(n))) return true;
	return scrollHeight - clientHeight - scrollTop <= FOLLOW_PX;
}

/** The "N new" pill's text. */
export const pillLabel = (n) => `${n} new ↓`;
/** The return point's text: where the reader was before the pill took them to the bottom. */
export const returnLabel = (id) => `↑ back to #${id}`;
/** The load-earlier button's text (the old gap hint's "before #N" kept: the reader sees where the shown entries start). */
export const earlierLabel = (before) => `load earlier entries (before #${before})`;

/**
 * Anchoring after a prepend (or a restore): the scrollTop that puts an entry back at the offset it had from the box's top.
 * `scrollTop` is the box's scrollTop now, `offsetNow` the entry's distance from the box's top now and `offsetBefore` that
 * distance before the change. Never negative (the browser would clamp it anyway).
 */
export const anchorScrollTop = (scrollTop, offsetNow, offsetBefore) => Math.max(0, scrollTop + (offsetNow - offsetBefore));

/**
 * The switcher's "new activity" dot (plan decision "Unread in the switcher"): the list gives last_active, not an entry count, so a
 * conversation has new activity when it was active AFTER this page last showed it. `shownAt` is that time in ms (the page's start
 * for a conversation this page has never shown). A missing or unreadable last_active never shows a dot.
 */
export function newActivity(lastActive, shownAt) {
	const t = Date.parse(lastActive ?? "");
	return Number.isFinite(t) && Number.isFinite(shownAt) && t > shownAt;
}

// ---- the stream's subscribers ----------------------------------------------------------------------------------------------------
// chat.js calls emitEntries with the DE-DUPLICATED entries of the open conversation's current stream only (a reconnect's replay
// sends nothing), and emitLive with each live summary of that stream. A subscriber that throws is contained: the others still run.
const entrySubs = new Set(), liveSubs = new Set();
const call = (subs, a, b) => { for (const fn of [...subs]) { try { fn(a, b); } catch { /* one broken subscriber never stops the stream */ } } };

/** Subscribe to new transcript entries: fn(conversation name, entries ascending). → a function that unsubscribes */
export function onEntries(fn) { entrySubs.add(fn); return () => entrySubs.delete(fn); }
/** Subscribe to live summaries: fn(conversation name, live { busy, partial, tools, retry?, compacting?, failure? }). → unsubscribe */
export function onLive(fn) { liveSubs.add(fn); return () => liveSubs.delete(fn); }
/** (chat.js) Tell the subscribers about new entries; an empty list is not sent. */
export function emitEntries(conv, entries) { if (entries?.length) call(entrySubs, conv, entries); }
/** (chat.js) Tell the subscribers about a live summary. */
export function emitLive(conv, live) { call(liveSubs, conv, live); }
