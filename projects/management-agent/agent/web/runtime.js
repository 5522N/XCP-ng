// runtime.js: the header's runtime pair and status chips, the runtime evidence panel and the shared reads behind them (Atlas
// phase 1 Task 4; spec §12, review 001-07).
//
// The runtime pair (one button, #runtime-btn, which opens the evidence panel #evidence):
//   #chip-stream  the conversation stream: "stream · live", "stream · reconnecting" (from the first error until the stream opens
//                 again), "stream · offline" (closed, and the agent did not answer), "stream · connecting" (a conversation was just
//                 opened: the previous stream's "live" is never kept, final review A7) and "stream · none" (a new name: no stream
//                 until its first message). "since HH:MM" is in the chip's title and the evidence, not in the chip (final review
//                 A6, TRI-2: the short word keeps ruling FR-A3's cap of two folded chips at 1440 px while it reconnects). chat.js
//                 reports the stream's state (setStream) and every event on it (noteStreamEvent).
//   #chip-agent   the agent as the stream's "live" events say, in chat-logic.js agentWord()'s words (Atlas Task 10: the activity
//                 strip and the dock's #run-state use the same): "agent · idle", "agent · working", "agent · compacting", "agent ·
//                 retrying", "agent · waiting for approval" (a parked change tool), "agent · waiting" (a call parked on child
//                 tasks), "agent · stopped: <reason>" (the reason shortened, whole in the title and the evidence); "agent ·
//                 unknown" until a live event has arrived on the current stream, and while the stream is down (the stream chip
//                 beside it says why; the dock's #run-state says "unknown (stream reconnecting)"): a stream that errored forgets
//                 the last state (activity.js: setAgent(null)). Painted at most 4 times a second (the strip's throttle, ST-3).
// The status chips (#status-tags), each a fixed element of index.html:
//   #reviews-btn (reviews.js: the pending count; it opens the reviews tray; Atlas Task 5, ruling T5-a: it replaced #approval-tag),
//   #chip-window (the open delegated windows, read by approvals.js), #watch-tag (the duties not ok),
//   #chip-lock (the ops lock and its holder), #chip-health (the host checks), #chip-model (the agent's model).
// Room (ruling T3-a; fold order ruling FR-A3, which supersedes T4-a's ranks): when the chips do not all fit the header, they step
// aside one at a time into +N (#chip-more), a disclosure that lists them; a chip is never clipped or silently hidden. First the
// model, then health, then the stream chip's word is shortened (it never folds), then the agent chip's word is compacted ("agent
// · approval" for "waiting for approval", "agent · stopped" for "stopped: <reason>"; the whole word stays in its title, the dock's
// #run-state and the evidence), then any extra (the mock-up's tag). Reviews, window, lock and the Watch problems are never folded
// at the widths the header is laid out for (1440 px and up); only a narrower window folds them, as a last resort (Watch, lock,
// window, reviews). Ruling P5-B (Codex review 005 evidence, Observation 2): an authority chip (lock, window, reviews) whose
// state is unknown, its read failed ("<name> · unknown", ruling P5-E) or not answered yet ("<name> · …", ruling P5-F), never
// folds either: a header that cannot say what the broker holds must say so on its face, not behind +N. Such a chip carries the
// attribute data-auth-unknown (set here and in reviews.js), which relayout's fold step, the CSS (the lock's ellipsis cap is
// lifted: 5a) and the tests read. The AGENT chip never folds at any width (Task 22, Codex 004-05: idle included, so the header always says what
// the agent is doing, even while the dock shows the Inspector); after the last resort it shows its state word alone (working,
// waiting, retrying, failing, unknown, idle). +N shows what it hides by kind, glyph and word, worst first: one kind as before
// ("+3 · ▲ 1 warning"; final review A4), several each with its count ("+6 · ✕ 1 alert · ▲ 2 warnings", ruling P5-B: never
// implying it hides only an alert when it hides warnings too); plain status is counted only in "+N". Its list is rebuilt only
// when what it lists changed, keeping the keyboard focus.
//
// Shared reads (poll.js jobs; their answers kept in panels.js's panelCache with the read time in panelCache.at, so the scene and
// the evidence use the same copy): /api/status 60 s (model, busy), lock 30 s, health 120 s, the Watch count 120 s (/api/watch with
// one item: only the duties' states are used), host and srs 120 s (the switcher's host summary). Each read dispatches
// "vmh:shared" on the document (the scene redraws from the copies, the evidence panel repaints). Nothing is read while the page
// is hidden (poll.js).
//
// The evidence panel: the stream (state, since, last event), the agent (from live), busy (from /api/status, with its read time),
// the model, the lock and the last executed plans, each with its verification state: "verification pending" until the fleet's
// inventory was collected after the plan ended (final_at, else decision.at), then "inventory read after it (HH:MM)";
// "verification time unknown" when either time is missing.
// Safety: every server string is set as text (h()'s text, textContent); the panel is built with h() only.

import { $, h, api, view, kv, bar, hooks, disclosure, READ_TIMEOUT_MS } from "./core.js";
import { every } from "./poll.js";
import { approvals, endOf, verification } from "./approvals.js";
import { panelCache } from "./panels.js";
import { lockView, noteLock, lockShapeOk, UNREADABLE } from "./authority.js";
import { agentWord as wordOf } from "./chat-logic.js";
import { plainLine } from "./richtext.js";

const hhmm = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 5);
const hhmmss = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 8);
/** One line of chip text: control characters replaced, at most `n` characters (… when cut). */
const clip = (s, n) => { const t = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " "); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** The runtime state the chips and the evidence show. (The lock is NOT kept here since Atlas Task 19: authority.js holds the one
 *  model of it, with its evidence quality, so the header and the scene can never disagree; Codex 004-01.) */
const rt = { stream: "connecting", streamAt: 0, since: 0, lastEvent: 0, live: null, liveAt: 0 };

// ---- the chips -------------------------------------------------------------------------------------------------------------------
/**
 * Show a chip's words, colour and title (and `long`, its whole form for the +N list), writing ONLY when one of them changed (final
 * review D2/ST-3: a polite live region and the header's layout are touched only by a real change, not by every poll or live
 * event); then lay the row out again. A chip folded under +N stays folded until relayout decides again. → true when it changed.
 */
function setChip(id, text, cls, title = "", long = null) {
	const c = $(`#${id}`); if (!c) return false;
	const want = [text, cls, title, long].join("\u0001");
	if (c.__want === want) return false;
	c.__want = want; c.__text = text; c.__long = long;
	// The lock chip holds its words in an inner span that CSS shortens with an ellipsis (ruling T4-a: the whole text is in the
	// title, the +N list and the evidence panel); the other chips hold plain text.
	if (id === "chip-lock") c.replaceChildren(h("span", { class: "chip-t", text })); else c.textContent = text;
	const off = c.classList.contains("chip-off");
	c.className = `tag ${cls} chip${off ? " chip-off" : ""}`.replace(/\s+/g, " "); c.title = title;
	relayout();
	return true;
}
/** Task 22 (Codex 004-05): the agent's state as one bare word, for the narrowest header: working (compacting is work too), waiting
 *  (on the owner's approval or on child tasks), retrying, failing (stopped by a failure), unknown, idle. The whole word stays in
 *  the chip's title, the dock's #run-state and the evidence. */
const bareWord = (w) => (w === "idle" ? "idle" : w === "working" || w === "compacting" ? "working" : w.startsWith("waiting") ? "waiting" : w === "retrying" ? "retrying"
	: w.startsWith("stopped:") ? "failing" : "unknown");
/** The stream chip's word per state, and the shortened word relayout puts in its place when the header has no room (FR-A3). */
const STREAM_WORD = { live: "stream · live", reconnecting: "stream · reconnecting", offline: "stream · offline", connecting: "stream · connecting", none: "stream · none" };
const STREAM_SHORT = { live: "stream · live", reconnecting: "stream · ↻", offline: "stream · off", connecting: "stream · …", none: "stream · none" };
function paintStream() {
	const since = rt.stream === "reconnecting" || rt.stream === "offline" ? `${rt.stream} since ${hhmm(rt.since)}` : rt.stream === "live" ? `live since ${hhmm(rt.since)}`
		: rt.stream === "none" ? "a new conversation has no stream until its first message creates it" : "the stream of the conversation just opened is connecting";
	setChip("chip-stream", STREAM_WORD[rt.stream] ?? STREAM_WORD.connecting, rt.stream === "live" ? "" : rt.stream === "offline" ? "bad" : rt.stream === "reconnecting" ? "warn" : "muted",
		`${since} · ${rt.lastEvent ? `last event ${hhmmss(rt.lastEvent)}` : "no event yet"}`);
}
// The agent's word: from the live summary, or "unknown (stream reconnecting)" while the stream is down and no live event has come.
const agentWord = () => wordOf(rt.live, rt.stream);
// The chip folds under +N only while idle (ruling FR-A3); a long "stopped: <reason>" is cut at 48 characters, and relayout shows its
// compact form when the header has no room; its title, +N entry and the evidence have it whole. The Agent dock's #run-state tag
// (Atlas Task 10) shows the same word, painted here from the same state so the two never disagree.
function paintAgent() {
	const w = agentWord();
	// While the stream is down the chip says only "unknown" (the stream chip beside it says why; the dock's #run-state and the
	// title keep the whole word). A parked change tool ("waiting for approval") is an attention state, as the reviews count is.
	const down = !rt.live && (rt.stream === "reconnecting" || rt.stream === "offline");
	const cls = w === "waiting for approval" ? "warn" : rt.live?.busy ? "live" : rt.live?.failure ? "bad" : down ? "warn" : "muted";
	// (no clock time in the title: it would change on every live event and re-lay the header; the evidence panel has the time)
	// The compact form relayout shows when the header has no room for the whole word (FR-A3: a consequential agent chip is never
	// folded, so it is shortened instead): at most 16 characters, the whole word in the title, +N, #run-state and the evidence.
	// (Set before setChip: its relayout uses it.)
	const chip = $("#chip-agent");
	if (chip) chip.__short = down ? "agent · unknown" : w === "waiting for approval" ? "agent · approval" : w.startsWith("stopped:") ? "agent · stopped" : w.startsWith("unknown") ? "agent · unknown" : `agent · ${clip(w, 8)}`;
	// Task 22 (Codex 004-05): the narrowest form, the state word alone, when even the other chips folded leave no room. The chip
	// itself never folds into +N, so the state is always on the header.
	if (chip) chip.__word = down ? "unknown" : bareWord(w);
	setChip("chip-agent", down ? "agent · unknown" : `agent · ${clip(w, 48)}`, cls,
		rt.live ? `${w}: from the stream's live events` : down ? `${w}: the last state is not kept while the stream is down` : "no live event on the current stream yet", `agent · ${w}`);
	const tag = $("#run-state");
	// (cut as the chip is: the dock head has one line for the title, the switcher and this tag; the title has it whole)
	if (tag) {
		const t = clip(w, 48), c = `tag ${cls}`, ti = rt.live ? w : "";
		if (tag.textContent !== t) tag.textContent = t;
		if (tag.className !== c) tag.className = c;
		if (tag.title !== ti) tag.title = ti;
	}
}
// ST-3 (final review D7): the agent chip and the header's layout follow the live events at most every AGENT_PAINT_MS (the
// activity strip's own throttle, activity.js PAINT_MS), one timer, painting the newest state when it fires.
const AGENT_PAINT_MS = 250;
const agentPaint = { at: -Infinity, timer: 0 };
function scheduleAgent() {
	if (agentPaint.timer) return;
	const run = () => { agentPaint.timer = 0; agentPaint.at = performance.now(); paintAgent(); if (!$("#evidence")?.hidden) paintEvidence(); };
	const left = agentPaint.at + AGENT_PAINT_MS - performance.now();
	if (left <= 0) run(); else agentPaint.timer = setTimeout(run, left);
}

/**
 * The conversation stream's state: "live" (open), "reconnecting" (an error; the browser or chat.js reopens it), "offline" (closed
 * and the agent did not answer), "connecting" (a conversation was just opened: its stream is not open yet) or "none" (a new name
 * with no stream yet). `at` is when it changed; "since" stays at the first error until the stream is live again.
 */
export function setStream(state, at = Date.now()) {
	if (!["live", "reconnecting", "offline", "connecting", "none"].includes(state)) return;
	if (state === "live" || state === "connecting" || state === "none") rt.since = at;
	else if (rt.stream === "live" || rt.stream === "connecting" || !rt.since) rt.since = at;
	rt.stream = state; rt.streamAt = at;
	paintStream(); paintAgent(); paintEvidence(); // (the agent chip names the stream while no live event has come)
}
/** An event arrived on the stream (entries, live, gap): the evidence's "last event". */
export function noteStreamEvent(at = Date.now()) { rt.lastEvent = at; if (!$("#evidence")?.hidden) paintEvidence(); }
/** The agent's live summary from the stream ({ busy, failure, … }), or null when it is not known (no live event yet). */
export function setAgent(live) { rt.live = live && typeof live === "object" ? live : null; rt.liveAt = Date.now(); scheduleAgent(); }

/**
 * Ruling P5-B: mark an authority chip whose state is unknown (a failed read or one not answered yet) so relayout never folds it,
 * and lay the row out again when the mark changed (the row's observer does not watch this attribute).
 * @param {string} id the chip's element id; @param {boolean} on whether its state is unknown
 */
function markUnknown(id, on) {
	const c = $(`#${id}`); if (!c || c.hasAttribute("data-auth-unknown") === on) return;
	c.toggleAttribute("data-auth-unknown", on);
	relayout();
}
/** The lock chip, from authority.js's model. A failed read never keeps the last answer as current (final review A1, Codex
 *  003-01): "lock · unknown", with when the read failed and what the last good read said in the title. Before the first read
 *  has answered or failed the chip keeps index.html's placeholder. */
function paintLock() {
	const v = lockView();
	if (v.state === "unknown") {
		markUnknown("chip-lock", true);
		// Not read yet (nothing has failed either): "lock · …" (ruling P5-F: the reading word, as index.html's placeholder).
		if (v.failedAt === null) { setChip("chip-lock", "lock · …", "muted", "The operation lock has not been read yet", "lock · … (not read yet)"); return; }
		const last = v.last ? `last good read ${hhmm(v.last.at)}: ${v.last.state === "held" ? `held by ${v.last.holder}` : "free"}` : "no good read yet";
		// (Task 23: the reason a failure is known by, "unreadable answer", is named in brackets, as the window chip does)
		const title = `the operation lock could not be read at ${hhmm(v.failedAt)}${v.why ? ` (${v.why})` : ""}; ${last}`;
		setChip("chip-lock", "lock · unknown", "warn", title, `lock · unknown (${title})`);
		return;
	}
	// (final review 2, C2: the holder is free text from the lock record: one line with bidi controls as visible escapes, as the tray
	// and the cards show it (richtext.js plainLine), then cut; the title and the +N form get the same cleaning)
	const held = v.state === "held", holder = plainLine(v.holder);
	markUnknown("chip-lock", false);
	setChip("chip-lock", held ? `lock · ${clip(holder, 120)}` : "lock · free", held ? "live" : "muted", held ? `lock held by ${holder}` : "the operation lock is free", held ? `lock · ${holder}` : "lock · free");
}
function paintHealth(failed) {
	if (failed) { setChip("chip-health", "health · unknown", "bad", "the broker or Xen Orchestra did not answer"); return; }
	const hl = panelCache.health; if (!hl) return;
	const checks = (hl.checks ?? []).filter((c) => c.result !== "INFO"), pass = checks.filter((c) => c.result === "PASS").length;
	// (TRI-5: the check time in local time, as the rest of the console)
	const at = Date.parse(hl.checked_at ?? "");
	setChip("chip-health", `health · ${pass}/${checks.length}`, pass === checks.length ? "" : "bad", Number.isFinite(at) ? `checked ${new Date(at).toLocaleDateString("en-GB")} ${hhmm(at)}` : "check time unknown");
}
function paintModel(failed) {
	if (failed) { setChip("chip-model", "model · unknown", "bad", "the agent did not answer /api/status"); return; }
	const s = panelCache.status; if (!s) return;
	setChip("chip-model", `model · ${clip(String(s.model ?? "unknown").split(":")[0], 24)}`, "", String(s.llm ?? ""));
}
/** The Watch chip: the duties that are not ok (from this module's read, or the Watch tab's own: hooks.setWatchCount). */
function setWatchCount(bad) {
	const t = $("#watch-tag"); if (!t) return;
	// (written only on change: the row is a live region's neighbour and every write re-lays the header; D2)
	const text = bad ? `watch · ${bad}` : "";
	if (t.hidden === !bad && t.textContent === text) return;
	t.hidden = !bad; t.textContent = text; t.__text = text;
	relayout();
}
/** One delegated window in words: its conversation, the guests it may change and when it ends (local time; TRI-5). */
const windowWords = (w) => {
	const end = Date.parse(w?.end ?? "");
	return `"${clip(w?.conversation, 80)}" may change ${(Array.isArray(w?.vms) ? w.vms : []).map((v) => clip(v?.name, 64)).join(", ") || "no guest named"} without asking until ${Number.isFinite(end) ? hhmm(end) : "an unknown time"}`;
};
/**
 * The delegated-window chip, from approvals.js's read of the open windows (final review A1 and A5). "window · <count>" in full
 * while the last read was good and listed any (hidden ONLY when a good read listed none: a good empty answer); "window ·
 * unknown" (warn) when the newest read failed, whatever the last good read said, with that read's time and count in the title;
 * "window · …" (ruling P5-F) while no read has answered or failed yet, whatever order the reads run in (reviews.js reads the
 * windows after the plans list, so a hung list read used to keep this chip hidden as if empty). The chip is a disclosure:
 * #window-detail names each window (conversation, guests, end), marked stale after a failed read, or says nothing was read yet.
 */
function paintWindows() {
	const c = $("#chip-window"); if (!c) return;
	const list = Array.isArray(approvals.windows) ? approvals.windows : [], failed = approvals.windowsFailedAt !== null, good = approvals.windowsReadAt;
	const reading = !failed && good === null, notRead = "The delegated windows have not been read yet";
	// (Task 19: a reason the failure is known by, "windows: route not found" for a 404, is named in brackets.)
	const stale = failed ? `the delegated windows could not be read at ${hhmm(approvals.windowsFailedAt)}${approvals.windowsWhy ? ` (${approvals.windowsWhy})` : ""}; ${good !== null ? `last good read ${hhmm(good)}: ${list.length ? `${list.length} open then` : "none open then"}` : "no good read yet"}` : "";
	const hide = !list.length && !failed && !reading;
	if (c.hidden !== hide) c.hidden = hide;
	markUnknown("chip-window", failed || reading);
	setChip("chip-window", failed ? "window · unknown" : reading ? "window · …" : `window · ${list.length}`, failed ? "warn" : reading ? "muted" : "",
		failed ? stale : reading ? notRead : list.map(windowWords).join("; "));
	const box = $("#window-detail");
	if (box) {
		const sig = JSON.stringify([stale, reading, list.map(windowWords)]);
		if (box.__sig !== sig) {
			box.__sig = sig;
			box.replaceChildren(h("span", { class: "label", text: "| delegated windows" }),
				...(stale ? [h("div", { class: "wd-stale", text: list.length ? `${stale}. The windows below are from that read and may have changed.` : stale })] : []),
				...list.map((w) => h("div", { class: "wd-line", text: windowWords(w) })),
				...(reading ? [h("div", { class: "hint", text: notRead })] : []),
				...(!list.length && !stale && !reading ? [h("div", { class: "hint", text: "no delegated window open" })] : []));
		}
	}
}

// ---- room: the chips that do not fit step aside into +N ------------------------------------------------------------------------
let laying = false;
/** The severity of a chip for +N: 3 a fault (bad), 2 attention (warn), 1 active (live, or an open delegated window), 0 quiet. */
// (a window chip counts as active only while it lists windows: "window · …", not read yet, is no open window)
const severity = (c) => (c.classList.contains("bad") ? 3 : c.classList.contains("warn") ? 2 : c.classList.contains("live") || (c.id === "chip-window" && !c.hasAttribute("data-auth-unknown")) ? 1 : 0);
const SEV_GLYPH = ["", "●", "▲", "✕"], SEV_WORD = ["", "active", "warning", "alert"], SEV_CLS = ["muted", "live", "warn", "bad"];
/** A chip's whole words for the +N list (the lock's whole holder: setChip's `long`). */
const fullOf = (c) => c.__long ?? c.textContent;
/**
 * Lay the chips out: all back on (and the stream and agent chips' whole words back), then while the row overflows take the next
 * step of ruling FR-A3's order (see the header): fold the model; health; shorten the stream chip's word; compact the agent chip's
 * word; fold extras; then, only when that is still not enough (a window narrower than the header is laid out for), the Watch
 * problems, the lock, the window and the reviews; and last the agent chip's state word alone (it never folds: Task 22). +N then
 * names how many are folded and the most severe state among them, and lists them.
 */
function relayout() {
	const box = $("#status-tags"), more = $("#chip-more"); if (!box || !more || laying) return;
	laying = true;
	// Pre-004 R4a: the pass below first takes every chip back out of +N and hides +N (paintMore with nothing folded), then folds
	// again; a focused +N or chip is display: none for that moment and the browser drops its focus to <body>, even when the pass
	// ends with it on show again. So the control that had the focus is remembered and given it back after the pass: the same
	// control if it is on show, else +N (a chip that moved into the overflow is reached through +N).
	const had = document.activeElement;
	const hadHere = !!had && had !== document.body && (had === more || box.contains(had) || had === $("#chip-agent"));
	try {
		// The candidates: the agent chip (in the runtime pair) and the row's chips (the mock-up's own tag included, data-keep).
		const inRow = [...box.children].filter((c) => c.classList.contains("chip") || c.dataset.keep !== undefined);
		const agent = $("#chip-agent"), stream = $("#chip-stream");
		const chips = [agent, ...inRow].filter(Boolean);
		for (const c of chips) { c.classList.add("chip"); c.classList.remove("chip-off"); }
		// (pre-005 fix round 1: the row's width floor from the last pass is dropped first, so the row is measured at its own size;
		// fix round 2: so is the wide layout's wrap, so the header is measured on one line first)
		box.style.removeProperty("min-width");
		const top = box.closest(".top");
		top?.classList.remove("chips-wrap"); document.body.classList.remove("hdr-wrap");
		for (const c of [stream, agent]) if (c?.__text !== undefined && c.textContent !== c.__text) c.textContent = c.__text;
		const byId = (id) => chips.find((c) => c.id === id && !c.hidden) ?? null;
		const extras = inRow.filter((c) => !c.dataset.rank && !c.hidden);
		const off = [];
		// (ruling P5-B: an authority chip in the unknown state never folds, at any width, like the agent chip)
		const fold = (c) => { if (!c || c.hidden || off.includes(c) || c.hasAttribute("data-auth-unknown")) return; c.classList.add("chip-off"); off.push(c); paintMore(more, off); };
		// Task 22 (Codex 004-05): the agent chip NEVER folds, idle or not: it is the one place the header says what the agent is
		// doing, and the dock's #run-state is out of sight while the dock shows the Inspector. It is compacted instead, and at the
		// very end, once every other chip that may fold has folded, it shows its state word alone ("working", "waiting", …).
		const compact = (t) => () => { if (agent && t && agent.textContent !== t) agent.textContent = t; };
		const steps = [
			() => fold(byId("chip-model")),
			() => fold(byId("chip-health")),
			() => { const short = STREAM_SHORT[rt.stream]; if (stream && short && stream.textContent !== short) stream.textContent = short; },
			compact(agent?.__short),
			...extras.map((c) => () => fold(c)),
			// Last resort (narrower than the header is laid out for): the never-folded set, least urgent first; then the agent's word.
			() => fold(byId("watch-tag")), () => fold(byId("chip-lock")), () => fold(byId("chip-window")), () => fold(byId("reviews-btn")),
			compact(agent?.__word),
		];
		// Overflowing: the row scrolls, or a chip on show ends past the row's edge (sub-pixel widths: scrollWidth is rounded).
		const over = () => { const edge = box.getBoundingClientRect().right + 0.5; return box.scrollWidth > box.clientWidth || inRow.some((c) => !c.hidden && !c.classList.contains("chip-off") && c.getBoundingClientRect().right > edge); };
		paintMore(more, off);
		for (const step of steps) { if (!over()) break; step(); }
		// Back pass (pre-005: ruling FR-A3 kept beside P5-B). A last-resort fold taken before a later step made room is undone
		// when the row fits without it: the steps run in a fixed order, so the Watch problem could fold before the agent chip's
		// bare word (and the shorter +N that the fold itself would leave) freed enough room for it. Seen at 1440 px with every
		// authority read failed: the unknown chips, which never fold, took the room and the Watch problem went under +N although
		// it fits once the agent chip says its state word alone. Most urgent first; each stays folded if the row overflows again.
		for (const id of ["reviews-btn", "chip-window", "chip-lock", "watch-tag"]) {
			const c = off.find((x) => x.id === id); if (!c) continue;
			c.classList.remove("chip-off"); off.splice(off.indexOf(c), 1); paintMore(more, off);
			if (over()) { c.classList.add("chip-off"); off.push(c); paintMore(more, off); }
		}
		// (ruling P5-B: +N names every folded kind; when that longer label itself pushes the header past its width, as at 1180 px
		// with every chip folded, +N shows the kinds as glyph and count only, "+7 · ✕ 1 · ▲ 1 · ● 2"; the words stay in its spoken
		// name and title)
		// Pre-005 fix round 1 (evidence recapture on 2e7d945, item 1): chips that may not fold (the unknown authority chips, ruling
		// P5-B) can still need more room than the row has after everything else folded: at 720 CSS px with every authority read
		// failed the row was 248 px for 413 px of chips, and #status-tags (overflow hidden) drew the lock past its edge, unseen, and
		// cut the window. Shortening cannot make up the difference while each chip keeps its name and the word "unknown" (about
		// 165 px short), so where the header may wrap (the narrow layout, below 900 px) the row takes the width its chips need as a
		// floor and the controls after it (+N, ⌘K, theme, account) move to the next line. Never past the header's own width; at
		// the wide layout (one line, no wrap) the floor is never set, as a floor there would push the page sideways.
		// Fix round 2 (ruling P5-J: every width from 720 up): the wide layout (900 px and up) is one line, so the floor alone would
		// push the page sideways (seen from 960 to 1366 px with every authority read failed). There the header is first allowed to
		// wrap (.chips-wrap; body.hdr-wrap gives its grid row an auto height), then the same floor applies.
		if (over() && top && getComputedStyle(top).flexWrap !== "wrap") { top.classList.add("chips-wrap"); document.body.classList.add("hdr-wrap"); }
		if (over() && top && getComputedStyle(top).flexWrap === "wrap") {
			const cs = getComputedStyle(top), room = top.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
			box.style.setProperty("min-width", `${Math.ceil(Math.min(box.scrollWidth + 1, room))}px`);
		}
		if (off.length && top && top.scrollWidth > top.clientWidth + 1) paintMore(more, off, true);
		// Fix round 3 (ruling P5-J in every state, good reads included): from 901 to about 1075 px the one-line header's fixed parts
		// (wordmark, views, runtime pair, +N, ⌘K, theme, account) need more than the window even with every chip folded and the
		// row at 0 px, and the page scrolled sideways (1075 px in a 960 px window, ⌘K, theme and account past the edge). The header
		// then wraps as above (the controls after the row move to a second line), whatever the reads say.
		if (top && getComputedStyle(top).flexWrap !== "wrap" && top.scrollWidth > top.clientWidth + 1) { top.classList.add("chips-wrap"); document.body.classList.add("hdr-wrap"); }
		// (re-review M3: what the header's height really is while it wraps, for the rules that subtract it from the window's height,
		// the scene band and the reviews tray; unset on one line, where var(--nav-h) is right. Written only on change.)
		if (top) {
			const want = getComputedStyle(top).flexWrap === "wrap" ? `${Math.ceil(top.getBoundingClientRect().height)}px` : "";
			if (document.body.style.getPropertyValue("--hdr-h") !== want) { if (want) document.body.style.setProperty("--hdr-h", want); else document.body.style.removeProperty("--hdr-h"); }
		}
		paintOverflow(chips.filter((c) => off.includes(c)));
		if (!off.length) showOverflow(false);
		const shown = (e) => !!e && e.isConnected && e.getClientRects().length > 0;
		// (a control that is display: none may still be document.activeElement here: the browser drops it at its next focus
		// fix-up, so a folded chip counts as lost too)
		if (hadHere && (document.activeElement !== had || !shown(had))) {
			// (the agent chip is a span inside the runtime pair: its focusable control is the pair's button)
			const back = shown(had) ? had : shown(more) ? more : $("#runtime-btn");
			back?.focus({ preventScroll: true });
		}
	} finally { laying = false; }
}
/** +N: hidden with nothing folded; else "+N", then each folded kind that is not plain status, worst first, as a glyph, a count and
 *  a word ("+3 · ▲ 1 warning"; ruling P5-B: "+6 · ✕ 1 alert · ▲ 2 warnings", never only the worst kind when it hides others too);
 *  its colour class is the worst kind's; its spoken name (A11Y-9) and title count the same ("6 more status chips, 1 alert, 2
 *  warnings"). `compact` (relayout, when the label itself would push the header too wide): several kinds as glyph and count only.
 *  Plain status is counted only in "+N". Text written only on change. */
function paintMore(more, off, compact = false) {
	const hide = !off.length;
	if (more.hidden !== hide) more.hidden = hide;
	const worst = off.reduce((m, c) => Math.max(m, severity(c)), 0);
	const kinds = [3, 2, 1].map((sev) => { const k = off.filter((c) => severity(c) === sev).length; return k ? { sev, what: `${k} ${SEV_WORD[sev]}${k > 1 && sev > 1 ? "s" : ""}` } : null; }).filter(Boolean);
	// (compact, several kinds only: glyph and count, the header has no room for the words; one kind keeps its word as before)
	const short = compact && kinds.length > 1;
	const text = [`+${off.length}`, ...kinds.map((x) => (short ? `${SEV_GLYPH[x.sev]} ${x.what.split(" ")[0]}` : `${SEV_GLYPH[x.sev]} ${x.what}`))].join(" · ");
	if (more.textContent !== text) more.textContent = text;
	const title = `Status chips that do not fit the header${kinds.length ? `: ${kinds.map((x) => x.what).join(", ")}` : ""}`;
	if (more.title !== title) more.title = title;
	const cls = `tag ${SEV_CLS[worst]} chip-more`;
	if (more.className !== cls) more.className = cls;
	const label = `${off.length} more status chip${off.length === 1 ? "" : "s"}${kinds.map((x) => `, ${x.what}`).join("")}`;
	if (more.getAttribute("aria-label") !== label) more.setAttribute("aria-label", label);
}
/**
 * The +N list: the folded chips in the header's order, each with its whole words (a button chip's entry does what the chip
 * does; the agent's opens the evidence), and one detail line with the lock's whole holder when the lock is on show but cut by its
 * ellipsis. Rebuilt ONLY when its contents changed (final review A4, Codex H4): a focused entry is never destroyed by a refresh,
 * and when it must be rebuilt the focus goes back to the entry of the same chip.
 */
function paintOverflow(listed) {
	const list = $("#chip-overflow"); if (!list) return;
	const lk = $("#chip-lock"), lkT = lk?.querySelector(".chip-t");
	const lockCut = lk && !listed.includes(lk) && lkT && lkT.scrollWidth > lkT.clientWidth + 1;
	const sig = JSON.stringify([listed.map((c) => [c.id, fullOf(c), c.title]), lockCut ? lk.title : null]);
	if (list.__sig === sig) return;
	list.__sig = sig;
	const had = list.contains(document.activeElement) ? document.activeElement.dataset.for ?? null : null;
	list.replaceChildren(...listed.map((c) => h("button", { type: "button", class: "nav-item ov-item", "data-for": c.id || null, title: c.title || null, text: fullOf(c),
		onclick: () => { showOverflow(false); if (c.id === "chip-agent") $("#runtime-btn")?.click(); else if (c.tagName === "BUTTON") c.click(); } })),
		...(lockCut ? [h("div", { class: "ov-detail", text: lk.title })] : []));
	if (had) (list.querySelector(`[data-for="${CSS.escape(had)}"]`) ?? $("#chip-more"))?.focus({ preventScroll: true });
}

// ---- disclosures: the evidence panel and +N -------------------------------------------------------------------------------------
// (disclosure() moved to core.js in Atlas Task 5: the reviews tray uses it too.)
let showOverflow = () => {};

// ---- the evidence panel -------------------------------------------------------------------------------------------------------------
// (endOf() and verification() live in approvals.js since Atlas Task 5: the reviews tray shows the same words.)
function paintEvidence() {
	const box = $("#evidence"); if (!box || box.hidden) return;
	const at = (k) => panelCache.at?.[k];
	const row = (k, label, value) => h("div", { class: "ev-row", "data-ev": k }, h("span", { class: "label", text: label }), h("span", { class: "ev-val", text: value }));
	const s = panelCache.status, lv = lockView();
	const streamWord = rt.stream === "live" ? `live since ${hhmmss(rt.since)}` : rt.stream === "connecting" ? "connecting" : `${rt.stream} since ${hhmmss(rt.since)}`;
	const executed = (approvals.recent ?? []).filter((p) => p && ["done", "failed"].includes(p.status)).slice(0, 5);
	box.replaceChildren(
		h("div", { class: "section-label", text: "runtime evidence" }),
		row("stream", "stream", `${streamWord} · last event ${rt.lastEvent ? hhmmss(rt.lastEvent) : "none yet"}`),
		row("agent", "agent", `${agentWord()} (the stream's live events${rt.live ? `, ${hhmmss(rt.liveAt)}` : ""})`),
		row("busy", "busy", s && typeof s.busy === "boolean" ? `${s.busy ? "yes" : "no"} (/api/status, read ${hhmmss(at("status"))})` : s ? `not reported (/api/status, read ${hhmmss(at("status"))})` : "unknown (/api/status not read yet)"),
		row("model", "model", s ? `${String(s.model ?? "unknown")} (read ${hhmmss(at("status"))})` : "unknown"),
		row("lock", "lock", lv.failedAt !== null ? `unknown: the read failed at ${hhmmss(lv.failedAt)}${lv.why ? ` (${lv.why})` : ""}${lv.last ? ` (last good read ${hhmmss(lv.last.at)}: ${lv.last.state})` : ""}`
			: lv.state === "held" ? `held by ${lv.patchRun ? "the patch run" : String(lv.rawHolder ?? "unknown")} (read ${hhmmss(lv.readAt)})`
			: lv.state === "free" ? `free (read ${hhmmss(lv.readAt)})` : "not read yet"),
		h("div", { class: "section-label", text: "recent executed plans" }),
		executed.length ? h("div", { class: "ev-plans" }, executed.map((p) => {
			const v = verification(p), end = endOf(p);
			return h("div", { class: `ev-plan ${v.cls}`.trim(), "data-plan": String(p.id ?? ""), text: `${clip(p.summary ?? p.id, 90)} · ${p.status}${end === null ? "" : ` ${hhmm(end)}`} · ${v.word}` });
		})) : h("div", { class: "hint", text: "no executed plan in the broker's recent list" }));
}

// ---- the shared reads ----------------------------------------------------------------------------------------------------------------
const shared = () => document.dispatchEvent(new Event("vmh:shared"));
const keep = (k, v) => { panelCache[k] = v; panelCache.at[k] = Date.now(); };
// (C1/ST-5: every read below has the opt-in READ_TIMEOUT_MS: a hung request ends in its failure path and the job reads again.)
const R = { timeoutMs: READ_TIMEOUT_MS };
async function readStatus() { try { keep("status", await api("/api/status", R)); paintModel(false); } catch { paintModel(true); } paintEvidence(); shared(); }
// (Atlas Task 19: the answer goes into authority.js's model, never panelCache: a failed read keeps the last answer there for "last
// good …" while every reader says unknown (A1, Codex 004-01). shared() then tells the scene, which redraws from the model.)
// Atlas Task 23 (Codex 005-02): reads may overlap (the 30 s job and refreshChips, which the scene's refresh calls, bypass each other's
// busy flag) and answer out of order. As the plans list and the delegated windows do, only a completion newer than the last one
// taken is kept, success or failure, whatever started the read: a dropped one records, paints and tells nothing.
// (005-01: an answer that is not of the lock's shape, or a body that did not parse, is a failed read with the reason "unreadable
// answer"; noteLock refuses a bad shape itself too.)
const lockSeq = { seq: 0, taken: 0 };
async function readLock() {
	const my = ++lockSeq.seq;
	let ok = false, a = null, why = null;
	try { a = await view("lock", "", R); ok = lockShapeOk(a); if (!ok) why = UNREADABLE; } catch (e) { why = e?.unreadable ? UNREADABLE : null; }
	if (my <= lockSeq.taken) return; // an older read answering after a newer one: dropped
	lockSeq.taken = my;
	noteLock(ok, a, Date.now(), undefined, why);
	paintLock(); paintEvidence(); shared();
}
async function readHealth() { try { keep("health", await view("health", "", R)); paintHealth(false); } catch { paintHealth(true); } shared(); }
async function readWatch() {
	try { const w = await api("/api/watch?items=1", R); keep("watch", w); setWatchCount(Object.values(w?.status ?? {}).filter((s) => s && !s.ok).length); } catch { /* the last count stays */ }
	shared();
}
async function readHost() {
	try {
		const [host, srs] = await Promise.all([view("host", "", R), view("srs", "", R)]);
		keep("host", host); keep("srs", srs);
		// (final review D6, PAR-3: the header's host name, as text, from this broker read: the placeholder in index.html says
		// "host" only until the first read answers; a failed read leaves the last name.)
		{ const hn = $("#host-name"), name = typeof host?.name === "string" && host.name.trim() ? plainLine(host.name).slice(0, 63) : null; if (hn && name && hn.textContent !== name) { hn.textContent = name; hn.title = `The host this console manages: ${name}`; } }
		const sr = srs.find((s) => s.name === "Local storage") ?? srs[0];
		const memPct = (host.memory_gib.used / host.memory_gib.total) * 100;
		const up = Math.floor((Date.now() - Date.parse(host.up_since)) / 86400_000);
		$("#host-mini")?.replaceChildren(
			kv("host", host.name), kv("product", host.product), kv("cpu", `${host.cpu.threads} threads`),
			kv("memory", `${host.memory_gib.used} / ${host.memory_gib.total} GiB`), bar(memPct),
			kv("disk", `${sr.physical_used_gib} / ${sr.size_gib} GiB`), bar(sr.physical_used_pct),
			kv("up", up === 0 ? "< 1 day" : `${up} day${up === 1 ? "" : "s"}`));
	} catch { /* the last summary stays */ }
	shared();
}
/** Hang a header panel (absolute, under .top) with its right edge under the anchor's (the folded anchor: under +N). */
function placeUnder(panel, anchor) {
	const top = panel?.offsetParent; if (!panel || !top) return;
	const a = anchor && anchor.getClientRects().length ? anchor : $("#chip-more") ?? anchor;
	panel.style.setProperty("--tray-right", `${Math.round(Math.max(8, top.getBoundingClientRect().right - (a?.getBoundingClientRect().right ?? 0)))}px`);
}
/** Re-read every runtime source now (status, lock, health, the Watch count, host). */
export async function refreshChips() { await Promise.all([readStatus(), readLock(), readHealth(), readWatch(), readHost()]); }

/** Wire the chips, the panels and the scheduler's jobs (once, at start; the first reads run at the scheduler's next tick). */
export function initRuntime() {
	hooks.setWatchCount = setWatchCount;
	hooks.refreshShared = refreshChips; // the scene's vmh:refresh re-reads the shared sources through here
	hooks.windowsChanged = paintWindows;
	hooks.approvalsChanged = () => paintEvidence();
	$("#watch-tag")?.addEventListener("click", () => hooks.showTab("watch"));
	disclosure($("#runtime-btn"), $("#evidence"), paintEvidence);
	showOverflow = disclosure($("#chip-more"), $("#chip-overflow"));
	// The window chip's detail (A5): under the chip, or under +N while the chip is folded.
	disclosure($("#chip-window"), $("#window-detail"), () => placeUnder($("#window-detail"), $("#chip-window")));
	// The mock-up adds its own tag to the row (data-keep); a chip shown or hidden by another module (hidden attribute) or changed
	// in text lays the row out again; so does a window resize.
	const box = $("#status-tags");
	if (box) new MutationObserver(() => relayout()).observe(box, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });
	window.addEventListener("resize", relayout);
	document.fonts?.ready?.then(relayout).catch(() => {});
	document.addEventListener("vmh:shared", () => paintEvidence());
	every("status", 60_000, readStatus);
	every("lock", 30_000, readLock);
	every("health", 120_000, readHealth);
	every("watch", 120_000, readWatch);
	every("host", 120_000, readHost);
	paintStream(); paintAgent();
	// (ruling P5-F: the reading words from the start, "lock · …" and "window · …", before any read has answered)
	paintLock(); paintWindows();
}
