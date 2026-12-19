// activity.js: the Agent dock's activity strip (#activity, above the composer) and the agent's run state (Atlas phase 2 Task 10;
// spec §12, review 001-02: "no provisional entry in the transcript").
//
// The transcript holds DURABLE entries only, one node per id (chat.js). What the agent is doing right now lives here, in a strip
// that is labelled as not saved and goes away with the run:
//   - "agent working · not saved yet" while the live summary says busy, with the state line for a compaction or a retried model
//     request (#act-state);
//   - the tools as rows (#act-tools) from chat-logic.js toolRows(): "running · since HH:MM:SS", "waiting …" (a parked change tool),
//     then "finished · observed 2.4 s" once the tool leaves the live list. Never "ok" or "done": the summary does not say how a
//     tool ended, and the duration is what this console saw between live events (labelled "observed");
//   - the partial answer (#act-partial) through richtext.js with the inert, streaming context (no chart hook, no chips, and no
//     "code block was not closed" note: ruling T12-b), repainted at most 4 times a second (PAINT_MS);
//   - the last durable entry (#act-saved): "last saved: agent · #<id> · HH:MM:SS". Entries carry no save time, so the time is when
//     this console received it; an entry that came in the stream's opening backlog (before its first live event) is older than
//     that, so it reads "before HH:MM:SS". When the run ends the strip shows only this line (and "stopped: <reason>" after a
//     failed run, so a failure is not silently lost).
// The strip's row is reserved in the chat grid with a fixed height (shell.css): the transcript's height never changes when a run
// starts or ends; long content scrolls inside the strip, pinned to its newest line.
//
// Agent state from live only: this module is the ONE place that tells runtime.js what the agent is doing (setAgent); runtime.js
// paints the header's agent chip AND the dock's #run-state from it with chat-logic.js agentWord() (idle, working, compacting,
// retrying, stopped: <reason>, unknown, unknown (stream reconnecting|offline)), so the two never disagree; the strip's lines say
// the same in longer words. chat.js calls renderActivity(conv, null) when the stream errors (the state is
// then unknown: the last one is NOT kept) and resetActivity(conv) when it opens a conversation.
//
// A parked change tool ("sleeping") re-reads the plans (its card may be new) and pulses the header's reviews count ONCE, on the
// change into sleeping only (moved here from chat.js; Atlas Task 5).
//
// Safety: model and tool text goes in as text (h()'s text) or through renderRich (createElement and text nodes only).
// Exports: initActivity(), renderActivity(conv, live), noteDurable(conv, entry), resetActivity(conv).

import { $, h, hooks } from "./core.js";
import { onLive, onEntries, toolRows, observed } from "./chat-logic.js";
import { plansView } from "./authority.js";
import { pulseOnce } from "./reviews.js";
import { runNow } from "./poll.js";
import { setAgent } from "./runtime.js";
import { renderRich, INERT_CTX, plainLine } from "./richtext.js";

/** The strip repaints at most once per PAINT_MS (4 renders a second); the newest live summary is always painted in the end. */
const PAINT_MS = 250;
/** At most this many tool rows are shown (the newest); older finished rows are dropped from the model past KEEP_ROWS. */
const SHOW_ROWS = 12, KEEP_ROWS = 40;
/** How many conversations keep their last saved line while another is open (as chat.js keeps views). */
const MAX_SAVED = 8;

const hhmmss = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 8);
/** One line: control characters replaced by spaces. */
const oneLine = plainLine; // (final review D6, SEC-3: bidi controls as visible escapes, as rich text shows them)

// conv: the open conversation; live: its newest live summary (null = unknown); rows: the tool rows of the current run; watching:
// a live event has arrived on this stream (entries after it are new, before it the opening backlog); down: the stream errored and
// has not sent a live event since; partialGone: a durable assistant entry landed after the shown partial (it is saved now, and the
// partial stays hidden while live events keep sending the SAME text: gonePartial, the partial received when the entry landed, or
// goneText, the entry's own text; review F1: ui.ts sends generation.message as it stands, and if pi-durable keeps the committed
// message there, the saved answer must not come back under "not saved yet"; the next live event carries the next partial);
// sleeping: a parked tool was in the last live event; lastPaint/timer: the throttle. (final review E5: a stray fragment removed.)
const A = { conv: null, live: null, rows: new Map(), watching: false, down: false, partialGone: false, gonePartial: null, goneText: null, sleeping: false, lastPaint: -Infinity, timer: 0 };
/** conv -> { id, role, kind, at, backlog }: the newest durable entry this console has seen in that conversation. */
const saved = new Map();
/** The strip's paint counter for the tests (window.__mock.activityStats): paints, and the newest paint times (performance.now()). */
const stats = { paints: 0, times: [] };

// ---- the model -----------------------------------------------------------------------------------------------------------------
/**
 * A live summary of conversation `conv` (or null: the stream errored, the state is unknown until its next live event). Updates
 * the model at once (tool rows, the agent state everywhere, the reviews pulse) and paints the strip at most 4 times a second.
 * A summary of a conversation that is not the open one is ignored.
 */
export function renderActivity(conv, live) {
	if (conv !== A.conv) return;
	if (!live || typeof live !== "object") {
		// (sleeping is kept: a reconnect that finds the same parked tool must not pulse the reviews count again; only opening a
		// conversation clears it. watching goes: entries in the reconnect's backlog are older than their arrival, "before HH:MM:SS".)
		A.live = null; A.down = true; A.rows = new Map(); A.watching = false;
		setAgent(null); schedule();
		return;
	}
	const now = Date.now();
	if (live.busy && !A.live?.busy) A.rows = new Map(); // a new run starts with no rows
	A.rows = trim(toolRows(A.rows, live, now));
	// The saved answer stays hidden until a partial that differs from it arrives (the next model message), or the run ends.
	const p = typeof live.partial === "string" ? live.partial : "";
	if (A.partialGone && (!live.busy || (p !== "" && p !== A.gonePartial && p !== A.goneText))) Object.assign(A, { partialGone: false, gonePartial: null, goneText: null });
	A.live = live; A.down = false; A.watching = true;
	setAgent(live);
	// A parked change tool: on the change INTO sleeping only, re-read the plans through the scheduler's "approvals" job (final
	// review D7, ST-4: counted, never while the page is hidden, never stacked on a read in flight; the job's 10 s period covers
	// the rest of the wait) and pulse the reviews count once.
	const sleeping = !!live.busy && (Array.isArray(live.tools) ? live.tools : []).some((t) => t?.status === "sleeping");
	if (sleeping && !A.sleeping) { runNow("approvals"); pulseOnce(); }
	A.sleeping = sleeping;
	schedule();
}
/** Keep at most KEEP_ROWS rows: the oldest finished ones go first (open rows are never dropped). */
function trim(rows) {
	if (rows.size <= KEEP_ROWS) return rows;
	const out = new Map(rows);
	for (const [k, r] of rows) { if (out.size <= KEEP_ROWS) break; if (r.status === "finished") out.delete(k); }
	return out;
}

/**
 * A durable entry of conversation `conv` reached the transcript (chat.js's de-duplicated entries, through onEntries). The newest
 * becomes the strip's "last saved" line. An assistant entry is the partial now saved: the shown partial goes at once (not at the
 * next throttled paint), so nothing under "not saved yet" is in fact saved. Entries without a role (bookkeeping) are skipped.
 */
export function noteDurable(conv, entry) { // entry: { id, role, kind?, text? } (text: to recognise the saved answer if it is re-sent)
	if (conv !== A.conv || !Number.isSafeInteger(entry?.id) || !entry.role) return;
	const prev = saved.get(conv);
	if (prev && prev.id >= entry.id) return;
	saved.delete(conv); // (re-inserted: the Map's order is the least recently used first)
	saved.set(conv, { id: entry.id, role: entry.role, kind: entry.kind, at: Date.now(), backlog: !A.watching });
	while (saved.size > MAX_SAVED) saved.delete(saved.keys().next().value);
	if (entry.role === "assistant" && A.live?.busy) {
		Object.assign(A, { partialGone: true, gonePartial: typeof A.live.partial === "string" ? A.live.partial : null, goneText: typeof entry.text === "string" ? entry.text : null });
		const el = $("#act-partial"); if (el) { el.replaceChildren(); el.hidden = true; }
	}
	paintSaved();
}

/** A conversation was opened (or a new name is waited for): its run state is unknown until its stream's first live event. Its
 *  last saved line is kept (durable); tool rows, partial and the throttle start again. */
export function resetActivity(conv) {
	clearTimeout(A.timer);
	Object.assign(A, { conv, live: null, rows: new Map(), watching: false, down: false, partialGone: false, gonePartial: null, goneText: null, sleeping: false, timer: 0 });
	setAgent(null); paint();
}

// ---- painting ------------------------------------------------------------------------------------------------------------------
/** Paint now if the last paint is PAINT_MS old, else once when it is (one timer; it paints the newest state then). */
function schedule() {
	if (A.timer) return;
	const left = A.lastPaint + PAINT_MS - performance.now();
	if (left <= 0) paint();
	else A.timer = setTimeout(throttled, Math.ceil(left));
}
/** The throttle's one timer. Fix round 4: a timer can fire early measured by performance.now() (timer clamping and rounding, a
 *  fraction of a millisecond or more), and painting then let a fifth paint into one second. So the time is checked again: still
 *  under PAINT_MS since the last paint, the timer is set again for the rest (still ONE timer: A.timer); otherwise the newest state
 *  is painted, so it is always painted in the end. */
function throttled() {
	A.timer = 0;
	const left = A.lastPaint + PAINT_MS - performance.now();
	if (left > 0) { A.timer = setTimeout(throttled, Math.ceil(left)); return; }
	paint();
}

const ROLE_WORD = { assistant: "agent", user: "you", toolResult: "tool result" };
/** The "last saved" line of the open conversation. */
function paintSaved() {
	const el = $("#act-saved");
	if (!el) return;
	const s = saved.get(A.conv);
	if (!s) { el.textContent = "nothing saved yet in this view"; el.title = ""; return; }
	const who = s.kind === "pi.compaction" ? "summary" : ROLE_WORD[s.role] ?? oneLine(s.role);
	el.textContent = `last saved: ${who} · #${s.id} · ${s.backlog ? "before " : ""}${hhmmss(s.at)}`;
	el.title = s.backlog ? "loaded with the conversation's backlog: saved before this console received it at that time" : "when this console received it (entries carry no save time)";
}

/** One tool row's text: "<name> · running · since HH:MM:SS", "<name> · waiting … · since HH:MM:SS", "<name> · waiting on its
 *  sub-tasks · since HH:MM:SS", "<name> · waiting to start · since HH:MM:SS", "<name> · finished · observed 2.4 s". */
function rowText(r) {
	if (r.status === "finished") return `${r.name} · finished · ${observed(r.ended - r.since)}`;
	// (Atlas Task 19: the plans waiting from authority.js's model; while the list read is failed nothing is claimed either way)
	const pv = plansView();
	const what = r.status === "waiting" ? (pv.state === "unknown" ? (pv.failedAt !== null ? "waiting (the reviews list could not be read)" : "waiting (the reviews list not read yet)") : pv.count ? "waiting for your approval (reviews)" : "waiting (job running or approval settling)")
		: r.status === "children" ? "waiting on its sub-tasks" // (final review A3: a call parked on child tasks)
		: r.status === "pending" ? "waiting to start" : "running"; // (pre-004 R7: queued in its slot, not running yet)
	return `${r.name} · ${what} · since ${hhmmss(r.since)}`;
}

/**
 * The tool rows, updated IN PLACE (Atlas Task 15, ruling T15-b): a row keeps its element for as long as it is the same row (its
 * key from chat-logic.js toolRows, which matches tools by name and order of appearance, and its start time, so a later run's row
 * with the same key gets a new element), and a status change only changes that element's class and text. A row that was rebuilt on
 * every paint could never show shell.css's status transition. Rows that are gone are removed; new ones are inserted in order, and
 * an element already in its place is never moved (moving it would detach it and drop its transition). Text only (textContent).
 */
const rowEls = new Map(); // row key -> its element (dataset.since: the row's start time)
function paintRows(tools, rows) {
	const want = rows.map(([key, r]) => {
		let el = rowEls.get(key);
		if (!el || el.dataset.since !== String(r.since)) { el = h("div", {}); el.dataset.since = String(r.since); rowEls.set(key, el); }
		const cls = `act-tool ${r.status}`, text = rowText(r);
		if (el.className !== cls) el.className = cls;
		if (el.textContent !== text) el.textContent = text;
		return el;
	});
	const keep = new Set(want);
	for (const [key, el] of rowEls) if (!keep.has(el)) { el.remove(); rowEls.delete(key); }
	for (const n of [...tools.children]) if (!keep.has(n)) n.remove();
	let ref = tools.firstChild;
	for (const el of want) { if (el === ref) ref = ref.nextSibling; else tools.insertBefore(el, ref); }
}

/** Repaint the strip from the model (counted: stats). */
function paint() {
	A.lastPaint = performance.now();
	stats.paints++; stats.times.push(A.lastPaint); if (stats.times.length > 60) stats.times.shift();
	const strip = $("#activity");
	if (!strip) return;
	const live = A.live, busy = !!live?.busy;
	const label = $("#act-label"), state = $("#act-state"), tools = $("#act-tools"), partial = $("#act-partial"), body = $("#act-body");
	strip.classList.toggle("busy", busy);
	label.hidden = !busy;
	const lt = busy ? "agent working · not saved yet" : "";
	if (label.textContent !== lt) label.textContent = lt;
	const line = A.down ? "unknown until the stream reconnects"
		: busy && live.compacting ? `compacting the conversation (${oneLine(live.compacting)})`
		: busy && live.retry ? `model request failed, retrying: ${oneLine(live.retry)}`
		: !busy && live?.failure ? `stopped: ${oneLine(live.failure)}` : "";
	// (final review D2, A11Y-2: #act-state is role="status" and this paint runs up to 4 times a second: write its text and
	// class only when they change, so a compaction or a retry is read out once, not at every paint.)
	if (state.hidden !== !line) state.hidden = !line;
	if (state.textContent !== line) state.textContent = line;
	const sc = `act-state${!busy && live?.failure ? " bad" : ""}`;
	if (state.className !== sc) state.className = sc;
	const rows = busy ? [...A.rows.entries()].slice(-SHOW_ROWS) : [];
	paintRows(tools, rows);
	tools.hidden = !rows.length;
	const text = busy && !A.partialGone && typeof live.partial === "string" ? live.partial : "";
	if (text) {
		partial.replaceChildren(renderRich(text, INERT_CTX));
		// The caret ends the last paragraph (a block of its own would sit on a line under it).
		const last = partial.lastElementChild;
		(last?.tagName === "P" ? last : partial).append(h("span", { class: "cursor", "aria-hidden": "true" }));
	} else partial.replaceChildren();
	partial.hidden = !text;
	paintSaved();
	// Keep the newest line in view inside the strip (its own scroll box; the transcript is never touched).
	if (body && busy) body.scrollTop = body.scrollHeight;
}

// ---- the short-window disclosure (Task 22, Codex 004-05) ---------------------------------------------------------------------------
/** Under 540 px of height the strip is one line (shell.css) and #act-toggle, a button with aria-expanded, discloses the detail
 *  (tool rows, partial, last saved line) over the transcript's foot. The button is not displayed on taller windows (no tab stop),
 *  and a window that grows past the breakpoint closes it, so a later short window starts closed. Esc inside the strip closes it
 *  and puts the focus on the button. Opening scrolls the detail to its newest line, as a run's paint does. */
const SHORT_MQ = "(max-height: 540px)";
function setDetail(on, refocus = false) {
	const strip = $("#activity"), btn = $("#act-toggle");
	if (!strip || !btn) return;
	strip.classList.toggle("open", on);
	const v = on ? "true" : "false";
	if (btn.getAttribute("aria-expanded") !== v) btn.setAttribute("aria-expanded", v);
	btn.textContent = on ? "hide detail" : "detail";
	if (on) { const body = $("#act-body"); if (body) body.scrollTop = body.scrollHeight; }
	if (refocus) btn.focus({ preventScroll: true });
}
function initDetail() {
	const btn = $("#act-toggle"), strip = $("#activity");
	if (!btn || !strip) return;
	btn.addEventListener("click", () => setDetail(btn.getAttribute("aria-expanded") !== "true"));
	strip.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && strip.classList.contains("open")) { ev.preventDefault(); ev.stopPropagation(); setDetail(false, true); } });
	const mq = globalThis.matchMedia?.(SHORT_MQ);
	// (a taller window hides the button: a keyboard focus on it goes to the field, never to the page's body)
	mq?.addEventListener?.("change", () => { if (mq.matches) return; const had = document.activeElement === btn; setDetail(false); if (had) $("#prompt")?.focus({ preventScroll: true }); });
}

// ---- start ---------------------------------------------------------------------------------------------------------------------
/** Subscribe to the open conversation's stream (chat-logic.js's registry, fed by chat.js) and expose the paint counter. Once, at
 *  start (chat.js initChat, before the first conversation opens). */
export function initActivity() {
	initDetail();
	onLive((conv, live) => renderActivity(conv, live));
	onEntries((conv, entries) => { for (const e of entries) noteDurable(conv, e); });
	// Final review 2 (A2, ST-2): a parked tool's "waiting …" row reads the plans model (authority.js plansView), which changes without
	// a live event (the approvals read that its change into sleeping asked for lands later, a list read fails or recovers): repaint
	// the strip when the shared model changes ("vmh:shared", reviews.js plansChanged and runtime.js). Throttled like every paint (at
	// most 4 a second), rows updated in place; nothing to repaint while no run is on show.
	document.addEventListener("vmh:shared", () => { if (A.live?.busy) schedule(); });
	hooks.activityStats = () => ({ paints: stats.paints, times: [...stats.times] }); // the mock-up's window.__mock.activityStats
}
