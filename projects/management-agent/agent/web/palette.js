// palette.js: the command palette (Atlas phase 1 Task 6; spec §4.1 and §9). ⌘K / Ctrl-K (shell.js's key handler, before its
// modifier guard) or the header's ⌘K button opens a MODAL dialog (#palette: role="dialog", aria-modal) with one field, a
// combobox over a listbox of matches. ↑/↓ move the active option (aria-activedescendant on the field, aria-selected on the
// option), Enter runs it, a click runs the clicked one, Esc or a pointer down outside the dialog closes it, and the focus goes back
// to where it was when the palette opened. Tab never leaves the dialog (the field is its only focusable control).
//
// What it lists (paletteItems), and nothing else:
//   view          the header's views and the More menu's (hooks.views(), shell.js VIEWS): shows the view (hooks.showTab)
//   action        dock: show the agent / the inspector, focus mode, the next theme, motion on or off
//   conversation  the conversations the Agent dock's switcher knows (hooks.conversations(), app.js): opens one in the Agent dock
//   guest         every VM of the fleet model (model.js fleet.rows, keyed by uuid): an EXPLICIT open (hooks.openInspector), which
//                 selects the guest and switches the dock to the Inspector (spec §12, 001-03)
// It NEVER lists reviews or approvals (global constraints; the reviews tray, reviews.js, is the one place for them) and builds
// no link: no plan, plan id, approval or broker address ever reaches it, whatever is typed, and no option is an <a>.
//
// Safety: every label and hint (guest and conversation names are data) is inserted with textContent; the dialog's frame is fixed
// markup in index.html. No animation (nothing to stop under the motion switch). No timer: the fleet model is read once on open
// when it has never been loaded (a console started on Host or Watch), and the list is redrawn when that read ends.
// Import-clean: nothing runs at import; the DOM is touched only by initPalette and the functions it wires.
// Bundle order (web-dev/build-mockup.mjs ORDER): after scene3d, before shell, which imports openPalette and paletteKey; the
// views and the conversations come back through hooks (no import of shell.js or app.js, which come later).

import { $, hooks, setMotion, motionOn } from "./core.js";
import { setDockMode, toggleFocusMode } from "./dock.js";
import { fleet, loadFleet } from "./model.js";

/** At most this many options are listed (a query narrows the rest down: every guest stays reachable by its name). */
export const PALETTE_MAX = 50;
/** The order of the kinds among matches of the same rank (and for the empty query). Conversations come before guests: there are
 *  few of them, and the guests are the list that the cap cuts first. */
const KIND_ORDER = { view: 0, action: 1, conversation: 2, guest: 3 };

/** Is this a Mac (where Ctrl-K is the text fields' "delete to the end of the line")? userAgentData first, then the old field. */
export const onMac = () => typeof navigator !== "undefined" && /^(mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform || "");
/**
 * ⌘K or Ctrl-K (no Alt, no Shift): the palette's key. shell.js checks it before its modifier guard.
 * Final review D5 (A11Y-10): on a Mac, Ctrl-K inside a text field (input, textarea, select) keeps its own meaning (delete to the
 * end of the line) and is not taken; ⌘K opens the palette everywhere, and Ctrl-K does outside fields and on other systems.
 * @param {KeyboardEvent} ev  @param {boolean} [mac] whether to apply the Mac rule (default: this browser's platform; tests pass it)
 */
export const paletteKey = (ev, mac = onMac()) => (ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && (ev.key === "k" || ev.key === "K")
	&& !(mac && ev.ctrlKey && !ev.metaKey && Boolean(ev.target?.closest?.("input, textarea, select")));

// ---- the items ------------------------------------------------------------------------------------------------------------
/** The views, in the header's order. `hint` is the key that opens the view (and "more" for the More menu's). */
function viewItems() {
	const views = hooks.views?.() ?? [];
	return views.filter((v) => v && typeof v.id === "string" && typeof v.label === "string").map((v) => ({
		kind: "view", label: v.label, hint: `[${String(v.key ?? "").toUpperCase()}]${v.more ? " · more" : ""}`, run: () => hooks.showTab(v.id),
	}));
}
/** The actions. Labels that depend on the page (the theme now, motion on or off) are read when the list is drawn. */
function actionItems() {
	const theme = typeof document === "undefined" ? "atlas" : document.documentElement.dataset.theme ?? "atlas";
	return [
		{ kind: "action", label: "dock: show the agent", hint: "[C]", run: () => setDockMode("agent") },
		{ kind: "action", label: "dock: show the inspector", hint: "[I]", run: () => setDockMode("inspector") },
		{ kind: "action", label: "focus mode: hide or show the dock", hint: "[Z]", run: () => toggleFocusMode() },
		// The theme button's own handler (shell.js) cycles atlas → light → dark and stores the choice: one code path for both.
		{ kind: "action", label: `theme: next (now ${theme})`, hint: "atlas → light → dark", run: () => $("#theme")?.click() },
		{ kind: "action", label: motionOn() ? "motion: turn off" : "motion: turn on", hint: "[.]", run: () => setMotion(!motionOn()) },
	];
}
/** The conversations the switcher lists (archived ones too, marked: a message to one restores it, agent side). */
function conversationItems() {
	const rows = hooks.conversations?.() ?? [];
	return rows.filter((c) => c && typeof c.name === "string" && c.name).map((c) => ({
		kind: "conversation", label: c.name, hint: c.archived ? "archived" : "", run: () => hooks.openConversation(c.name),
	}));
}
/** Every guest of the fleet model. A name shared by two VMs (a rename in Xen Orchestra) gets the start of its uuid in the hint,
 *  and the item opens by uuid, so each of the two is reachable and opens the right one. */
function guestItems() {
	const count = new Map();
	for (const r of fleet.rows) count.set(r.name, (count.get(r.name) ?? 0) + 1);
	return fleet.rows.filter((r) => typeof r.name === "string" && r.name).map((r) => ({
		kind: "guest", label: r.name,
		hint: `${count.get(r.name) > 1 && typeof r.uuid === "string" ? `uuid ${r.uuid.slice(0, 8)} · ` : ""}${r.running ? "running" : "halted"}`,
		run: () => hooks.openInspector({ uuid: typeof r.uuid === "string" ? r.uuid : null, name: r.name }),
	}));
}

/**
 * The palette's matches for `query`: { kind: "view" | "action" | "guest" | "conversation", label, hint, run }. Pure over its
 * inputs (the views, the fleet model, the conversation rows, the theme and motion now). Matching is on the label, case
 * folded: an exact label first, then labels that START with the query, then labels that CONTAIN it; within a rank by kind
 * (view, action, conversation, guest), then in each source's own order. The empty query lists everything in that order. At most
 * PALETTE_MAX items, cut after ranking. Never a review, an approval or a link.
 */
export function paletteItems(query) {
	const q = String(query ?? "").trim().toLowerCase();
	const all = [...viewItems(), ...actionItems(), ...conversationItems(), ...guestItems()];
	if (!q) return all.slice(0, PALETTE_MAX);
	const hits = [];
	all.forEach((it, i) => {
		const l = it.label.toLowerCase();
		const rank = l === q ? 0 : l.startsWith(q) ? 1 : l.includes(q) ? 2 : -1;
		if (rank >= 0) hits.push({ rank, kind: KIND_ORDER[it.kind], i, it });
	});
	hits.sort((a, b) => a.rank - b.rank || a.kind - b.kind || a.i - b.i);
	return hits.slice(0, PALETTE_MAX).map((h) => h.it);
}

// ---- the dialog -----------------------------------------------------------------------------------------------------------
// items: the options on show; active: the index of the active one (-1 with none); returnTo: the element that had the focus when
// the palette opened (recorded once per opening: ⌘K again while open never records the palette's own field); loading: the
// fleet read started by an opening, or null.
const st = { items: [], active: -1, returnTo: null, loading: null };
const layer = () => $("#palette");
const field = () => $("#palette-q");
const list = () => $("#palette-list");
const isOpen = () => { const l = layer(); return Boolean(l && !l.hidden); };

/** Mark option `i` active: aria-selected on the options, aria-activedescendant on the field, and keep it in view. */
function setActive(i) {
	st.active = st.items.length ? Math.max(0, Math.min(st.items.length - 1, i)) : -1;
	const opts = list()?.children ?? [];
	for (let k = 0; k < opts.length; k++) opts[k].setAttribute("aria-selected", k === st.active ? "true" : "false");
	const f = field();
	if (st.active >= 0) { f?.setAttribute("aria-activedescendant", `palette-opt-${st.active}`); opts[st.active]?.scrollIntoView?.({ block: "nearest" }); }
	else f?.removeAttribute("aria-activedescendant");
}
/** Draw the matches for the field's text. Option ids are by position (never built from a name). */
function render() {
	const ul = list(); if (!ul) return;
	st.items = paletteItems(field()?.value ?? "");
	const lis = st.items.map((it, i) => {
		const li = document.createElement("li");
		li.id = `palette-opt-${i}`; li.setAttribute("role", "option"); li.dataset.kind = it.kind; li.dataset.i = String(i);
		const k = document.createElement("span"); k.className = "pal-kind"; k.textContent = it.kind;
		const l = document.createElement("span"); l.className = "pal-label"; l.textContent = it.label;
		const h = document.createElement("span"); h.className = "pal-hint"; h.textContent = it.hint ?? "";
		li.append(k, l, h);
		return li;
	});
	ul.replaceChildren(...lis);
	const empty = $("#palette-empty");
	if (empty) {
		empty.hidden = st.items.length > 0;
		empty.textContent = st.items.length ? "" : st.loading ? "reading the guests…" : "nothing matches";
	}
	setActive(0);
}

/** Open the palette (⌘K / Ctrl-K, the header's button) with the focus in its field. Already open: the focus goes back to the
 *  field and nothing else changes. */
export function openPalette() {
	const l = layer(), f = field();
	if (!l || !f) return;
	if (!l.hidden) { f.focus({ preventScroll: true }); return; }
	const a = document.activeElement;
	st.returnTo = a && a !== document.body && a !== document.documentElement ? a : null;
	l.hidden = false;
	$("#palette-btn")?.setAttribute("aria-expanded", "true");
	f.value = "";
	render();
	f.focus({ preventScroll: true });
	// The fleet model is loaded by the views that show it; a console started on another view may not have it yet.
	if (!fleet.loadedAt && !st.loading) {
		st.loading = loadFleet().catch(() => {}).finally(() => { st.loading = null; if (isOpen()) { const i = st.active; render(); setActive(i); } });
		render(); // (says "reading the guests…" when nothing else matches meanwhile)
	}
}
/** Close it; the focus goes back to where it was when it opened (unless `refocus` is false, or that element is gone). */
function closePalette(refocus = true) {
	const l = layer(); if (!l || l.hidden) return;
	l.hidden = true;
	$("#palette-btn")?.setAttribute("aria-expanded", "false");
	const f = field(); if (f) { f.value = ""; f.removeAttribute("aria-activedescendant"); }
	list()?.replaceChildren();
	st.items = []; st.active = -1;
	const to = st.returnTo; st.returnTo = null;
	if (refocus && to?.isConnected) to.focus({ preventScroll: true });
}
/** Run item `i`: close first (the focus goes back), then run, so an item that moves the focus (the Inspector's title) wins. */
function runItem(i) {
	const it = st.items[i];
	if (!it) return;
	closePalette(true);
	it.run();
}

/** Wire the dialog and the header's button. Called once by shell.js's initShell. */
export function initPalette() {
	const l = layer(), f = field(), ul = list();
	if (!l || !f || !ul) return;
	$("#palette-btn")?.addEventListener("click", () => openPalette());
	f.addEventListener("input", () => render());
	// Options: a pointer down keeps the focus in the field (no blur); a click runs the option; moving over one makes it active.
	ul.addEventListener("pointerdown", (ev) => { if (ev.target.closest?.('[role="option"]')) ev.preventDefault(); });
	ul.addEventListener("click", (ev) => { const o = ev.target.closest?.('[role="option"]'); if (o) runItem(Number(o.dataset.i)); });
	ul.addEventListener("pointermove", (ev) => { const o = ev.target.closest?.('[role="option"]'); if (o && Number(o.dataset.i) !== st.active) setActive(Number(o.dataset.i)); });
	// A pointer down on the dimmed page around the dialog closes it.
	l.addEventListener("pointerdown", (ev) => { if (ev.target === l) { ev.preventDefault(); closePalette(true); } });
	// The palette's keys, on the WINDOW in the capture phase, so they run before anything else (core.js's document-capture Esc of
	// an open popover, shell.js's page keys, inspector.js's Esc, [ ] and 1-8) and never reach them while the palette is open. A
	// stopped key still types into the field (stopPropagation leaves the default action alone).
	window.addEventListener("keydown", (ev) => {
		if (!isOpen()) return;
		ev.stopPropagation();
		if (paletteKey(ev)) { ev.preventDefault(); f.focus({ preventScroll: true }); return; }
		switch (ev.key) {
			case "Escape": ev.preventDefault(); closePalette(true); return;
			case "ArrowDown": ev.preventDefault(); setActive(st.active + 1); return;
			case "ArrowUp": ev.preventDefault(); setActive(st.active - 1); return;
			case "Enter": ev.preventDefault(); if (st.active >= 0) runItem(st.active); return;
			case "Tab": ev.preventDefault(); f.focus({ preventScroll: true }); return; // the focus trap: the field is the only stop
			default:
		}
	}, true);
	// The focus trap's other half: focus that lands outside the dialog while it is open (a click on the header behind the dim
	// layer cannot happen, but a programmatic focus can) comes back to the field.
	document.addEventListener("focusin", (ev) => { if (isOpen() && !l.contains(ev.target)) f.focus({ preventScroll: true }); });
}
