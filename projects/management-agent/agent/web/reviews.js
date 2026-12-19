// reviews.js: the reviews tray (Atlas phase 1 Task 5; spec §4.1 and §12, 001-05; ruling T5-a).
//
// What it owns:
//   #reviews-btn   the header's reviews button: "reviews · N" (N = plans waiting for the owner). It REPLACED Task 4's
//                  #approval-tag (one header item, not two): a chip of the status row (#status-tags, data-rank 10), so
//                  runtime.js folds it last with the window and the lock. It stays on show with 0 pending ("reviews · 0",
//                  muted), because the tray also holds Stop, Revoke and Withdraw. A click opens the tray; it never switches
//                  the dock.
//   #reviews-tray  a non-modal popover under the button (a disclosure: aria-expanded, Esc closes it and the focus returns to
//                  the button, a pointerdown outside closes it). It holds the currency line ("current broker record, read
//                  HH:MM:SS"; after a failed read, when that was and when the last good read was), a note line (openReview's
//                  answer) and #approvals: the open delegated windows, the plans waiting (approvals.js planCard), the running
//                  host plans (runningCard, with Stop) and "recent decisions" (recentBlock), as before Task 5.
//   #review-strip  one line at the top of the Agent dock: "1 review waiting: <summary> → open" ("no reviews waiting" when
//                  none). Its row is reserved (a fixed height in shell.css), so the transcript never moves when it changes.
//
// Cards are keyed by plan id + digest (approvals.js planKey). A card whose key and contents are unchanged is KEPT across
// refreshes (the focus and a half-read card survive the 10 s read); a card whose digest changed is replaced by a new one that
// says "changed since this page first read it" with both digests' first 8 hex (the first digest this page saw for the plan id,
// not the owner opening the card: final review E5, TRI-13); the note stays on the card while the plan is pending. A card with a deny in flight is always kept (approvals.busy).
//
// Reads: refreshReviews({ list, windows }) is what the scheduler's jobs call (app.js: "approvals" every 10 s with the list only,
// "delegations" every 30 s with the windows only), and what an act calls through hooks.renderApprovals (both). The tray adds
// no read of its own: opening it shows the last read; openReview(id) re-reads once, because a plan chip must open the CURRENT
// broker record. Safety: every broker string is set as text; there is no approve button anywhere and the only link is
// approvals.js's broker-window link, built only for a plan id matching PLAN_ID_RE.

import { $, $$, h, api, hooks, PLAN_ID_RE, reducedMotion, disclosure, READ_TIMEOUT_MS } from "./core.js";
import { plainLine } from "./richtext.js";
import { approvals, planCard, planKey, runningCard, windowCard, recentBlock, loadWindows, repaintVerification, FOOT_CACHED } from "./approvals.js";
import { authority, notePlans, plansView, sourceLine, allGood, plansShapeOk, UNREADABLE, hhmmOf } from "./authority.js";

const hhmmss = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 8);
/** One line of text: control characters replaced and bidi controls shown as visible escapes (final review D6, SEC-3; the strip
 *  shows a broker summary, which can carry model-chosen text, on one line). */
const oneLine = plainLine;

/** The tray's own state: the first digest seen per pending plan id (the "changed since this page first read it" rule); the last
 *  recent list drawn (to keep its block); the read sequence (seq: reads started, taken: the newest read whose answer was kept).
 *  When the list was last read well and when a read last failed live in authority.js's plans record (P.readAt, P.failedAt), the
 *  one model every reader of the plans waiting uses (Atlas Task 19, Codex 004-01). */
const rv = { first: new Map(), recentSig: null, seq: 0, taken: 0 };
const P = authority.plans;
/** Tell the other readers (the scene, the evidence) when the plans' state or count changed (no request is made by any listener). */
let plansSig = null;
function plansChanged() {
	const v = plansView(), sig = JSON.stringify([v.state, v.count, v.last?.count ?? null]);
	if (sig !== plansSig) { plansSig = sig; document.dispatchEvent(new Event("vmh:shared")); }
}
let showTray = () => {};

// ---- the currency line, the note, the header button and the strip ----------------------------------------------------------------
/** "the broker record could not be read at HH:MM:SS; last good read HH:MM:SS" (or "no good read yet"): the words a failed read
 *  puts on the currency line, the header button's title, the strip and openReview's note (final review A1, TRI-7). */
const failedWords = () => `the broker record could not be read at ${hhmmss(P.failedAt)}${P.why ? ` (${P.why})` : ""}; ${P.readAt !== null ? `last good read ${hhmmss(P.readAt)}` : "no good read yet"}`;
function paintCurrency() {
	const el = $("#reviews-tray .reviews-currency"); if (!el) return;
	// (A1: the delegated windows' own failed read is named too: their cards stay as the last good read listed them)
	const win = approvals.windowsFailedAt !== null ? `; delegated windows not read since ${approvals.windowsReadAt !== null ? hhmmss(approvals.windowsReadAt) : "the page opened"}${approvals.windowsWhy ? ` (${approvals.windowsWhy})` : ""}` : "";
	const text = (P.failedAt !== null ? failedWords()
		: P.readAt !== null ? `current broker record, read ${hhmmss(P.readAt)}` : "broker record not read yet") + win;
	if (el.textContent !== text) el.textContent = text;
	el.classList.toggle("warn", P.failedAt !== null || Boolean(win));
}
function setNote(text) { const n = $("#reviews-tray .reviews-note"); if (n) { n.textContent = oneLine(text); n.hidden = !text; } }
/** "reviews · N": text changed only when it differs (runtime.js lays the row out again on every text change) and classes
 *  toggled, never replaced (runtime.js marks a folded chip with chip-off). */
/** The header button. After a failed list read (final review A1, ST-1) it says "reviews · unknown" (warn; ruling P5-E: one word
 *  for a failed authority read across the chips, "lock · unknown", "window · unknown") and its title says when the read failed and
 *  what the last good read listed: the last count is never shown as if current. While failed or not read yet ("reviews · …") it
 *  carries data-auth-unknown, so runtime.js never folds it into +N (ruling P5-B). */
function paintButton(n) {
	const b = $("#reviews-btn"); if (!b) return;
	const failed = P.failedAt !== null;
	// (Task 22, carried from Task 19's review: before the first list read has answered the count is not known, so it says "…",
	// never a 0 that would read as "nothing waits")
	const never = !failed && P.readAt === null;
	const t = failed ? "reviews · unknown" : never ? "reviews · …" : `reviews · ${n}`;
	// (the mark first: the text change below lays the header row out again, and the fold step reads the mark)
	if (b.hasAttribute("data-auth-unknown") !== (failed || never)) b.toggleAttribute("data-auth-unknown", failed || never);
	if (b.textContent !== t) b.textContent = t;
	b.classList.toggle("warn", failed || n > 0); b.classList.toggle("muted", !failed && n === 0);
	const title = failed ? `${failedWords()}${P.readAt !== null ? ` (${n} waiting then)` : ""}` : never ? "The plans waiting have not been read yet"
		: n ? `${n} plan${n === 1 ? "" : "s"} waiting for your decision (approve in the broker window; deny here)` : "No plan waits for your decision: running plans, windows and recent decisions are in the tray";
	if (b.title !== title) b.title = title;
}
/**
 * The dock's strip. Rebuilt only when what it says changed (final review D2, TRI-8: it is a status region, and its "→ open" keeps
 * the keyboard focus across the 10 s reads). After a failed list read it says "reviews not read since HH:MM:SS" with the last good
 * read's count, never "no reviews waiting" as if current (A1).
 */
function paintStrip(pending) {
	const s = $("#review-strip"); if (!s) return;
	const n = pending.length, failed = P.failedAt !== null, never = !failed && P.readAt === null;
	const sig = JSON.stringify([failed ? P.readAt : null, failed, never, n, n ? oneLine(pending[0].summary) : null]);
	if (s.__sig === sig) return;
	s.__sig = sig;
	// Task 22 (Codex 004-07): a rebuild replaces "→ open" with a new button; a keyboard focus on the old one (or on the strip, where
	// it was put when the list emptied) is given back to the new one, so the 10 s reads never drop it to the page's body.
	const had = s.contains(document.activeElement);
	s.classList.toggle("empty", !n && !failed && !never);
	s.classList.toggle("failed", failed);
	const open = () => h("button", { type: "button", class: "btn ghost rs-open", "aria-controls": "reviews-tray", onclick: () => showTray(true) }, "→ open");
	if (failed) s.replaceChildren(h("span", { class: "rs-count", text: P.readAt !== null ? `reviews not read since ${hhmmss(P.readAt)} (${n} waiting then) ` : "reviews not read yet: the broker record could not be read " }), open());
	// (no pending item is left: when the focus was here it moves to the strip itself (tabindex -1, not a tab stop), and the strip
	// says why the control it was on has gone)
	// (Task 22: before the first list read has answered nothing is claimed, as the header's "reviews · …")
	else if (never) s.replaceChildren(h("span", { class: "hint", text: "reviews not read yet" }));
	else if (!n) s.replaceChildren(h("span", { class: "hint", text: had ? "no reviews waiting: the review that was here has left the list" : "no reviews waiting" }));
	else s.replaceChildren(
		h("span", { class: "rs-count", text: `${n} review${n === 1 ? "" : "s"} waiting: ` }),
		h("span", { class: "rs-summary", title: oneLine(pending[0].summary), text: oneLine(pending[0].summary) }),
		" ", open());
	if (!had) return;
	const o = s.querySelector(".rs-open");
	if (o) o.focus({ preventScroll: true });
	else { s.tabIndex = -1; s.focus({ preventScroll: true }); }
}

// ---- drawing ------------------------------------------------------------------------------------------------------------------------
/** A pending card's contents apart from its key: a kept card is rebuilt when any of these change (the quiet-hours start, the
 *  expiry, the resolved arguments). */
const sig = (p) => JSON.stringify([p.summary, p.verb, p.resolved ?? null, p.starts ?? null, p.expires ?? null, p.key ?? null, p.created ?? null]);
/** Replace the box's children only when the list of nodes differs: moving a kept node out and back would drop its focus. */
function setKids(box, kids) {
	const now = [...box.children];
	if (now.length === kids.length && now.every((n, i) => n === kids[i])) return;
	box.replaceChildren(...kids);
}
/**
 * Mark a plan card (pending or running) as from the last good list read at `at` (ms), or clear the mark (`at` null). While marked:
 * the card's label reads "| approval needed at the last good read HH:MM" ("| running at …"), a note above its controls says the
 * broker record could not be read since and the plan may have changed or been decided, and the card's accessible name says the
 * same. Every change is made only when the text differs, so a kept card is never rebuilt and its focus stays.
 */
function markCached(card, at) {
	const running = card.classList.contains("running"), base = running ? "| running" : "| approval needed";
	const lab = card.querySelector(":scope > .label"), when = at === null ? null : hhmmOf(at);
	const want = when === null ? base : `${base} at the last good read ${when}`;
	if (lab && lab.textContent !== want) lab.textContent = want;
	// (Task 26, ruling R7-C: while marked, the recorded deadline as a time instead of the live countdown, and the footer in the past
	// tense; a good read puts the countdown and the footer back. In place: the card and its focus are kept.)
	const live = card.querySelector(":scope > .row .dl-live"), rec = card.querySelector(":scope > .row .dl-rec"), foot = card.querySelector(":scope > .row .dl-foot");
	if (live && live.hidden !== (when !== null)) live.hidden = when !== null;
	if (rec && rec.hidden !== (when === null)) rec.hidden = when === null;
	if (foot) { const f = when === null ? foot.dataset.live ?? "" : FOOT_CACHED; if (foot.textContent !== f) foot.textContent = f; }
	let note = card.querySelector(":scope > .cached-note");
	if (when === null) { if (card.hasAttribute("aria-label")) card.removeAttribute("aria-label"); note?.remove(); return; }
	const summary = oneLine(card.querySelector(":scope > .summary")?.textContent ?? "");
	const name = `${running ? "running" : "approval needed"} at the last good read ${when}: ${summary} (${card.dataset.plan}); the broker record could not be read since, so it may have changed`;
	if (card.getAttribute("aria-label") !== name) card.setAttribute("aria-label", name);
	const text = `From the last good read ${when}: the broker record could not be read since${P.failedAt !== null ? ` (${hhmmOf(P.failedAt)})` : ""}; this plan may have changed or been decided.`;
	if (!note) { note = h("div", { class: "cached-note", role: "note" }); const before = card.querySelector(":scope > .row"); card.insertBefore(note, before ?? null); }
	if (note.textContent !== text) note.textContent = text;
}
/** The tray's sources (Atlas Task 19, Codex 004-02): the plans list and the delegated windows, each with its last good read, its
 *  newest failure and (windows) the reason a failure is known by. */
const sources = () => [{ label: "approvals", readAt: P.readAt, failedAt: P.failedAt, reason: P.why ?? null },
	{ label: "delegations", readAt: approvals.windowsReadAt, failedAt: approvals.windowsFailedAt, reason: approvals.windowsWhy ?? null }];
/** Draw the tray's body from list `a` (null: no good list read yet, drawn as an empty list that is NOT assured). */
function draw(a) {
	// (Task 23: refreshReviews keeps only answers of the list's shape, plansShapeOk; the list checks here are a last guard, so a
	// wrong type can never throw half-way through a redraw)
	if (a) { approvals.last = a; approvals.pending = Array.isArray(a.pending) ? a.pending : []; approvals.recent = Array.isArray(a.recent) ? a.recent : []; }
	a ??= { pending: [], recent: [], running: [] };
	hooks.approvalsChanged?.(a);
	const box = $("#approvals");
	paintButton(approvals.pending.length);
	paintStrip(approvals.pending);
	if (!box) return;
	// "changed since this page first read it": the first digest seen per pending plan id; ids that left the list are forgotten.
	const ids = new Set(approvals.pending.map((p) => p.id));
	for (const id of [...rv.first.keys()]) if (!ids.has(id)) rv.first.delete(id);
	const old = new Map($$(":scope > article.plan[data-key]", box).map((c) => [c.dataset.plan, c]));
	const cards = approvals.pending.map((p) => {
		const key = planKey(p), d8 = key.slice(key.lastIndexOf(":") + 1);
		if (!rv.first.has(p.id)) rv.first.set(p.id, d8);
		const c = old.get(p.id);
		if (c && approvals.busy.has(p.id)) return c; // a deny in flight: keep the card and its outcome line
		if (c && c.dataset.key === key && c.__sig === sig(p)) return c;
		const card = planCard(p, { changedFrom: rv.first.get(p.id) });
		card.__sig = sig(p);
		return card;
	});
	// Running host plans come after the approval cards. A card already on the page is kept (its job lines, timer and any Stop
	// answer stay); only its status tag is refreshed.
	const keptRun = new Map($$(":scope > article.plan.running", box).map((c) => [c.dataset.plan, c]));
	const runCards = (Array.isArray(a.running) ? a.running : []).map((p) => { const c = keptRun.get(p.id); if (!c) return runningCard(p); const st = $(".status", c); if (st.textContent !== p.status) st.textContent = p.status; return c; });
	// Task 23 (hypothesis 3, ruling R5-C): while the newest list read failed, every plan card (pending and running) is from the last
	// good read and says so on the card itself, so a card read after the tray's warning has scrolled out of view still says it is
	// historical. Patched onto kept cards in place (never part of their signature): a rebuild would drop the focus, a deny in
	// flight and the outcome lines.
	const plansCachedAt = P.failedAt !== null && P.readAt !== null ? P.readAt : null;
	for (const c of [...cards, ...runCards]) markCached(c, plansCachedAt);
	// Open delegated windows first; a window card whose contents are unchanged is kept (its Revoke keeps the focus).
	const keptWin = new Map($$(":scope > article.plan.window", box).map((c) => [c.dataset.window, c]));
	// (Task 19: while the newest windows read failed, each card is from the last good read and says so: "open at the last good
	// read HH:MM", never plain "open"; the time is part of the card's signature, so the label changes both ways.)
	const cachedAt = approvals.windowsFailedAt !== null ? approvals.windowsReadAt : null;
	const winCards = approvals.windows.map((w) => {
		const ws = JSON.stringify([w.conversation, w.vms, w.note ?? null, w.end, cachedAt]), c = keptWin.get(w.id);
		if (c && c.__sig === ws) return c;
		const card = windowCard(w, { cachedAt }); card.__sig = ws; return card;
	});
	// Recent decisions: kept while the broker's list is unchanged (the details' open state and a Withdraw's focus stay).
	const rs = JSON.stringify(approvals.recent);
	let recent = $(":scope > .recent-plans", box);
	if (!recent || rs !== rv.recentSig) {
		const open = recent?.open;
		recent = recentBlock(approvals.recent);
		if (recent && open) recent.open = true;
		rv.recentSig = rs;
	}
	// Task 19 (Codex 004-02): the assurance "Nothing waits for you" only when EVERY source the tray summarises answered well at
	// its latest read. A failed source puts "Could not read <source> · last good HH:MM" at the top instead (kept as one node while
	// its words are unchanged), and an empty tray that is not assured says only what is known.
	const src = sources(), lines = src.map((x) => sourceLine(x)).filter(Boolean), good = allGood(src);
	const unreadText = lines.join("\n");
	let unread = null;
	if (lines.length) {
		unread = $(":scope > .reviews-unread", box);
		if (!unread || unread.__text !== unreadText) { unread = h("div", { class: "callout warn reviews-unread", role: "status" }, lines.map((l) => h("div", { text: l }))); unread.__text = unreadText; }
	}
	// Task 22 (carried from Task 19's review): a source that has never answered (no good read, no failure yet) is NAMED, also when
	// the other source failed: "Not read yet: approvals, delegations".
	const unanswered = src.filter((x) => x.readAt === null && x.failedAt === null).map((x) => x.label);
	const notReadText = unanswered.length ? `Not read yet: ${unanswered.join(", ")}` : "";
	let notRead = null;
	if (notReadText) { notRead = $(":scope > .reviews-notread", box); if (!notRead || notRead.textContent !== notReadText) notRead = h("div", { class: "hint reviews-notread", text: notReadText }); }
	const empty = !winCards.length && !cards.length && !runCards.length && !recent;
	const emptyText = good ? "Nothing waits for you: no plan pending or running, and no delegated window open." : "";
	let none = null;
	if (empty && emptyText) { none = $(":scope > .reviews-empty", box); if (!none || none.textContent !== emptyText) none = h("div", { class: "hint reviews-empty", text: emptyText }); }
	setKids(box, [...(unread ? [unread] : []), ...(notRead ? [notRead] : []), ...(empty ? (none ? [none] : []) : [...winCards, ...cards, ...runCards, ...(recent ? [recent] : [])])]);
	repaintVerification(box);
}

/**
 * Re-read and redraw. `opts.list` (default true) re-reads the broker's list; `opts.windows` (default true) re-reads the open
 * windows. The scheduler's jobs re-read one each and draw from the other's last answer; an explicit act re-reads both. A failed
 * list read keeps the cards as they are and says so on the currency line, the header button and the strip (with the last good
 * read's time). → true when the list on show is current (no failed read newer than the last good one).
 */
export async function refreshReviews(opts = {}) {
	const list = opts.list !== false, windows = opts.windows !== false;
	if (list) {
		// Reads may overlap (the 10 s job, the 30 s windows job, an act, a parked tool, the scene's refresh) and answer out of
		// order: only an answer newer than the last one taken is kept, so an older answer never draws over a newer one.
		const my = ++rv.seq;
		// Task 23 (Codex 005-01): only an answer of the list's shape (an object whose pending is a list) is a good read; anything
		// else, or a body that did not parse, is a failed read with the reason "unreadable answer" (the cards stay as the last good
		// read drew them, the count is unknown, never a known 0).
		let got = null, ok = false, why = null;
		try {
			got = await api("/api/approvals", { timeoutMs: READ_TIMEOUT_MS }); // (C1/ST-5: a hung read ends, the job reads again)
			ok = plansShapeOk(got); if (!ok) why = UNREADABLE;
		} catch (e) { why = e?.unreadable ? UNREADABLE : null; }
		if (ok) {
			if (my > rv.taken) { rv.taken = my; approvals.last = got; notePlans(true, got.pending.length); }
			// Task 23 (Codex 005-06, success twin): draw as soon as the list has answered, so a new plan (or an empty list's
			// assurance withdrawn by a failed windows read) never waits up to the windows read's time limit; drawn again below.
			// (final review 2, T6, Task 23 Minor 4: an OLDER good read that lands after a newer one draws too, ON PURPOSE: it draws
			// approvals.last, the newest answer taken, never its own `got`, so the redraw is harmless and keeps one draw path; do not
			// "fix" it by skipping the draw, which would leave a failed windows read's assurance on screen until the next read)
			paintCurrency(); draw(approvals.last); plansChanged();
		} else {
			// A newer failure also takes the sequence (TRI-7): an OLDER read answering after it can no longer clear it and say
			// "current". The button and the strip say the read failed (A1); the cards stay as the last good read drew them.
			if (my > rv.taken) { rv.taken = my; notePlans(false, 0, Date.now(), undefined, why); paintCurrency(); paintButton(approvals.pending.length); paintStrip(approvals.pending); plansChanged(); }
			// Task 23 (Codex 005-06): redraw the body at once, BEFORE the windows read, so an assurance ("Nothing waits for you") drawn
			// by an earlier good read goes as soon as the list read fails (draw() withholds it unless every source's latest read was
			// good), and the cards get their "last good read" marks; then again after the windows read.
			paintCurrency(); draw(approvals.last);
			if (windows) await loadWindows();
			// Task 19 (Codex 004-02): redraw the body too, so an assurance drawn by an earlier good read does not stay on show (and a
			// first-load failure, with no list at all, says what could not be read).
			paintCurrency(); draw(approvals.last);
			// Task 16 carry (final re-review): this failure counts only while it is the CURRENT state. An OLDER read that fails after
			// a newer one answered well (my <= rv.taken) changed nothing: the list on show is that newer read's, current, so the
			// caller (openReview) must not report a failure stamped with no time (P.failedAt null) and must focus the card.
			return P.failedAt === null;
		}
	}
	if (windows) await loadWindows();
	paintCurrency();
	// The list as it stands NOW (after the awaits): a windows-only refresh must not draw a list it took before a newer read
	// landed (it would put a stale count back on the button).
	// (Task 19: drawn even before the first list read, so a windows failure or a not-yet-read list never leaves an assurance up.)
	draw(approvals.last);
	plansChanged();
	return P.failedAt === null; // (true: the list on show is the newest read's)
}

/**
 * Open the tray on one plan: re-read the broker's list, then move the focus to its card (pending or running), or say
 * "p-… is no longer pending (<status>)" when the broker lists it under recent decisions, or "p-… is not in the current list".
 * When the re-read fails, it says so instead (and that the card on show, if any, is from the last good read).
 * The id is checked against PLAN_ID_RE first (it may come from model text): anything else only says "not a plan id", and no
 * selector is ever built from it.
 */
export async function openReview(planId) {
	const id = String(planId ?? "");
	showTray(true);
	if (!PLAN_ID_RE.test(id)) { setNote("not a plan id"); return; }
	setNote("");
	const current = await refreshReviews();
	const card = $$("#approvals > article.plan").find((c) => c.dataset.plan === id);
	// Final review A1 / TRI-7 (Codex H3): when the re-read failed, nothing here is the CURRENT broker record. A card from the last
	// good read is shown (scrolled to) but not focused as if current, and the note says what is known; no "no longer pending".
	if (!current) {
		if (card) card.scrollIntoView({ block: "nearest" });
		setNote(`${failedWords()}: ${card ? `this card of ${id} is from that read and may have changed` : `not known whether ${id} is pending`}`);
		return;
	}
	if (card) { card.scrollIntoView({ block: "nearest" }); card.focus({ preventScroll: true }); return; }
	const r = approvals.recent.find((p) => p?.id === id);
	setNote(r ? `${id} is no longer pending (${String(r.status ?? "unknown")})` : `${id} is not in the current list`);
}

/** Pulse the header button once (a parked change tool is waiting; app.js calls it on the change INTO sleeping only). One CSS
 *  animation; none at all while motion is off or reduced. A pulse already running is not restarted. */
export function pulseOnce() {
	const b = $("#reviews-btn");
	if (!b || reducedMotion() || b.classList.contains("pulse")) return;
	b.classList.add("pulse");
	const end = () => b.classList.remove("pulse");
	b.addEventListener("animationend", end, { once: true });
	setTimeout(end, 2000); // (in case the animation never ran: a folded chip is not displayed)
}

/** The tray's state for other modules and tests. */
export const reviewState = () => ({ pending: approvals.pending.length, readAt: P.readAt, failedAt: P.failedAt });

/** Anchor the tray under the button: its right edge under the button's (the folded button: under +N). */
function place() {
	const tray = $("#reviews-tray"), top = tray?.offsetParent;
	if (!tray || !top) return;
	const b = $("#reviews-btn"), anchor = b && b.getClientRects().length ? b : $("#chip-more") ?? b;
	const right = Math.max(8, top.getBoundingClientRect().right - (anchor?.getBoundingClientRect().right ?? 0));
	tray.style.setProperty("--tray-right", `${Math.round(right)}px`);
}

/** Wire the button, the tray and the strip (once, at start; app.js then reads the list once). */
export function initReviews() {
	hooks.renderApprovals = refreshReviews;
	hooks.openReview = openReview;
	showTray = disclosure($("#reviews-btn"), $("#reviews-tray"), place, () => setNote(""));
	// A fleet read may bring an inventory newer than an executed plan: the verification lines follow without a read of their own.
	document.addEventListener("vmh:shared", () => repaintVerification($("#approvals") ?? document));
	window.addEventListener("resize", () => { if (!$("#reviews-tray")?.hidden) place(); });
	// (Task 22: the tray is drawn at once, so before any read answers it names both sources "Not read yet", never an empty tray)
	paintCurrency(); draw(null);
}
