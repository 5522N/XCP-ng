// composer.js: the Agent dock's composer: drafts per conversation, context chips and sends that say whether they arrived (Atlas
// phase 2 Task 11; spec §5.1 and §12, Codex review 001-02 and 001-03). The composer code and askAbout moved here from app.js.
//
// Drafts. Each conversation has its own draft { text, context chips, a pending send }, held in memory for this page (the truth) and
// written to localStorage through drafts.js (the persistence: 30 days, at most 50, one key "vmh-drafts"). The text is saved 300 ms
// after input, at once when the owner switches conversation (whatever the field holds then, so a value set by code is kept too) and
// when the page goes away (pagehide) with a save still due. Storage that throws (blocked, full) changes nothing but the line "draft not saved":
// the memory copy still serves this page, and sending still works (spec Review Focus 3). Sign-out empties everything first
// (clearDrafts, called by shell.js before the logout POST) and stops every later write, in this tab and, through a sign-out marker
// and the storage event, in every other open tab (final review C3). Another tab's change to the stored drafts drops this tab's
// copies of conversations with no send of its own out, so a stale pending send is never written back over an accepted one.
//
// Sends. A send POSTs the chips' "About:" line and the text (drafts.js wireText) with a request id made ONCE (crypto.randomUUID())
// and kept in the draft's pending send until it is accepted. Before the POST the conversation's newest entry id is read from the
// agent (floorOf; fix round 1): only a user entry NEWER than it, with the same text, can be the send's own, and one entry settles at
// most one send, so an earlier "continue" or "yes" never settles a new one. The send's state belongs to the conversation it was sent to, never to
// the view on show (spec Review Focus 4; fixes Task 9's deferred minor M4):
//   sending   the POST is out: the text stays in the field (marked), the send button is off
//   accepted  the agent answered 2xx, OR the conversation's stream delivered the user entry (chat-logic onEntries; whichever comes
//             first: a later failure of the same POST changes nothing). The field clears, except for text typed while the send
//             was out, which stays as the next draft (drafts.js nextDraftText); the chips clear unless they changed meanwhile.
//   unknown   the POST failed without an answer (network, a time-out, or a 5xx after which the agent may have recorded it), or the
//             page went away while it was out. "unknown: not known whether it arrived", with Check (reads the conversation's entries after
//             the send for the user entry) and Retry (the SAME request id and text: pi-durable treats a repeated request id as the
//             same submission, so a send that did arrive is not recorded twice).
// A 4xx is a definite refusal: not sent, the text stays, the line says why ("not sent: …"). While a send is out or unknown the
// conversation takes no new send: Check or Retry the one already out (there is no "give up": the owner may Retry until the agent
// answers, which settles it either way).
// Limit (final review E5, TRI-13): a send is matched to its user entry by exact text. A message the agent's scrub rewrites (a
// secret-looking block, such as a PEM key, is replaced before it is stored) never matches, so after a lost reply it stays
// "unknown": Check cannot find it, and only Retry settles it (the agent answers the repeated request id as the same submission).
//
// The field grows from 3 to 12 lines with its text (the rows attribute, no inline style), and never past a quarter of the window's
// height (C5); Up in an empty field recalls the last
// message sent in this conversation (this page's sends and the user entries the stream brought). Enter sends; Shift+Enter is a
// new line. Every string from the agent or the fleet (chip names, error texts) is inserted as text.
//
// Bundle ORDER (build-mockup.mjs): after chat (this module imports sendMessage, readOnlyLine, openConversation and
// currentConversation from it; ruling T9-c), before shell (which imports clearDrafts). chat.js reaches setComposerFor through
// hooks.setComposerFor, set here in initComposer, which app.js calls BEFORE initChat opens the first conversation.

import { $, h, api, ApiError, hooks } from "./core.js";
import { setDockMode } from "./dock.js";
import { onEntries } from "./chat-logic.js";
import { sendMessage, readOnlyLine, openConversation, currentConversation } from "./chat.js";
import { createDrafts, wireText, nextDraftText, isOwnEntry, DRAFT_KEY } from "./drafts.js";

/** The draft is written this long after the last input. */
const SAVE_MS = 300;
/** The field's height in lines: from MIN_ROWS (empty) to MAX_ROWS, then it scrolls. */
const MIN_ROWS = 3, MAX_ROWS = 12;
/** Check reads the entries after the send in pages of CHECK_PAGE, at most CHECK_PAGES pages (the agent's route caps a page at 200). */
const CHECK_PAGE = 200, CHECK_PAGES = 10;
/** At most this many context chips per draft. */
const CTX_MAX = 20;
/** The send path's time limits (final review C1: TRI-1, ST-2; ruling FR-C1, opt-in per call). A floor read that does not answer in
 *  FLOOR_TIMEOUT_MS is "not sent" (nothing was POSTed; the text stays); a POST that does not answer in POST_TIMEOUT_MS is "unknown"
 *  (Check, and Retry with the same request id, are offered: pi-durable records a request id once); a Check page that does not answer
 *  in CHECK_TIMEOUT_MS ends as "check failed: timed out…" with Check offered again. So no send stays "sending" or "checking" for
 *  good. The POST asks wait_s 0 (the agent answers when it has the submission), so 30 s is long for a working agent. */
const FLOOR_TIMEOUT_MS = 15_000, POST_TIMEOUT_MS = 30_000, CHECK_TIMEOUT_MS = 15_000;

const LINES = {
	sending: "sending…",
	accepted: "accepted: the agent has it",
	unknown: "unknown: not known whether it arrived",
	checking: "checking whether it arrived…",
	notFound: "not found: it has not arrived; Retry sends it again with the same request id",
	draftFailed: "draft not saved",
};

/** The sign-out marker (final review C3: TRI-6, SEC-1): clearDrafts writes the time here before it removes the drafts, so OTHER
 *  open tabs (a storage event) stop writing drafts too, and a tab that missed the event still refuses to write when the marker is
 *  newer than its own start. An ordinary removal of the drafts key (the last draft emptied) is not mistaken for a sign-out. */
const SIGNED_OUT_KEY = "vmh-signed-out";
const PAGE_START = Date.now();
// localStorage is reached only inside these calls (its getter itself throws when site data is blocked); drafts.js catches.
const store = { getItem: (k) => localStorage.getItem(k), setItem: (k, v) => localStorage.setItem(k, v), removeItem: (k) => localStorage.removeItem(k) };
const drafts = createDrafts(store, () => Date.now());

/** conversation → { text, ctx, pending? }: this page's copy of each draft (loaded from storage on first use). */
const mem = new Map();
/** conversation → "accepted" | { note }: what the line says when no send is pending (accepted, or a refusal's reason). */
const outcome = new Map();
/** conversation → the request id of the POST out now. A pending send without one here is unknown. */
const inflight = new Map();
/** conversation → a Check in flight (true) or its result note (string). */
const checks = new Map();
/** conversation → the last message sent in it (Up recalls it). */
const lastSent = new Map();
/** conversation → the newest entry id this console has seen in it (a floor for a send's `after`, with the agent's own answer). */
const newest = new Map();
/** conversation → a send whose floor is being read (fix round 1: shown as sending; nothing is POSTed until the floor is known). */
const preparing = new Set();
/** conversation → the entry ids that have settled a send (fix round 1: one entry settles at most one send). The newest USED_MAX kept. */
const used = new Map();
const USED_MAX = 200;
/** The newest an entry id can be (the agent's routes take at most 15 digits): ?before= this and limit 1 is the newest entry. */
const NEWEST_BEFORE = "999999999999999";

let conv = null; // the conversation the composer writes to
let P = null, PLACEHOLDER = ""; // #prompt and its usual placeholder
let saveTimer = 0, saveConv = null; // the save due SAVE_MS after input, and its conversation
let saveFailed = false; // the last write was refused: "draft not saved"
let closed = false; // signed out: nothing is written any more

/** A conversation's draft (this page's copy). A send that was still "sending" when its page went away is unknown now. */
function draftOf(c) {
	let d = mem.get(c);
	if (!d) {
		const s = drafts.get(c);
		d = s ? { text: s.text, ctx: s.ctx, ...(s.pending ? { pending: { ...s.pending, state: "unknown" } } : {}) } : { text: "", ctx: [] };
		mem.set(c, d);
	}
	return d;
}
/** Was the console signed out (in any tab) since this page started? (The marker; storage that throws: no.) */
function signedOutSince() {
	try { const t = Number(localStorage.getItem(SIGNED_OUT_KEY)); return Number.isFinite(t) && t >= PAGE_START; } catch { return false; }
}
/** Write a conversation's draft now (and repaint the "draft not saved" line). Never after a sign-out, in this tab or another. */
function persist(c) {
	if (closed || c === null) return;
	if (signedOutSince()) { stopWriting(); return; }
	const d = draftOf(c);
	saveFailed = !drafts.put(c, { text: d.text, ctx: d.ctx, at: Date.now(), ...(d.pending ? { pending: d.pending } : {}) });
	paintState();
}
/** Write the save that is due, if any. */
function flushSave() {
	clearTimeout(saveTimer); saveTimer = 0;
	const c = saveConv; saveConv = null;
	if (c !== null) persist(c);
}
/** Save a conversation's draft SAVE_MS from now (a save due for another conversation is written first). */
function scheduleSave(c) {
	if (saveConv !== null && saveConv !== c) flushSave();
	clearTimeout(saveTimer); saveConv = c;
	saveTimer = setTimeout(flushSave, SAVE_MS);
}
/** The field's text into the open conversation's draft (also a value set by code, which fires no input event). */
function syncField() {
	if (conv !== null && P && !readOnlyLine(conv)) draftOf(conv).text = P.value;
}

// ---- state ---------------------------------------------------------------------------------------------------------------------
/** The send state of a conversation: "idle" | "sending" | "accepted" | "unknown". */
export function sendState(c) {
	const d = draftOf(c);
	if (preparing.has(c)) return "sending";
	if (d.pending) return inflight.get(c) === d.pending.request_id ? "sending" : "unknown";
	return outcome.get(c) === "accepted" ? "accepted" : "idle";
}

/** Paint the bar for the open conversation: the state line, Check and Retry, "draft not saved", the send button. */
function paintState() {
	if (!P || conv === null) return;
	const state = sendState(conv), ro = Boolean(readOnlyLine(conv));
	const form = $("#composer"), line = $("#send-line"), chk = $("#send-check"), rty = $("#send-retry"), dl = $("#draft-line"), hint = $("#composer-hint");
	form.dataset.send = state;
	const ck = checks.get(conv), note = outcome.get(conv)?.note;
	let text = "";
	if (state === "sending") text = LINES.sending;
	else if (state === "unknown") text = ck === true ? LINES.checking : typeof ck === "string" ? `${LINES.unknown} · ${ck}` : LINES.unknown;
	else if (state === "accepted") text = LINES.accepted;
	else if (note) text = note;
	// (final review D2, A11Y-2: #send-line and #draft-line are role="status": a text written again, even the same text, may be
	// read out again, so each is written only when it changes; persist() repaints after every debounced save.)
	if (line.textContent !== text) line.textContent = text;
	if (line.hidden !== !text) line.hidden = !text;
	line.classList.toggle("bad", state === "unknown" || Boolean(note && state === "idle"));
	const had = document.activeElement === chk || document.activeElement === rty;
	chk.hidden = rty.hidden = state !== "unknown";
	// (final review D5, A11Y-5: Check and Retry hide when the send settles; a keyboard focus on one goes to the field, never to
	// the page's body.)
	if (had && chk.hidden) $("#prompt")?.focus({ preventScroll: true });
	chk.disabled = rty.disabled = ck === true;
	dl.hidden = !saveFailed || ro;
	if (dl.textContent !== LINES.draftFailed) dl.textContent = LINES.draftFailed;
	if (hint) hint.hidden = !line.hidden || !dl.hidden;
	$("#send").disabled = ro || state === "sending" || state === "unknown";
}

/** The context chips of the open conversation, each with its remove button. */
function paintChips() {
	const row = $("#composer-ctx");
	if (!row || conv === null) return;
	const d = draftOf(conv);
	row.hidden = !d.ctx.length || Boolean(readOnlyLine(conv));
	row.replaceChildren(...(d.ctx.length ? [h("span", { class: "ctx-label", text: "about" })] : []), ...d.ctx.map((n) => h("span", { class: "ctx-chip" },
		h("span", { class: "ctx-name", title: n, text: n }), // (title: A11Y-7, a long name is cut with an ellipsis)
		h("button", { type: "button", class: "ctx-x", "aria-label": `remove ${n} from the context`, title: `remove ${n}`, text: "×", onclick: () => removeChip(n) }))));
}
function removeChip(n) {
	if (conv === null) return;
	const d = draftOf(conv);
	d.ctx = d.ctx.filter((x) => x !== n);
	outcome.delete(conv);
	scheduleSave(conv); paintChips(); paintState();
	P.focus({ preventScroll: true });
}

/** The field's measuring copy: an unseen textarea of the same class and width (shell.css .composer-measure), so measuring the
 *  text never changes the live field's size, and the transcript above it (whose scroll place a shrink-then-grow could clamp)
 *  never moves while the owner types. */
let M = null;
/** Grow the field with its text: MIN_ROWS to MAX_ROWS lines (the rows attribute; no inline style on the field). A hidden field
 *  measures nothing and keeps its rows until it is shown and focused or typed in. */
function grow() {
	if (!P) return;
	if (!P.value) { P.rows = MIN_ROWS; return; }
	if (!P.clientWidth) return;
	if (!M) {
		M = h("textarea", { class: `${P.className} composer-measure`, rows: "1", tabindex: "-1", "aria-hidden": "true", disabled: true });
		P.after(M);
	}
	const cs = getComputedStyle(P);
	M.style.setProperty("width", cs.width); // (the CSSOM, allowed by the CSP; the copy is never seen)
	M.value = P.value;
	const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
	const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
	const need = Math.ceil((M.scrollHeight - pad) / lh - 0.05);
	// Final review C5 (A11Y-12, Codex 003-05): the field never takes more than a quarter of the window's height (at least MIN_ROWS),
	// so on a short window or at 200 % zoom a long draft leaves the transcript usable room; past that the field scrolls.
	const cap = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor((innerHeight * 0.25 - pad) / lh)));
	P.rows = Math.max(MIN_ROWS, Math.min(cap, need));
}

// ---- the open conversation -----------------------------------------------------------------------------------------------------
/**
 * Point the composer at a conversation (chat.js calls it through hooks.setComposerFor whenever one opens). The field's text is
 * kept in the conversation it was typed in (saved at once on a switch); the new conversation's draft, chips and send state are
 * shown. A read-only conversation (incident-*, explain-*) disables the field and the button, with its line as the placeholder.
 */
export function setComposerFor(name) {
	if (!P) return;
	syncField();
	// Leaving a conversation saves its draft at once (a save still due for it, or a value set by code that fired no input event).
	if (conv !== null && conv !== name) { if (saveConv === conv) flushSave(); else persist(conv); }
	conv = name;
	const line = readOnlyLine(name);
	P.disabled = Boolean(line);
	P.placeholder = line ?? PLACEHOLDER;
	P.value = line ? "" : draftOf(name).text;
	paintChips(); paintState(); grow();
}

// ---- sends ---------------------------------------------------------------------------------------------------------------------
/** The text the owner typed for a pending send (its wire text without the chips' "About:" line). */
const typedOf = (p) => p.text.slice(wireText(p.ctx, "").length);

/**
 * The conversation's newest entry id NOW, as the floor of a send's `after` (fix round 1, review Important 1): only an entry newer
 * than it can be the send's own, so an earlier message with the same text ("continue", "yes") never settles it, even when this
 * page's stream has delivered nothing of the conversation yet, or has not yet delivered the entry of an earlier send of the same
 * text that the agent already accepted. Read from the agent (the older-entries route, newest one); never below what this page has
 * seen. A conversation the agent does not know (404, a new name) has no entries: its floor is what this page has seen, or 0.
 * Any other failure throws: the send is then not made.
 */
async function floorOf(c) {
	const seen = newest.get(c) ?? 0;
	try {
		const j = await api(`/api/conversations/${encodeURIComponent(c)}/entries?before=${NEWEST_BEFORE}&limit=1`, { timeoutMs: FLOOR_TIMEOUT_MS });
		const ids = (Array.isArray(j?.entries) ? j.entries : []).map((e) => e?.id).filter(Number.isSafeInteger);
		return Math.max(seen, ...ids);
	} catch (e) {
		if (e instanceof ApiError && e.status === 404) return seen;
		throw e;
	}
}
/** Remember that entry `id` settled a send in conversation `c` (at most USED_MAX ids per conversation, the newest kept). */
function markUsed(c, id) {
	let set = used.get(c);
	if (!set) used.set(c, (set = new Set()));
	set.add(id);
	if (set.size > USED_MAX) set.delete(Math.min(...set));
}
/** Is entry `e` the pending send `p` of conversation `c`: its own user entry (drafts.js isOwnEntry), and not one that has already
 *  settled another send? */
const claims = (c, e, p) => isOwnEntry(e, p) && !used.get(c)?.has(e.id);

/** Send the open conversation's draft (Enter, the send button). Nothing happens while a send of it is out or unknown. The
 *  conversation's newest entry is read first (floorOf): if that read fails, nothing is sent and the line says why. */
async function send() {
	const c = conv;
	if (c === null || readOnlyLine(c) || preparing.has(c)) return;
	syncField();
	const d = draftOf(c);
	if (d.pending) { paintState(); return; } // one at a time: Check or Retry the one already out
	const text = d.text.trim(), ctx = [...d.ctx];
	if (!text) return;
	preparing.add(c); outcome.delete(c); checks.delete(c);
	paintState();
	let after;
	try { after = await floorOf(c); }
	catch (e) {
		preparing.delete(c);
		outcome.set(c, { note: `not sent: the conversation could not be read (${String(e?.message ?? e).replace(/[\u0000-\u001f\u007f]/g, " ")})` });
		if (c === conv) paintState();
		return;
	}
	preparing.delete(c);
	d.pending = { request_id: crypto.randomUUID(), text: wireText(ctx, text), ctx, state: "sending", after };
	lastSent.set(c, d.pending.text);
	await post(c);
}

/** POST a conversation's pending send (a first send or a Retry: the same request id and text) and settle it from the answer. */
async function post(c) {
	const d = draftOf(c), p = d.pending;
	if (!p || inflight.has(c)) return;
	p.state = "sending"; inflight.set(c, p.request_id);
	persist(c); // stored with its request id BEFORE the POST: a reload while it is out shows it as unknown
	let failure = null;
	try { await sendMessage(p.text, { conv: c, requestId: p.request_id, timeoutMs: POST_TIMEOUT_MS }); }
	catch (e) { failure = e ?? new Error("failed"); }
	if (inflight.get(c) === p.request_id) inflight.delete(c);
	if (draftOf(c).pending?.request_id !== p.request_id) return; // settled meanwhile (the stream's user entry)
	if (!failure) { accept(c); return; }
	if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
		// The agent answered and refused it: definitely not recorded. The text stays; the line says why.
		delete d.pending;
		outcome.set(c, { note: `not sent: ${String(failure.message).replace(/[\u0000-\u001f\u007f]/g, " ")}` });
	} else p.state = "unknown";
	persist(c);
}

/** A conversation's pending send arrived: clear what was sent from the field (keeping text typed since) and its chips (unless
 *  they changed meanwhile), and say accepted. */
function accept(c) {
	const d = draftOf(c), p = d.pending;
	if (!p) return;
	if (inflight.get(c) === p.request_id) inflight.delete(c);
	if (c === conv) syncField();
	d.text = nextDraftText(d.text, typedOf(p));
	if (d.ctx.length === p.ctx.length && d.ctx.every((x, i) => x === p.ctx[i])) d.ctx = [];
	delete d.pending;
	checks.delete(c);
	outcome.set(c, "accepted");
	lastSent.set(c, p.text);
	if (c === conv) { P.value = d.text; paintChips(); grow(); }
	persist(c);
}

/** Check: read the conversation's entries after the send (pages of CHECK_PAGE) for its user entry. Found → accepted; not found
 *  → the line says so and Retry stays offered. A conversation the agent does not know (404) has not got it either. */
async function check(c) {
	const p = draftOf(c).pending;
	if (!p || inflight.has(c) || checks.get(c) === true) return;
	checks.set(c, true); paintState();
	let found = false, err = null;
	try {
		let from = p.after;
		for (let i = 0; i < CHECK_PAGES && !found; i++) {
			const j = await api(`/api/conversations/${encodeURIComponent(c)}/entries?after=${from}&limit=${CHECK_PAGE}`, { timeoutMs: CHECK_TIMEOUT_MS });
			const list = Array.isArray(j?.entries) ? j.entries : [];
			const own = list.find((e) => claims(c, e, p));
			if (own) { found = true; markUsed(c, own.id); }
			const last = list.at(-1)?.id;
			if (list.length < CHECK_PAGE || !Number.isSafeInteger(last) || last <= from) break;
			from = last;
		}
	} catch (e) { if (!(e instanceof ApiError && e.status === 404)) err = String(e?.message ?? e).replace(/[\u0000-\u001f\u007f]/g, " "); }
	if (draftOf(c).pending?.request_id !== p.request_id) { checks.delete(c); if (c === conv) paintState(); return; } // settled meanwhile
	if (found) { accept(c); return; }
	checks.set(c, err ? `check failed: ${err}` : LINES.notFound);
	if (c === conv) paintState();
}

/** Retry: the same request id and text again. */
function retry(c) {
	if (!draftOf(c).pending || inflight.has(c)) return;
	checks.delete(c);
	post(c);
}

/**
 * A transcript entry of conversation `c` that chat.js has just shown (or kept for its view): remember the newest id (a send's
 * `after`) and the last user message (Up), and settle a pending send whose user entry this is. chat.js tells the subscribers
 * (chat-logic onEntries) only once per id, so a reconnect's replay does nothing here either.
 */
export function noteUserEntry(c, e) {
	if (Number.isSafeInteger(e?.id)) newest.set(c, Math.max(newest.get(c) ?? 0, e.id));
	if (e?.role === "user" && e.kind !== "pi.compaction" && typeof e.text === "string") lastSent.set(c, e.text);
	const p = draftOf(c).pending;
	if (p && claims(c, e, p)) { markUsed(c, e.id); accept(c); }
}

// ---- askAbout (fleet selection bar, inspector, the 3D card, incident reports, explanations) ---------------------------------------
/**
 * Add these VMs (or a scope such as "the host") as context chips of the draft, show the Agent pane and focus the field; `text`, when
 * given, goes into the field after what is there. From a read-only conversation the question goes to ops. Never sends: the owner
 * reads it and sends it (the chips become the message's first line, "About: a, b").
 */
export function askAbout(names, text) {
	const list = Array.isArray(names) ? names.filter((n) => typeof n === "string" && n.length) : [];
	if (!list.length || !P) return;
	setDockMode("agent");
	// I4: a read-only conversation (incident-*, explain-*) has a disabled composer: the question goes to ops instead. Judged by the
	// composer itself (what the owner sees) as well as by the open conversation's name.
	if (P.disabled || readOnlyLine(currentConversation())) openConversation("ops");
	const c = conv, d = draftOf(c);
	for (const n of list) if (!d.ctx.includes(n) && d.ctx.length < CTX_MAX) d.ctx.push(n);
	if (typeof text === "string" && text) { const v = P.value.trim(); P.value = v ? `${v}\n${text}` : text; }
	syncField();
	outcome.delete(c);
	scheduleSave(c); paintChips(); paintState(); grow();
	P.focus(); P.setSelectionRange(P.value.length, P.value.length);
}

/** Stop writing drafts on this page and forget its copies (a sign-out here or in another tab). */
function stopWriting() {
	closed = true;
	clearTimeout(saveTimer); saveTimer = 0; saveConv = null;
	mem.clear();
}
/** Sign-out (shell.js, before the logout POST): forget every draft, here and in storage, tell the other tabs (the marker), and
 *  write nothing more. */
export function clearDrafts() {
	stopWriting();
	try { localStorage.setItem(SIGNED_OUT_KEY, String(Date.now())); } catch { /* blocked storage: no drafts were stored either */ }
	drafts.clearAll();
}
/**
 * Another tab changed the stored drafts (a storage event; final review C3, ST-9). A sign-out there stops this page's writes. Any
 * other change: this page's copies of conversations with no send of ITS OWN out now are dropped (read from storage again when next
 * used), so a stale pending send held here is never written back over the other tab's accepted state. The open conversation keeps
 * the field's text (unsaved typing is never replaced) but takes its pending send from storage: gone there, it is gone here.
 */
function onStorage(ev) {
	if (ev.key === SIGNED_OUT_KEY) { if (ev.newValue) stopWriting(); return; }
	if (closed || (ev.key !== DRAFT_KEY && ev.key !== null)) return; // (key null: the whole store was cleared)
	for (const c of [...mem.keys()]) {
		if (inflight.has(c) || preparing.has(c)) continue; // this page's own send is out: its state is this page's
		if (c !== conv) { mem.delete(c); continue; }
		const d = mem.get(c), stored = drafts.get(c);
		const want = stored?.pending ? { ...stored.pending, state: "unknown" } : null;
		if ((d.pending?.request_id ?? null) === (want?.request_id ?? null)) continue;
		if (want) d.pending = want; else delete d.pending;
		checks.delete(c);
		paintState();
	}
}

// ---- start ---------------------------------------------------------------------------------------------------------------------
/** Wire the composer (app.js calls it before initChat, which opens the first conversation through hooks.setComposerFor). */
export function initComposer() {
	P = $("#prompt");
	PLACEHOLDER = P.placeholder;
	hooks.setComposerFor = setComposerFor;
	hooks.askAbout = askAbout;
	onEntries((c, list) => { for (const e of list) noteUserEntry(c, e); });
	$("#composer").addEventListener("submit", (ev) => { ev.preventDefault(); send(); });
	P.addEventListener("keydown", (ev) => {
		if (ev.isComposing) return;
		if (ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) { ev.preventDefault(); $("#composer").requestSubmit(); return; }
		// Up in an empty field recalls the last message sent in this conversation (once there is something, Up moves the caret).
		if (ev.key === "ArrowUp" && !P.value && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey && conv !== null && lastSent.has(conv)) {
			ev.preventDefault();
			P.value = lastSent.get(conv);
			syncField(); scheduleSave(conv); grow();
			P.setSelectionRange(P.value.length, P.value.length);
		}
	});
	P.addEventListener("input", () => {
		if (conv === null || readOnlyLine(conv)) return;
		syncField();
		if (outcome.get(conv) !== undefined) { outcome.delete(conv); paintState(); } // a new draft: the last send's line goes
		scheduleSave(conv); grow();
	});
	P.addEventListener("focus", grow); // a field shown after it was filled while hidden
	$("#send-check").addEventListener("click", () => { if (conv !== null) check(conv); });
	$("#send-retry").addEventListener("click", () => { if (conv !== null) retry(conv); });
	// A save still due when the page goes away (a reload within 300 ms of typing) is written now.
	addEventListener("pagehide", () => { if (saveTimer) flushSave(); });
	addEventListener("storage", onStorage); // another tab: a sign-out, or drafts it wrote (C3)
}
