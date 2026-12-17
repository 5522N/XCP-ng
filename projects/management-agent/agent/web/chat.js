// chat.js: the Agent dock's conversation: the switcher, the live stream and the transcript (Atlas phase 2 Task 9; the
// conversation and stream code moved here from app.js).
//
// The transcript (#transcript) is ONE scroll container. Its rules (spec §6, plan Task 9):
//   - It follows new entries only while the reader is at the bottom (within 48 px: chat-logic.js following()). "Following" is a
//     flag kept per conversation and updated on scroll events, so a layout change (the dock resized or hidden) never silently
//     stops a reader at the bottom from following: a ResizeObserver re-pins a following transcript and
//     puts a reader who has scrolled up back on the same first visible entry.
//   - Scrolled up, new entries leave the reader where they are and the "N new ↓" pill (#new-pill) counts them. The pill scrolls
//     to the bottom and leaves a return point (#return-point, "↑ back to #<id>") that takes the reader back to the first entry
//     they could see.
//   - Each conversation keeps its own view (its entry nodes, what it has seen, its scroll place, pill and return point) while
//     another is open, for the MAX_VIEWS most recently shown; switching back re-attaches the nodes and reconnects the stream with
//     the newest id it holds, so the place is exactly where the reader left it. An evicted conversation opens fresh at the bottom.
//   - Entries are de-duplicated by id: EventSource reconnects a transiently dropped stream with its ORIGINAL ?after=, and the
//     server replays up to 200 entries; the replay draws nothing, moves nothing and is never counted in the pill (spec Review
//     Focus 1). A stream the server CLOSED is reopened by this module with the CURRENT after, backing off 3 s doubling to 60 s.
//   - The stream's "gap" (the backlog was cut at 200) shows "load earlier" (#load-earlier, the old gap hint): it reads 100 older
//     entries at a time from GET /api/conversations/<name>/entries?before=<oldest shown> (Task 7's route) and prepends them,
//     keeping the first visible entry at the same offset. It disappears when the route says there is nothing more.
//   - One event's entries are appended as ONE DocumentFragment with at most one layout read (the pin to the bottom).
//   - Home, End, PageUp and PageDown scroll it when it has focus (handled here, never reaching the page's fleet keys).
// Every entry's text goes in as text (textContent); assistant and compaction bodies go through richtext.js renderRich (Atlas
// Task 13 replaced md() there), which builds its fixed element set with createElement and text nodes only.
//
// Ids and names in those bodies (Atlas Task 13; spec §12, review 001-01 "find, not identity"): the RichCtx made here gives
// richtext.js the CURRENT fleet's names (model.js fleet.byName) and three hooks. A plan id chip opens the reviews tray on the
// current broker record (hooks.openReview, which says "no longer pending (<status>)" for a finished plan); a memory id chip
// opens the Memory tab on that entry (hooks.openMemory, which shows a non-current entry's history). A VM name selects nothing:
// its "find <name>" button types the name into the fleet search (fleet.js searchFleet) and shows the table (Fleet, or the
// Environment view with its scene band no longer full); the selection, the ticks, the open row and the dock stay as they were.
// When the fleet model is re-read (model.js "vmh:fleet"), find buttons whose name has left the fleet are removed (the name
// stays text), in the transcript and in the views kept for other conversations; bodies drawn before the first fleet read are
// drawn again once, so the start's backlog gets its find buttons too.
//
// Chart blocks (Atlas Task 15; chartblock.js, spec §5.3 and §12 Q4): each conversation view keeps ONE chartblock scope (its six
// lazily fetched charts, its series list, its observer), made with the view and reset only when the view's nodes are thrown away
// (a gap restart, eviction). A kept view that is switched away and back keeps its scope, so a block still waiting to come into
// view draws when it does (a reset on every open would leave those blocks dead). The RichCtx gives richtext.js chart:
// richChart(scope); richtext.js calls it only for a CLOSED fence whose info string is exactly `chart` (ruling IA-1), and the
// activity strip's INERT_CTX has no chart hook. A body drawn again after the first fleet read gives its blocks' slots back first
// (releaseBlocks). A block grows in place when its data lands (ruling T9-e): a ResizeObserver on the frames keeps a reader at the
// bottom at the bottom and, for a reader scrolled up, takes a growth above the box's top edge back out of scrollTop, so the
// first visible line stays where it was.
//
// Tool calls and results (spec §5.3, Task 12's chat part, built here in Task 15): each call is a collapsed card (<details>) with
// the tool's name and its arguments as JSON cut to 120 characters; opening it shows the full arguments as highlighted JSON. A
// tool result keeps its <details> with its size, and shows highlighted JSON when opened (plain text when it is not JSON or is
// larger than richtext.js's HL_LIMIT). Highlighting happens on first open only, so a long transcript costs nothing for results
// nobody opens. A compaction summary is a folded card "earlier conversation compacted" (<details>, closed). Every <details>
// opening or closing re-measures "following" (the toggle listener below).
//
// Motion (spec §5.4, Task 15): an entry that arrives while the view is on show and already holds entries carries the class
// "enter" until its fade-and-rise (shell.css, 160 ms, opacity and transform only, so offsets and the one-read batch rule are
// untouched) has run; the backlog of a newly opened view, a re-attached view and load-earlier pages never animate.
//
// The switcher (#conv-switch over #conv-pop, Atlas Task 2) lists every conversation with its last activity, a "new activity" dot
// (last_active later than when this page last showed it; a conversation this page has never shown counts from the page's start;
// kept in memory: plan decision "Unread in the switcher") and, for the OPEN conversation only, a running dot from its live state.
// It is re-read every 30 s while the Agent pane is on show (poll job "conversations").
//
// Exports beyond the brief's initChat/openConversation/currentConversation: sendMessage(text, { conv, requestId }) (the POST only:
// composer.js, Task 11, owns the send's state, Check and Retry), readOnlyLine(name), onEntries/onLive (from chat-logic.js: Tasks 10
// and 11 import them from there), renderEntry(e). The composer (composer.js, after this module in the bundle) is told which
// conversation is open through hooks.setComposerFor.
//
// Atlas Task 10: the run in progress is NOT drawn here. Each live summary goes to the subscribers (emitLive: activity.js paints the
// activity strip and tells runtime.js the agent's state); a stream error tells activity.js the state is unknown
// (renderActivity(conv, null)), and opening a conversation resets it (resetActivity). This module keeps only the switcher's
// running dot from the live summary. Entries reach the transcript here only, once per id, and then the subscribers (activity.js's
// "last saved" line).

import { $, h, api, ApiError, openStream, hooks, ago, READ_TIMEOUT_MS } from "./core.js";
import { fleet } from "./model.js";
import { renderRich, HL_LIMIT } from "./richtext.js";
import { tokenise } from "./highlight.js";
import { chartScope, resetScope, richChart, releaseBlocks } from "./chartblock.js";
import { searchFleet } from "./fleet.js";
import { setDockMode } from "./dock.js";
import { every } from "./poll.js";
import { setStream, noteStreamEvent } from "./runtime.js";
import { initActivity, renderActivity, resetActivity } from "./activity.js";
import { following, pillLabel, returnLabel, earlierLabel, anchorScrollTop, newActivity, emitEntries, emitLive, onEntries as subEntries, onLive as subLive } from "./chat-logic.js";

/** Subscribe to the open conversation's new (de-duplicated) entries: fn(conv, entries). (Defined in chat-logic.js.) */
export const onEntries = subEntries;
/** Subscribe to the open conversation's live summaries: fn(conv, live). (Defined in chat-logic.js.) */
export const onLive = subLive;

// Storage can throw (blocked site data, some private windows): every read goes through lsGet, so the console still starts,
// without its remembered conversation.
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

/** When this page started: the "new activity" baseline of a conversation it has never shown. */
const PAGE_START = Date.now();
/** How many conversations keep their view (nodes, place) while another is open; the least recently shown goes first. */
const MAX_VIEWS = 8;
/** "load earlier" reads this many entries per click (Task 7's route clamps to 1..200). */
const EARLIER_PAGE = 100;

// st.conv: the open conversation's name. stream: its EventSource (null for a new name not yet created). newConv/newConvTries:
// the name the "new-conv" job waits for and its reads (NEW_CONV_TRIES). retryMs: the delay before a CLOSED stream is reopened.
// live: the open conversation's newest live summary (the switcher's running dot; the strip and the chips are activity.js's).
const st = { conv: lsGet("vmh-conv") ?? "ops", stream: null, newConv: null, newConvTries: 0, retryMs: 3000, live: null };

// Archiving (agent src/archive.ts, owner's request 2026-12-04): archived conversations are hidden from the main list and shown
// under a collapsed "archived · N" list; nothing is deleted. The agent archives conversations unused for 3 days (not ops, watch,
// triage); "select" lets the owner tick any rows and archive or restore them at once. A message to an archived conversation
// restores it (agent side; the list is reloaded after every send). ops never gets a tick box.
const conv = { rows: [], selecting: false, picked: new Set() };
/** name → when this page last showed it (ms); the open one is "showing" and never dotted. */
const shownAt = new Map();

/** The transcript's counters, for the tests (window.__mock.chatStats in the mock-up): batches appended, layout reads made while
 *  appending, duplicate entries dropped, and the last batch { size, reads }. */
const stats = { batches: 0, reads: 0, dups: 0, lastBatch: null };
/** Layout reads made by this module (each measurement helper counts one): addEntries reports its own share per batch. */
let layoutReads = 0;

// ---- per-conversation views ----------------------------------------------------------------------------------------------------
/**
 * A conversation's view. nodes: its entry nodes while it is NOT on show (detached); seen/lastId: the entry ids it holds; oldest:
 * the oldest id it holds (or the gap's "before"); more: older entries can be loaded; loading: a load-earlier read in flight;
 * follow: the reader is at the bottom; anchor: { id, off } the first visible entry and its offset from the box's top, when not
 * following; pill: new entries not yet seen (scrolled up); ret: the return point { id, off }; placeholder: the "new conversation"
 * hint of a name not yet created (dropped when the conversation is opened for real); usedAt: when it was last on show (eviction);
 * gen: bumped when a gap restarts the view in place (fix round 1, Minor 2), so a load-earlier read started before it is dropped;
 * charts: its chartblock scope (Task 15); rich: its RichCtx, made again when the fleet model is re-read ({ at, ctx }).
 */
const newView = (name) => ({ name, nodes: [], seen: new Set(), lastId: 0, oldest: null, more: false, loading: false, follow: true, anchor: null, pill: 0, ret: null, placeholder: false, usedAt: Date.now(), gen: 0,
	charts: chartScope({ onReplace: swapChart }), rich: null });
const views = new Map();
let cur = null; // the view on show
let T = null, EARLIER = null; // #transcript and #load-earlier (set in initChat)

/** Keep at most MAX_VIEWS views: drop the least recently shown ones (never the one on show). */
function evict() {
	if (views.size <= MAX_VIEWS) return;
	const old = [...views.values()].filter((v) => v !== cur).sort((a, b) => a.usedAt - b.usedAt);
	for (const v of old.slice(0, views.size - MAX_VIEWS)) { dropCharts(v); views.delete(v.name); }
}
/** Is the transcript laid out (the Agent pane on show)? A hidden box measures 0 and must not be read as a place. */
const laidOut = () => { layoutReads++; return T.clientHeight > 0; };

/**
 * The first entry whose bottom is below the box's top edge, with its offset from that edge: { id, off } or null. Binary search
 * over the entry nodes' offsetTop (the transcript is their offsetParent: position: relative in shell.css).
 */
function firstVisible() {
	layoutReads++;
	const list = T.querySelectorAll(":scope > [data-id]");
	const top = T.scrollTop;
	let lo = 0, hi = list.length;
	while (lo < hi) { const mid = (lo + hi) >> 1, n = list[mid]; if (n.offsetTop + n.offsetHeight > top + 1) hi = mid; else lo = mid + 1; }
	if (lo >= list.length) return null;
	const n = list[lo];
	return { id: Number(n.dataset.id), off: n.offsetTop - top };
}
/** Scroll so the entry `a.id` sits at offset `a.off` again. → false when that entry is not in the transcript. */
function toAnchor(a) {
	const n = a ? T.querySelector(`:scope > [data-id="${Number(a.id)}"]`) : null;
	if (!n) return false;
	T.scrollTop = anchorScrollTop(T.scrollTop, n.offsetTop - T.scrollTop, a.off);
	return true;
}
const toBottom = () => { layoutReads++; T.scrollTop = T.scrollHeight; };
/** Put the view's reader back: at the bottom when following, else on its anchor (at the bottom if the anchor is gone). */
function restorePlace(v) {
	if (!laidOut()) return;
	if (v.follow || !toAnchor(v.anchor)) toBottom();
}

/** Take the view on show off the transcript: remember its place, detach its nodes (the load-earlier button stays). */
function detach(v) {
	if (laidOut() && !v.follow) v.anchor = firstVisible();
	v.nodes = [...T.children].filter((n) => n !== EARLIER);
	for (const n of v.nodes) n.remove();
	v.usedAt = Date.now();
}
/**
 * Final review D5 (A11Y-8): the transcript is a polite log, so a bulk insert (a re-attached view, the opening backlog, a
 * load-earlier page) would be read out entry by entry. The log is marked aria-busy around such an insert and cleared a moment
 * later (a timer, not a frame: a hidden page runs no frames), so a screen reader skips the batch; single live entries are not.
 */
let busyTimer = 0;
function bulkBusy() {
	if (!T) return;
	T.setAttribute("aria-busy", "true");
	clearTimeout(busyTimer);
	busyTimer = setTimeout(() => T.removeAttribute("aria-busy"), 120);
}
/** (A11Y-5) Focus that was on a control which just hid goes to the transcript, never to the page's body. `had` is read BEFORE
 *  the change: a layout read in between can already have dropped the focus of a control that stopped rendering (Chrome's focus
 *  fix-up moves it to the body without an event). */
function keepFocus(el, had) { if (el && had && el.hidden) T?.focus({ preventScroll: true }); }

/** Put a view on the transcript and its reader back where they were. */
function attach(v) {
	cur = v; v.usedAt = Date.now();
	if (v.nodes.length) bulkBusy();
	const frag = document.createDocumentFragment();
	frag.append(...v.nodes); v.nodes = [];
	T.append(frag);
	paintEarlier(); paintFloats();
	restorePlace(v);
}

/** The pill and the return point of the view on show. */
function paintFloats() {
	const pill = $("#new-pill"), ret = $("#return-point");
	const put = (el, hide, text) => { if (el.hidden !== hide) el.hidden = hide; if (el.textContent !== text) el.textContent = text; };
	if (pill) put(pill, !(cur?.pill > 0), cur?.pill > 0 ? pillLabel(cur.pill) : "");
	if (ret) put(ret, !cur?.ret, cur?.ret ? returnLabel(cur.ret.id) : "");
	// (final review D6, PAR-2: scrolled up with nothing new waiting, the cue says the view has stopped following)
	const cue = $("#follow-cue"), cueOn = Boolean(cur && !cur.follow && !(cur.pill > 0));
	if (cue && cue.hidden === cueOn) cue.hidden = !cueOn;
}
/** The load-earlier button of the view on show (an error from the last read in its title). */
function paintEarlier(err) {
	if (!EARLIER) return;
	const v = cur, on = Boolean(v?.more && v.oldest !== null), had = document.activeElement === EARLIER;
	EARLIER.hidden = !on;
	// (A11Y-5: aria-disabled, never disabled, during the read: a disabled button drops the keyboard focus; loadEarlier ignores
	// a click while a read runs. When nothing older is left the button hides and its focus goes to the transcript.)
	EARLIER.disabled = false;
	EARLIER.setAttribute("aria-disabled", v?.loading ? "true" : "false");
	keepFocus(EARLIER, had);
	if (on) EARLIER.textContent = v.loading ? "loading earlier entries…" : err ? `${earlierLabel(v.oldest)}: not loaded (${err})` : earlierLabel(v.oldest);
}

// ---- ids and names (Atlas Task 13) ---------------------------------------------------------------------------------------------
/** "find <name>": type the name into the fleet search and show the table; never selects, ticks, opens or switches the dock. A
 *  name that has left the fleet since the button was drawn only says so (and the stale buttons go). */
function findName(name) {
	if (!fleet.byName.has(name)) { hooks.notify(`${name} is no longer in the fleet`); pruneFinds(); return; }
	searchFleet(name);
	if (hooks.fleetOnShow()) return;
	if (hooks.currentTab() === "environment") hooks.setSceneBand("shown"); else hooks.showTab("fleet");
}
/**
 * The RichCtx for a view's durable entries (null: one with no chart hook, for a caller with no view), made again only when the
 * fleet model was re-read (its names are those of that read). Its chart hook draws into the view's own scope, and every frame it
 * makes is watched for growth (watchChart).
 */
function richCtx(v) {
	if (v?.rich && v.rich.at === fleet.loadedAt) return v.rich.ctx;
	const ctx = { vmNames: new Set(fleet.byName.keys()), onPlan: (id) => hooks.openReview(id), onMemory: (id) => hooks.openMemory(id), onFind: findName };
	if (v) {
		const draw = richChart(v.charts);
		ctx.chart = (spec, raw) => { const n = draw(spec, raw); if (n) watchChart(n); return n; };
		v.rich = { at: fleet.loadedAt, ctx };
	}
	return ctx;
}
/** A rich body: rendered with the view's RichCtx. Drawn before the first fleet read, it keeps its source to be drawn again
 *  once the names are known (data-rich-early; reconcileNames). */
function richBody(text, ctx) {
	const body = h("div", { class: "body rich" });
	body.append(renderRich(text, ctx));
	if (!fleet.loadedAt) { body.dataset.richEarly = "1"; body.__richSrc = text; }
	return body;
}
/** Where a view's entry nodes live: the transcript for the view on show, its detached nodes for the others. */
const rootsOf = (v) => (v === cur ? [T] : v.nodes).filter(Boolean);
/** Remove the find buttons whose name is no longer in the fleet (the name's text stays). */
function pruneFinds() {
	for (const v of views.values()) for (const r of rootsOf(v)) for (const b of r.querySelectorAll(".rt-find")) if (!fleet.byName.has(b.dataset.name)) b.remove();
}
/**
 * After a fleet read: draw the bodies made before the first read again, then prune the gone names. A chart block already made in
 * such a body is REUSED by the redraw (matched by its fence's text, in order), so it keeps its slot, its state and its data and is
 * never fetched twice; a block the redraw does not reuse gives its slot back (releaseBlocks).
 */
function reconcileNames() {
	if (!fleet.loadedAt) return;
	// (final review D4, TRI-3: the redraw adds "find <name>" buttons, which can rewrap lines; with overflow-anchor off the browser
	// does not compensate, so the reader's place on show is taken before and put back after, as every other redraw here does.)
	const place = cur && laidOut() && !cur.follow && T.querySelector(":scope > [data-id] .body[data-rich-early]") ? firstVisible() : null;
	let redrew = false;
	for (const v of views.values()) for (const r of rootsOf(v)) for (const b of r.querySelectorAll(".body[data-rich-early]")) {
		if (v === cur) redrew = true;
		const src = b.__richSrc; delete b.dataset.richEarly; b.__richSrc = undefined;
		if (typeof src !== "string") continue;
		const old = new Map(); // fence text → the blocks made for it, in order
		for (const n of b.querySelectorAll("figure.chartblock, [data-chart=fallback]")) if (typeof n.__chartRaw === "string") (old.get(n.__chartRaw) ?? old.set(n.__chartRaw, []).get(n.__chartRaw)).push(n);
		const base = richCtx(v);
		const frag = renderRich(src, { ...base, chart: (spec, raw) => old.get(raw)?.shift() ?? base.chart(spec, raw) });
		releaseBlocks(b, v.charts); // (the reused blocks have moved into frag: only the others are still under b)
		for (const n of b.querySelectorAll("figure.chartblock, [data-chart=fallback]")) unwatchChart(n); // (ST-6: thrown away with b's old children)
		b.replaceChildren(frag);
	}
	pruneFinds();
	if (redrew && cur && laidOut()) { if (place) cur.anchor = place; restorePlace(cur); }
}

// ---- chart blocks growing in place (ruling T9-e) --------------------------------------------------------------------------------
/** Each chart frame's height as last seen on show (border box, px). */
const chartH = new WeakMap();
let growRO = null; // made in initChat
// The frames growRO watches (final review D7, ST-6): a WeakSet so the record never keeps a frame alive itself, and a count for
// the tests (chatStats().watched). A frame stays watched until its view's nodes are discarded (dropCharts).
const watched = new WeakSet();
let watchedN = 0;
/** Watch a chart frame's size (a frame made before initChat is never on show, so it needs no watching). */
function watchChart(n) { if (!growRO || !n || watched.has(n)) return; growRO.observe(n); watched.add(n); watchedN++; }
function unwatchChart(n) { if (!growRO || !n || !watched.has(n)) return; growRO.unobserve(n); watched.delete(n); watchedN--; }
/**
 * A view's nodes are being discarded (evicted, restarted by a gap, replaced by a new conversation of the same name): stop
 * watching its chart frames, which the ResizeObserver would otherwise keep alive with their entries and points, and give its
 * chart slots back (resetScope also disconnects its IntersectionObserver). Call BEFORE the nodes are removed or forgotten.
 */
function dropCharts(v) {
	for (const r of rootsOf(v)) for (const n of r.querySelectorAll?.("figure.chartblock, [data-chart=fallback]") ?? []) unwatchChart(n);
	resetScope(v.charts);
}
/** chartblock.js swapped a frame for its code fallback (an unknown series): watch the new node from the old one's height, so the
 *  swap itself counts as growth (or shrinkage). */
function swapChart(old, node) {
	if (!growRO) return;
	unwatchChart(old);
	if (chartH.has(old)) chartH.set(node, chartH.get(old));
	watchChart(node);
}
/** Take every chart frame's size on show as its baseline (no growth is acted on for what changed while the box was hidden). */
function resyncCharts() {
	layoutReads++;
	for (const n of T.querySelectorAll("figure.chartblock, .chartblock-fallback")) if (chartH.has(n)) chartH.set(n, n.getBoundingClientRect().height);
}
/**
 * Chart frames changed size. Only frames on show count (a detached view's or a hidden pane's report 0 and are skipped without
 * being recorded, so re-attaching them is no growth). Following: back to the bottom. Scrolled up: a frame whose top is above the
 * box's top edge pushed everything below it down by its change, so scrollTop takes that change back (the transcript has
 * overflow-anchor: none, so the browser does not); a frame lower down moves nothing on show. Then the anchor is measured again,
 * as the toggle listener does.
 */
function onChartResize(items) {
	if (!cur || !laidOut()) return;
	layoutReads++;
	const top = T.getBoundingClientRect().top;
	let shift = 0, changed = false;
	for (const it of items) {
		const n = it.target;
		if (!n.isConnected || !T.contains(n)) continue;
		const now = it.borderBoxSize?.[0]?.blockSize ?? n.offsetHeight;
		if (!now) continue;
		const before = chartH.get(n);
		chartH.set(n, now);
		if (before === undefined || Math.abs(now - before) < 0.5) continue;
		changed = true;
		if (!cur.follow && n.getBoundingClientRect().top < top) shift += now - before;
	}
	if (!changed) return;
	if (cur.follow) { toBottom(); return; }
	if (shift) T.scrollTop = Math.max(0, T.scrollTop + shift);
	cur.anchor = firstVisible();
}

// ---- tool calls and results (spec §5.3) -----------------------------------------------------------------------------------------
/** A tool call's arguments in one line, cut to 120 characters (an ellipsis takes the last). */
export const CALL_SUMMARY = 120;
function callSummary(args) {
	let s;
	try { s = JSON.stringify(args ?? {}) ?? "{}"; } catch { s = "{…}"; }
	return s.length > CALL_SUMMARY ? `${s.slice(0, CALL_SUMMARY - 1)}…` : s;
}
/** Fill a <pre> with highlighted JSON (span.hl-* text nodes, as richtext.js's code blocks) or, over HL_LIMIT, plain text. */
function fillJson(pre, text) {
	if (text.length > HL_LIMIT) { pre.textContent = text; return; }
	const frag = document.createDocumentFragment();
	for (const t of tokenise("json", text)) frag.append(t.c ? h("span", { class: `hl-${t.c}`, text: t.t }) : document.createTextNode(t.t));
	pre.replaceChildren(frag);
}
/** One tool call: a collapsed card (name and the cut arguments); opened, the full arguments as highlighted JSON (built then). */
function callCard(c) {
	const pre = h("pre", { class: "code call-args-full" });
	const d = h("details", { class: "call" },
		h("summary", {}, h("span", { class: "name", text: String(c?.name ?? "") }), " ", h("span", { class: "call-args", text: callSummary(c?.arguments) })), pre);
	d.addEventListener("toggle", () => {
		if (!d.open || pre.firstChild) return;
		let full;
		try { full = JSON.stringify(c?.arguments ?? {}, null, 2) ?? "{}"; } catch { full = "{…}"; }
		fillJson(pre, full);
	});
	return d;
}

// ---- entries -------------------------------------------------------------------------------------------------------------------
/**
 * Build one transcript entry's node, or null for bookkeeping entries (system sections, compaction markers) that are not shown.
 * Pure apart from the RichCtx it reads: no de-duplication, scroll or state. The node carries data-id = the entry id. The
 * assistant and compaction bodies are rich text (richtext.js, Atlas Task 13); everything else stays as it is.
 */
export function renderEntry(e, ctx = richCtx(null)) {
	let node = null;
	// A compaction summary (pi-durable kind "pi.compaction") is stored as a USER message that wraps the model-written summary in
	// a fixed sentence and <summary> tags. It is the agent's own text, not the owner's: shown as its own block, rendered as
	// markdown like an agent reply (richtext.js: text nodes only), without the wrapper.
	if (e.kind === "pi.compaction") {
		const body = String(e.text ?? "").replace(/^[^\n]*compacted into the following summary:\s*/, "").replace(/^\s*<summary>\s*/, "").replace(/\s*<\/summary>\s*$/, "");
		node = h("details", { class: "msg compaction" }, h("summary", { class: "label", text: `earlier conversation compacted · summary · #${e.id}` }), richBody(body, ctx));
	} else if (e.role === "user") node = h("div", { class: "msg user" }, h("span", { class: "label", text: `you · #${e.id}` }), h("div", { class: "body", text: e.text ?? "" }));
	else if (e.role === "assistant") {
		node = h("div", { class: "msg agent" }, h("span", { class: "label", text: `agent · #${e.id}` }));
		if (e.text) node.append(richBody(e.text, ctx));
		if (e.tool_calls?.length) node.append(h("div", { class: "calls" }, e.tool_calls.map(callCard)));
	} else if (e.role === "toolResult") {
		let pretty = e.text ?? "", json = false;
		try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); json = true; } catch {}
		const pre = h("pre", { class: "code", text: pretty });
		node = h("details", { class: `result${e.is_error ? " err" : ""}` }, h("summary", { text: `${e.tool}${e.is_error ? " · error" : ""} · ${(pretty.length / 1024).toFixed(1)} KB` }), pre);
		// Highlighted on first open (plain text until then, and for a result that is not JSON).
		if (json) node.addEventListener("toggle", () => { if (node.open && !pre.querySelector("span")) fillJson(pre, pretty); });
	}
	if (node) node.dataset.id = String(e.id);
	return node;
}

/** How long an arriving entry keeps its "enter" class: its fade-and-rise (160 ms) and some slack. Removed afterwards, so the node
 *  never animates again when its view is re-attached. */
const ENTER_MS = 400;
function markEnter(n) {
	n.classList.add("enter");
	const done = () => n.classList.remove("enter");
	n.addEventListener("transitionend", (ev) => { if (ev.target === n) done(); });
	setTimeout(done, ENTER_MS);
}

/**
 * One stream event's entries for view v: drop the ones it already holds (a reconnect's replay; counted in stats.dups), tell the
 * subscribers about the rest, and append their nodes as ONE fragment. Following: pin to the bottom (the one layout read).
 * Scrolled up: the pill counts the new nodes and nothing moves.
 */
function addEntries(v, list) {
	const had = v.lastId > 0; // (a fresh view's backlog, or one restarted by a gap, never animates)
	const fresh = [];
	for (const e of Array.isArray(list) ? list : []) {
		if (!Number.isSafeInteger(e?.id)) continue;
		if (v.seen.has(e.id)) { stats.dups++; continue; }
		v.seen.add(e.id); v.lastId = Math.max(v.lastId, e.id); fresh.push(e);
	}
	if (!fresh.length) return;
	if (v.oldest === null) v.oldest = fresh[0].id;
	if (v === cur) emitEntries(v.name, fresh);
	const ctx = richCtx(v);
	const nodes = fresh.map((e) => renderEntry(e, ctx)).filter(Boolean);
	if (!nodes.length) return;
	if (v !== cur) { v.nodes.push(...nodes); return; }
	if (had) for (const n of nodes) markEnter(n);
	else bulkBusy(); // (A11Y-8: the opening backlog, up to 200 entries)
	const frag = document.createDocumentFragment();
	frag.append(...nodes);
	T.append(frag);
	const r0 = layoutReads;
	if (v.follow) toBottom(); else { v.pill += nodes.length; paintFloats(); }
	const reads = layoutReads - r0;
	stats.batches++; stats.reads += reads; stats.lastBatch = { size: nodes.length, reads };
}

/**
 * The stream's "gap" (its backlog was cut at 200 entries; `before` is the first id it sends). A view that holds nothing yet
 * shows "load earlier" from there. A gap past the newest id the view holds means entries are missing in between (a reconnect
 * after more than 200 new ones): the view starts again from the backlog. Any other gap is a replay of a backlog the view
 * already holds (a transient reconnect with the original after): it changes nothing, so it never resets what "load earlier"
 * has read or brings the button back once nothing more was left.
 *
 * Why `before > lastId + 1` (fix round 1, Minor 5; reworded in final review E5): the server sends a gap whenever its backlog
 * came back with exactly 200 entries, and `before` is the id of the first of those 200. If that id is the one right after the
 * newest entry the view holds, nothing is missing; if it is further on, entries may lie between. Because pi-durable's ids rise
 * across ALL conversations, a gap past lastId + 1 can also come with nothing missing (the other ids belonged to other
 * conversations): the view then restarts anyway, which costs a rebuild, the reader's place and the load-earlier history but loses
 * no entry. The test never takes a real hole for a replay.
 */
function onGap(v, before) {
	if (!Number.isSafeInteger(before) || before < 1) return;
	if (v.lastId === 0) { v.oldest = before; v.more = true; }
	else if (before > v.lastId + 1) {
		dropCharts(v); // (ST-6: before the nodes go; it also gives the six chart slots back for the backlog)
		for (const n of (v === cur ? [...T.children].filter((x) => x !== EARLIER) : v.nodes)) n.remove();
		Object.assign(v, { nodes: [], seen: new Set(), lastId: 0, oldest: before, more: true, follow: true, anchor: null, pill: 0, ret: null, gen: v.gen + 1 });
	} else return;
	if (v === cur) { paintEarlier(); paintFloats(); }
}

/** "load earlier": read EARLIER_PAGE entries before the oldest held and prepend them, keeping the first visible entry in place.
 *  One read at a time per view; the view may be switched away meanwhile (the entries then go into its detached nodes). */
async function loadEarlier() {
	const v = cur;
	if (!v || v.loading || !v.more || v.oldest === null) return;
	const gen = v.gen;
	v.loading = true; paintEarlier();
	let j;
	try { j = await api(`/api/conversations/${encodeURIComponent(v.name)}/entries?before=${v.oldest}&limit=${EARLIER_PAGE}`); }
	catch (e) { v.loading = false; if (v === cur) paintEarlier(e.message); return; }
	v.loading = false;
	// Evicted (another object now) or restarted in place by a gap (same object, new gen) meanwhile: the page belongs to the old
	// view, and prepending it would leave a hole between it and the restarted backlog.
	if (views.get(v.name) !== v || v.gen !== gen) { if (v === cur) paintEarlier(); return; }
	const list = (Array.isArray(j?.entries) ? j.entries : []).filter((e) => Number.isSafeInteger(e?.id) && e.id < v.oldest && !v.seen.has(e.id));
	for (const e of list) v.seen.add(e.id);
	if (list.length) v.oldest = Math.min(v.oldest, ...list.map((e) => e.id));
	v.more = j?.more === true && list.length > 0;
	const ctx = richCtx(v);
	const nodes = list.sort((a, b) => a.id - b.id).map((e) => renderEntry(e, ctx)).filter(Boolean);
	if (v !== cur) { v.nodes.unshift(...nodes); return; }
	// Measure the first visible entry BEFORE any change above it (the new nodes, and the button that may now go), then put it back.
	const a = laidOut() ? firstVisible() : null;
	if (nodes.length) {
		bulkBusy(); // (A11Y-8: a page of up to 100 older entries)
		const frag = document.createDocumentFragment();
		frag.append(...nodes);
		EARLIER.after(frag);
	}
	paintEarlier();
	if (a) toAnchor(a);
}

// ---- live state ----------------------------------------------------------------------------------------------------------------
// (Atlas Task 10: the strip, the run-state tag, the agent chip and the reviews pulse are activity.js's; see the header.)
/** The switcher's running dot: on the open conversation's row only, while its live state says busy (in place: no redraw). */
function paintRunDot() {
	for (const d of document.querySelectorAll("#conv-pop .conv-run")) d.remove();
	if (!st.live?.busy) return;
	const btn = [...document.querySelectorAll("#conv-pop button.conv")].find((b) => b.dataset.conv === st.conv);
	btn?.querySelector(".conv-meta")?.prepend(runDot());
}
const runDot = () => h("span", { class: "conv-dot conv-run", title: "the agent is working in this conversation", role: "img", "aria-label": "working" });

// ---- the stream ----------------------------------------------------------------------------------------------------------------
function connect() {
	const v = cur, name = v.name;
	const es = openStream(`/api/conversations/${encodeURIComponent(name)}/stream?after=${v.lastId}`);
	st.stream = es;
	// Atlas Task 4: the runtime chips (runtime.js) follow THIS stream only, and so does the transcript: an event of a stream already
	// replaced (another conversation opened, or a closed one reopened) is ignored.
	const mine = () => st.stream === es && cur === v;
	es.addEventListener("entries", (ev) => { if (!mine()) return; noteStreamEvent(); addEntries(v, JSON.parse(ev.data)); });
	es.addEventListener("live", (ev) => {
		if (!mine()) return;
		const live = JSON.parse(ev.data);
		noteStreamEvent();
		st.live = live; paintRunDot(); emitLive(name, live); // (activity.js: the strip, #run-state and the agent chip)
	});
	es.addEventListener("gap", (ev) => { if (!mine()) return; noteStreamEvent(); onGap(v, Number(JSON.parse(ev.data)?.before)); });
	es.onopen = () => { if (st.stream !== es) return; st.retryMs = 3000; setStream("live"); };
	// EventSource reconnects a dropped stream by itself with its ORIGINAL url (entries de-duplicated by id). CLOSED means the server
	// refused the stream (401 once the session ended or after a logout in another tab, 404 for an unknown conversation), so it is
	// not reopened blindly every 3 s (E080): ask /api/status once, which sends the page to the login page on a 401, and back off
	// (3 s doubling to 60 s; reset when a stream opens), reopening with the CURRENT after. The timer reconnects only if this
	// stream is still the current one: a conversation opened in the meantime has its own.
	es.onerror = () => {
		if (st.stream !== es) return;
		// Any error: the stream is reconnecting (the browser reopens a CONNECTING one by itself; a CLOSED one is reopened below), and
		// what the agent is doing is unknown until the reopened stream's first live event (the strip and the chips say so: the last
		// state is not kept; the switcher's running dot goes too).
		setStream("reconnecting"); renderActivity(name, null);
		st.live = null; paintRunDot();
		if (es.readyState !== EventSource.CLOSED) return;
		api("/api/status").catch(() => { if (st.stream === es) setStream("offline"); });
		const wait = st.retryMs; st.retryMs = Math.min(wait * 2, 60_000);
		setTimeout(() => { if (st.stream === es && cur === v) connect(); }, wait);
	};
}

// ---- read-only conversations --------------------------------------------------------------------------------------------------
/** I3 (task 3b fix round 1): incident-* conversations belong to the automatic investigation and are read-only here; the agent
 *  refuses a message to them too (same line). The composer is disabled with that line as its placeholder. */
const INCIDENT_READ_ONLY = "incident-* conversations are read-only: they belong to the automatic investigation; ask in another conversation (for example ops)";
/** I4 (final fix wave): explain-* conversations are read-only too, for every caller (the agent refuses them with the same line,
 *  archive.ts EXPLAIN_READ_ONLY); follow-ups go through the explanation's panel. */
const EXPLAIN_READ_ONLY = "explain-* conversations are read-only: they belong to Explain this; ask a follow-up in the explanation's panel, or ask in another conversation (for example ops)";
/** The read-only line for a conversation name, or null when the owner may write to it. */
export const readOnlyLine = (name) => (name.startsWith("incident-") ? INCIDENT_READ_ONLY : name.startsWith("explain-") ? EXPLAIN_READ_ONLY : null);
// (The composer's field, draft, chips and send state for a conversation: composer.js setComposerFor, through hooks.setComposerFor.)

// ---- opening a conversation ------------------------------------------------------------------------------------------------------
/** The open conversation's name. */
export const currentConversation = () => st.conv;

/** A pick in the switcher (A11Y-5): the switcher hides with the picked button in it, so focus goes to the composer's field, as
 *  for a new conversation (the transcript when the field is not usable: a read-only conversation). */
function pickConversation(name) {
	openConversation(name);
	const p = $("#prompt");
	p?.focus({ preventScroll: true });
	if (document.activeElement !== p) T?.focus({ preventScroll: true });
}
/** Open a conversation in the Agent pane: its kept view (place, pill, return point) or a fresh one, and its stream. */
export function openConversation(name) {
	st.newConv = null; // opening any conversation ends the wait for a new one (E021)
	showSwitcher(false);
	if (cur) { detach(cur); shownAt.set(cur.name, Date.now()); }
	let v = views.get(name);
	if (v?.placeholder) { views.delete(name); v = null; } // the "new conversation" hint: the real one starts fresh
	if (!v) { v = newView(name); views.set(name, v); }
	st.conv = name; lsSet("vmh-conv", name); hooks.setComposerFor(name);
	$("#conv-title").textContent = name;
	attach(v); evict();
	shownAt.set(name, Date.now());
	st.stream?.close(); st.stream = null; st.retryMs = 3000;
	setStream("connecting"); // (final review A7, ST-8: the previous stream's "live" is never kept for this one)
	// The new stream's first live event says what the agent is doing in this conversation (a parked tool in it pulses the reviews
	// count again); until then the strip and the chips say unknown.
	resetActivity(name);
	st.live = null;
	connect();
	loadConversations().catch(() => {});
}

/** A new name: open it empty (a conversation is created by its first message) and wait for it. */
function openNewConversation(name) {
	showSwitcher(false);
	if (cur) { detach(cur); shownAt.set(cur.name, Date.now()); }
	{ const old = views.get(name); if (old) dropCharts(old); } // (ST-6: a kept view of that name is replaced)
	views.delete(name);
	const v = newView(name); v.placeholder = true; views.set(name, v);
	st.conv = name; lsSet("vmh-conv", name); hooks.setComposerFor(name);
	attach(v); evict();
	st.stream?.close();
	// Forget the closed stream and its back-off: a reconnect timer still pending for it checks st.stream, and must not open a
	// stream for this name before the first message has created it (review finding 1, E080).
	st.stream = null; st.retryMs = 3000; st.live = null;
	setStream("none"); // (A7: a new name has no stream until its first message creates the conversation)
	resetActivity(name); // (no stream yet: nothing runs in it)
	T.append(h("div", { class: "hint", text: `New conversation "${name}": it is created when you send the first message.` }));
	$("#conv-title").textContent = name; $("#prompt").focus();
	// Wait until the first message has created the conversation, then attach its stream (fix round 1, review I2: a job of the one
	// scheduler, poll.js, so it never reads while the page is hidden). Only one name is waited for, and the wait ends as soon as the
	// owner is no longer on it (another new name, or any conversation opened), so abandoned names are not polled (E021). It gives up
	// after NEW_CONV_TRIES reads (about 20 minutes); a send to the conversation arms it again (sendMessage()).
	waitForNewConversation(name);
}

/** The new-conversation wait: one read of /api/conversations every 2 s (the scheduler's 1 s clock rounds 1.5 s up) while the owner
 *  is on the new name and the page is visible, at most NEW_CONV_TRIES reads. */
const NEW_CONV_TRIES = 600;
function waitForNewConversation(name) {
	st.newConv = name; st.newConvTries = 0;
	every("new-conv", 1500, async () => {
		const want = st.newConv;
		if (!want || st.conv !== want) { st.newConv = null; return; }
		if (++st.newConvTries > NEW_CONV_TRIES) { st.newConv = null; return; }
		const map = await api("/api/conversations", { timeoutMs: READ_TIMEOUT_MS }).catch(() => ({}));
		if (Object.hasOwn(map, want) && st.conv === want && st.newConv === want) { st.newConv = null; openConversation(want); }
	}, { when: () => st.newConv !== null, defer: true });
}

/**
 * POST a message to a conversation: `conv` (default the open one) and `requestId` (the composer's, kept until the send is accepted;
 * a Retry passes the same one). Resolves with the agent's answer, rejects with its error (ApiError with the status, or the network
 * failure): the composer (composer.js) owns the send's state and shows it in the conversation it was SENT to, never in the view on
 * show (Atlas Task 11, deferred minor M4). Afterwards, either way: a conversation with no stream yet (a new name whose wait gave
 * up) is waited for again if it is still open, and an archived one is reloaded into the main list (a message restores it).
 */
export async function sendMessage(text, { conv: name = st.conv, requestId = crypto.randomUUID(), timeoutMs } = {}) {
	const line = readOnlyLine(name);
	if (line) throw new ApiError(line, 403); // read-only (I3, I4): the agent refuses it too; the composer is disabled anyway
	// (`timeoutMs`: the composer's opt-in POST limit, final review C1; none by default)
	try { return await api(`/api/conversations/${encodeURIComponent(name)}/messages`, { method: "POST", body: JSON.stringify({ text, wait_s: 0, request_id: requestId }), timeoutMs }); }
	finally {
		if (name === st.conv && !st.stream && !st.newConv) waitForNewConversation(name);
		if (conv.rows.some((r) => r.name === name && r.archived)) loadConversations().catch(() => {});
	}
}

// ---- the switcher's list -------------------------------------------------------------------------------------------------------
const lastUsed = (c) => (c.last_active ? `last used ${ago(c.last_active)}` : "last use unknown") + (c.archived ? ` · archived ${c.archived_by === "auto" ? "automatically" : "by you"} ${ago(c.archived_at)}` : "");
function convRow(c) {
	const open = c.name === st.conv;
	const fresh = !open && newActivity(c.last_active, shownAt.get(c.name) ?? PAGE_START);
	const btn = h("button", { class: `conv${open ? " active" : ""}`, "data-conv": c.name, title: lastUsed(c), onclick: () => pickConversation(c.name), "aria-current": open ? "true" : null },
		h("span", { class: "conv-name", text: c.name }),
		h("span", { class: "conv-meta" },
			open && st.live?.busy ? runDot() : null,
			fresh ? h("span", { class: "conv-dot conv-new", title: "new activity since this page last showed it", role: "img", "aria-label": "new activity" }) : null,
			h("span", { class: "conv-ago", text: c.last_active ? ago(c.last_active) : "never" }),
			h("span", { class: "n", text: `#${c.id}` })));
	const row = h("div", { class: "conv-row", "data-conv": c.name });
	if (conv.selecting && c.name !== "ops") {
		const box = h("input", { type: "checkbox", "aria-label": `select ${c.name}`, onchange: (ev) => { ev.target.checked ? conv.picked.add(c.name) : conv.picked.delete(c.name); renderConvTools(); } });
		box.checked = conv.picked.has(c.name);
		row.append(box);
	}
	row.append(btn);
	return row;
}
function renderConvTools(note) {
	const t = $("#conv-tools"), out = h("span", { class: "hint", id: "conv-out", role: "status", text: note ?? $("#conv-out")?.textContent ?? "" });
	const picked = (archived) => [...conv.picked].filter((n) => conv.rows.some((r) => r.name === n && !!r.archived === archived));
	const nOpen = picked(false).length, nArch = picked(true).length;
	t.replaceChildren(...(conv.selecting ? [
		h("button", { type: "button", class: "btn ghost", id: "conv-archive", disabled: !nOpen, onclick: () => archiveConversations("archive", picked(false)) }, `archive ${nOpen}`),
		h("button", { type: "button", class: "btn ghost", id: "conv-restore", disabled: !nArch, onclick: () => archiveConversations("restore", picked(true)) }, `restore ${nArch}`),
		h("button", { type: "button", class: "btn ghost", id: "conv-done", onclick: () => { conv.selecting = false; conv.picked.clear(); renderRail(""); } }, "done"),
	] : [h("button", { type: "button", class: "btn ghost", id: "conv-select", title: "Tick conversations to archive or restore them", onclick: () => { conv.selecting = true; renderRail(); } }, "select")]), out);
}
async function archiveConversations(action, names) {
	if (!names.length) return;
	let note;
	try {
		const j = await api("/api/conversations/archive", { method: "POST", body: JSON.stringify({ action, names }) });
		note = `${action === "archive" ? "archived" : "restored"} ${j.changed.length}`;
		names.forEach((n) => conv.picked.delete(n));
	} catch (e) { note = `not done: ${e.message}`; }
	await loadConversations(note).catch(() => {});
}
/** Re-read the conversation list (with last_active and archiving; an older agent without archiving answers the plain map). */
async function loadConversations(note) {
	let rows;
	const R = { timeoutMs: READ_TIMEOUT_MS }; // (C1/ST-5: the switcher's job never stays busy on a hung read)
	try { rows = (await api("/api/conversations/list", R)).conversations; }
	catch { rows = Object.entries(await api("/api/conversations", R)).map(([name, id]) => ({ name, id, archived: false })); } // an agent without archiving
	conv.rows = rows;
	for (const n of [...conv.picked]) if (!rows.some((r) => r.name === n)) conv.picked.delete(n);
	renderRail(note);
}
/** Draw the list from the rows last loaded (select mode and done redraw at once, without asking the agent). */
function renderRail(note) {
	const rows = conv.rows;
	const open = rows.filter((c) => !c.archived), arch = rows.filter((c) => c.archived);
	$("#conv-list").replaceChildren(...open.map(convRow));
	$("#conv-archived-list").replaceChildren(...arch.map(convRow));
	$("#conv-archived").hidden = !arch.length;
	$("#conv-archived summary").textContent = `archived · ${arch.length}`;
	renderConvTools(note);
}

// ---- the switcher popover (Atlas Task 2: the old left rail, now a popover in the Agent pane's head) ------------------------------
// A disclosure button (#conv-switch, aria-expanded) over #conv-pop. It closes when a conversation is opened, on a click outside
// it, and on Esc inside it (focus then returns to the button).
function showSwitcher(on) {
	const pop = $("#conv-pop"), btn = $("#conv-switch");
	if (!pop || pop.hidden === !on) return;
	pop.hidden = !on; btn?.setAttribute("aria-expanded", on ? "true" : "false");
	if (on) $("#conv-list button.active, #conv-list button")?.focus({ preventScroll: true });
}

/** Is the Agent pane on show (the dock shows it, alone or in split, and focus mode has not hidden the dock)? */
const agentShown = () => { const b = document.body; return (b.dataset.dock === "agent" || b.dataset.dock === "split") && !b.classList.contains("focus-workspace"); };

// ---- start ---------------------------------------------------------------------------------------------------------------------
/** Wire the transcript, the floats, the switcher and the new-conversation form; read the list and open the remembered
 *  conversation; register the switcher's 30 s job. (app.js awaits it before showing the stored view.) */
export async function initChat() {
	T = $("#transcript"); EARLIER = $("#load-earlier");
	initActivity(); // (subscribes to this module's live summaries and entries before the first conversation opens)
	// Following is a flag per conversation, set by scroll events (read once per frame at most); a hidden box (0 px) is no place.
	let frame = 0;
	// The box's height as the ResizeObserver last saw it (Task 11 fix round 1): a scroll event measured in a frame where the box has
	// since changed size (the composer grew by several lines between two frames) would read the new gap at the bottom as the reader
	// scrolling up. That frame's resize is the ResizeObserver's to handle (it runs after this callback and keeps the place), so the
	// scroll measurement is skipped.
	let boxH = -1;
	T.addEventListener("scroll", () => {
		if (frame) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			if (!cur || !laidOut() || T.clientHeight !== boxH) return;
			cur.follow = following(T.scrollTop, T.clientHeight, T.scrollHeight);
			cur.anchor = cur.follow ? null : firstVisible();
			if (cur.follow && cur.pill) cur.pill = 0;
			paintFloats(); // (the pill, and the PAR-2 cue when following changed; paintFloats writes only what changed)
		});
	}, { passive: true });
	// The box itself changed size (the dock was resized, shown again or split; the activity strip's row is fixed, so a run never
	// resizes it): keep the reader's place.
	// Fix round 1 (ruling T15-c b): when the box comes back from hidden (Z, or the dock on the Inspector), a chart that grew while it
	// was hidden must not be corrected twice: this restorePlace puts the reader back on their anchor, which already accounts for the
	// growth, so the frames' sizes are taken as they are now before onChartResize sees them (this observer was made first, so its
	// callback runs first in the same frame).
	new ResizeObserver(() => { const was = boxH; boxH = T.clientHeight; if (was <= 0 && boxH > 0) resyncCharts(); if (cur && laidOut()) restorePlace(cur); }).observe(T);
	growRO = new ResizeObserver(onChartResize); // chart blocks growing in place (Task 15, ruling T9-e)
	// Content that grows or shrinks IN PLACE fires no scroll event and does not change the box (fix round 1, Important 1): a reader
	// at the bottom who opens a tool result is no longer at the bottom, and the next entry must leave them there. A <details>
	// opening or closing (tool results, the only entries that change size after they are drawn today) fires "toggle", which does
	// not bubble: listened for in the capture phase on the transcript. The re-measure happens here, not in addEntries, so a batch
	// still costs one layout read. (Chart blocks grow in place too: onChartResize, Task 15.)
	T.addEventListener("toggle", () => {
		if (!cur || !laidOut()) return;
		layoutReads++;
		cur.follow = following(T.scrollTop, T.clientHeight, T.scrollHeight);
		cur.anchor = cur.follow ? null : firstVisible();
		if (cur.follow && cur.pill) cur.pill = 0;
		paintFloats();
	}, true);
	// (A11Y-5: the pill and the return point hide themselves when pressed; a keyboard focus on one goes to the transcript)
	$("#new-pill").addEventListener("click", (ev) => {
		if (!cur) return;
		const had = document.activeElement === ev.currentTarget;
		cur.ret = firstVisible(); cur.pill = 0; cur.follow = true; cur.anchor = null;
		toBottom(); paintFloats();
		keepFocus(ev.currentTarget, had);
	});
	$("#return-point").addEventListener("click", (ev) => {
		if (!cur?.ret) return;
		const had = document.activeElement === ev.currentTarget;
		const a = cur.ret; cur.ret = null;
		if (toAnchor(a)) { cur.follow = following(T.scrollTop, T.clientHeight, T.scrollHeight); cur.anchor = cur.follow ? null : a; }
		paintFloats();
		keepFocus(ev.currentTarget, had);
	});
	EARLIER.addEventListener("click", () => { loadEarlier(); });
	// Home, End, PageUp and PageDown scroll the transcript when it has focus (or a part of it that is not a field); they stop here,
	// so the page's handler (shell.js: Home/End are fleet keys) never sees them.
	T.addEventListener("keydown", (ev) => {
		if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.target.closest?.("input, textarea, select")) return;
		const page = Math.max(40, Math.round(T.clientHeight * 0.9));
		const to = { Home: 0, End: T.scrollHeight, PageUp: T.scrollTop - page, PageDown: T.scrollTop + page }[ev.key];
		if (to === undefined) return;
		ev.preventDefault(); ev.stopPropagation();
		T.scrollTop = Math.max(0, to);
	});

	$("#conv-switch").addEventListener("click", () => showSwitcher($("#conv-pop").hidden));
	$("#conv-pop").addEventListener("keydown", (ev) => {
		// Esc in the popover (the new-conversation field included: a typed name stays in it) closes it and never reaches the page's
		// keys, where it would clear the workspace selection.
		if (ev.key !== "Escape") return;
		ev.stopPropagation(); ev.preventDefault();
		showSwitcher(false); $("#conv-switch").focus();
	});
	document.addEventListener("pointerdown", (ev) => { if (!ev.target.closest?.("#conv-pop, #conv-switch")) showSwitcher(false); });
	$("#new-conv").addEventListener("submit", (ev) => {
		ev.preventDefault();
		const name = $("#new-conv-name").value.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) { $("#new-conv-name").setCustomValidity("lower-case letters, digits and dashes"); $("#new-conv-name").reportValidity(); return; }
		if (readOnlyLine(name)) { $("#new-conv-name").setCustomValidity(readOnlyLine(name)); $("#new-conv-name").reportValidity(); return; }
		$("#new-conv-name").value = "";
		openNewConversation(name);
	});
	$("#new-conv-name").addEventListener("input", (ev) => ev.target.setCustomValidity(""));

	// roadmap 3.6: an explanation panel's link to its explain-… conversation, the palette's conversations (Atlas Task 6) and the
	// composer: an explicit open of a conversation shows the Agent (Atlas Task 2), or it would seem to do nothing under the Inspector.
	hooks.openConversation = (name) => { setDockMode("agent"); openConversation(name); };
	hooks.conversations = () => conv.rows; // (palette.js comes before chat.js in the bundle: no import back)
	hooks.chatStats = () => ({ ...stats, watched: watchedN, lastBatch: stats.lastBatch ? { ...stats.lastBatch } : null }); // the mock-up's window.__mock.chatStats
	document.addEventListener("vmh:fleet", reconcileNames); // Atlas Task 13: find buttons follow the fleet model's reads

	await loadConversations().catch(() => {});
	// The remembered conversation, if the agent still lists it, else ops. Own names only (rows.some): "constructor" fits the name
	// pattern and is inherited by every object (E079). (Checked at start only: a later re-read never moves the open conversation,
	// so a new name still waiting for its first message keeps its composer pointed at itself.)
	// An empty list means the reads failed (the agent not answering): the remembered name is kept (fix round 1, Minor 1).
	if (conv.rows.length && !conv.rows.some((r) => r.name === st.conv)) st.conv = "ops";
	openConversation(st.conv);
	// The switcher's list: every 30 s while the Agent pane is on show (2 requests a minute; Atlas Task 4's budget).
	every("conversations", 30_000, () => loadConversations(), { when: agentShown, defer: true });
}
