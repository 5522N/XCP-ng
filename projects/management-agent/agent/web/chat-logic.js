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

// ---- the activity strip's rules (Atlas phase 2 Task 10; activity.js and runtime.js use them) ---------------------------------------

/**
 * The tool rows of the activity strip, from the previous rows and a live summary. PURE: returns a new Map, `prev` is not
 * changed. The summary carries only { name, status } for each tool still in flight (ui.ts drops "done" ones) and no call id, so:
 *   - a listed tool keeps the row it had (matched by name and occurrence: the 2nd vm_exec in the list is the 2nd open vm_exec row);
 *     a new one starts at `now`. Status "sleeping" (a parked change tool) is "waiting"; "waiting" (a call parked on its child
 *     tasks) is "children"; "pending" (queued in its slot, not started yet) is "pending" (pre-004 R7: it was shown as "running");
 *     anything else is "running". A row that goes from "pending" to running starts its "since" again at `now` (it is the time it
 *     was first seen RUNNING, not queued).
 *   - a row whose tool is no longer listed (or busy is false) becomes "finished" with `ended` = now: the first time this console
 *     saw it gone. Never "done" or "ok": the summary does not say how a tool ended. A finished row keeps its first end time.
 *   - a tool that is listed again after its row finished is a NEW row (a second call), the finished one kept above it.
 * Keys are the tool name, then "name·2", "name·3"… for later rows of the same name. Nameless entries are skipped.
 * `now` is ms; durations shown from since/ended are what this console OBSERVED between live events (observed()).
 * @returns {Map<string, {name: string, status: "pending" | "running" | "waiting" | "children" | "finished", since: number, ended?: number}>}
 */
export function toolRows(prev, live, now) {
	const out = new Map();
	const old = prev instanceof Map ? [...prev.entries()] : [];
	const listed = live?.busy && Array.isArray(live.tools) ? live.tools.filter((t) => t && typeof t.name === "string" && t.name) : [];
	// Open rows per name, in order: the k-th listed call of a name takes the k-th open row of that name.
	const open = new Map();
	for (const [key, r] of old) if (r.status !== "finished") { if (!open.has(r.name)) open.set(r.name, []); open.get(r.name).push(key); }
	const taken = new Map(); // key -> the listed tool that keeps it
	const fresh = []; // listed tools with no open row
	const seen = new Map();
	for (const t of listed) {
		const k = seen.get(t.name) ?? 0; seen.set(t.name, k + 1);
		const key = open.get(t.name)?.[k];
		if (key !== undefined) taken.set(key, t); else fresh.push(t);
	}
	// pi-durable's slot status: pending | running | sleeping | waiting | done. "sleeping" is a parked change tool (it waits for the
	// owner's decision: "waiting"); "waiting" is a call parked on its child tasks (final review A3, TST-6: "children", never
	// "running" and never the approval wording); "pending" has not started (pre-004 R7: its own status, never "running"); anything
	// else is running.
	const status = (t) => (t.status === "sleeping" ? "waiting" : t.status === "waiting" ? "children" : t.status === "pending" ? "pending" : "running");
	for (const [key, r] of old) {
		if (r.status === "finished") out.set(key, { ...r });
		else if (taken.has(key)) { const st = status(taken.get(key)); out.set(key, { name: r.name, status: st, since: r.status === "pending" && st !== "pending" ? now : r.since }); }
		else out.set(key, { name: r.name, status: "finished", since: r.since, ended: now });
	}
	for (const t of fresh) {
		let key = t.name, n = 1;
		while (out.has(key)) key = `${t.name}·${++n}`;
		out.set(key, { name: t.name, status: status(t), since: now });
	}
	return out;
}

/** A duration this console observed (ms), labelled so: "observed 2.4 s", "observed 1 min 15 s". Never negative. */
export function observed(ms) {
	const v = Math.max(0, Number(ms) || 0);
	if (v < 60_000) return `observed ${(v / 1000).toFixed(1)} s`;
	const s = Math.round(v / 1000);
	return `observed ${Math.floor(s / 60)} min ${s % 60} s`;
}

/**
 * The ONE wording of what the agent is doing, from the newest live summary only (the strip, the dock's #run-state and the header's
 * agent chip all use it, so they never disagree): "working", "compacting", "retrying", "waiting for approval" (a parked change
 * tool) or "waiting" (a call parked on child tasks) while busy; "stopped: <reason>" after a
 * failed run; "idle". With no summary (none yet on this stream, or the stream errored) it is "unknown", and when the stream is
 * down (`stream` "reconnecting" or "offline") it says so: the last state seen is NOT repeated, since the run may have moved on.
 * Control characters in a reason become spaces (one line).
 */
export function agentWord(live, stream) {
	if (!live || typeof live !== "object") return stream === "reconnecting" || stream === "offline" ? `unknown (stream ${stream})` : "unknown";
	if (live.busy) {
		if (live.compacting) return "compacting";
		if (live.retry) return "retrying";
		// Final review A3 (PAR-1, spec §4.1): a parked change tool ("sleeping") means the agent waits for the owner; a call parked
		// on its child tasks ("waiting") is a wait of the agent's own.
		const tools = Array.isArray(live.tools) ? live.tools : [];
		if (tools.some((t) => t?.status === "sleeping")) return "waiting for approval";
		if (tools.some((t) => t?.status === "waiting")) return "waiting";
		return "working";
	}
	if (live.failure) return `stopped: ${String(live.failure).replace(/[\u0000-\u001f\u007f]/g, " ")}`;
	return "idle";
}

/**
 * Is the agent's state consequential for the header (final review A3, ruling FR-A3)? Everything but "idle": busy (working,
 * compacting, retrying, waiting), stopped by a failure, or unknown. A consequential agent chip is never folded under +N at the
 * widths the header is laid out for; an idle one folds second, after the model.
 */
export const agentConsequential = (live) => !(live && typeof live === "object" && !live.busy && !live.failure);
