// shell.js: the console's shell (Atlas phase 1 Task 3; spec §4.1, §4.2, §9 and §12 001-06): the header's views and its More
// menu, the account menu (Passkeys, density, Sign out), the theme button, the Environment view (the 3D scene in a band above
// the fleet table) and the ONE document keydown handler, built from KEYMAP.
//
// Views. The header shows Environment, Fleet, Signals, Host and Watch; More holds Network, Backups, Log, Digest, Audit and
// Memory, each still opened directly by its key (the menu stays shut). The view on show is kept in localStorage vmh-tab
// (validated on load: an old "3d" opens Environment, the older "map" Network, anything else or nothing Environment, the
// default for a fresh preference) and reflected on <body data-tab>. Each view is drawn by its module's render function into
// its own section (#tab-<id>), except Environment, which shows two: the scene (#tab-3d, scene3d.js) and the fleet (#tab-fleet,
// fleet.js). There is ONE fleet table: Fleet and Environment show the same element, so its filters, cursor, ticks and scroll
// carry over between them.
//
// The scene band (Environment only): "shown" (the scene above the fleet), "collapsed" (a one-line strip instead; V, or the
// strip's button, brings it back) or "full" (the scene takes the whole workspace; its toolbar's "full height" button). Kept in
// localStorage vmh-env-band and reflected on <body data-band>, which scene3d.js watches: it draws only while the view is
// Environment, the band is not collapsed and the page is visible. While the band is collapsed the scene is never started, so
// three.js is not even loaded until the band is shown.
// The urgent chip (Atlas phase 3 Task 5, design §15 R9-C): while a focus mode dims the map (the fleet filter, Show connections, a pulled
// lane), "N urgent outside focus" counts the urgent (fault) guests outside it. It is ONE real button, kept in the band's header so it
// stays reachable in every band state: the scene's toolbar while the band is shown or full, the collapsed band's strip otherwise
// (placeUrgent moves the one element; nothing is duplicated). Its list names each guest and its issue; choosing one shows that guest on
// the map (scene3d.js showUrgentGuest: the band is shown again if collapsed, a locate ring) and changes nothing else.
// The band's height (fix round 1, ruling T3-b; spec §4.2 "resizable"): the separator #env-handle under the band is dragged
// (pointer capture) or moved by keys (↑/↓ 40 px, Home/End the limits); a double-click resets the default. The height is kept
// in localStorage vmh-env-band-h (px; null = the default, 36 % of the workspace's height, 200-480 px, shell.css) and reaches the
// CSS as --env-band-px on <body> (CSSOM, allowed by the CSP), always the EFFECTIVE height: the stored value clamped to what the
// window allows now (at least 160 px of scene, at least 240 px left for the fleet). A window resize recomputes it and never
// changes the stored value.
//
// Keys (KEYMAP; spec §9 parity, every old key keeps its meaning): F N E H B L W D A M S open the views · Z hides the dock ·
// C / I show the Agent / Inspector in the dock · V collapses the scene band · . motion · / search the fleet · j k ↓ ↑ Home End
// Enter x Space work the fleet table whenever it is on show (Fleet, or Environment unless the band is full) · [ ] 1-8 Esc act on
// the selected guest (the inspector, first). Guards kept from app.js: no key with ⌘/Ctrl/Alt (except ⌘K / Ctrl-K, below), none
// typed in a field, and a button keeps its own Enter and Space. X on Host is explain.js's own listener; the 3D stage, the dock's
// handle, the composer, the Explain follow-up box and report rows handle their own keys on the element.
// ⌘K / Ctrl-K (Atlas Task 6) opens the command palette (palette.js) from anywhere, a field included: onKey checks it BEFORE the
// modifier guard. It is not a KEYMAP row (KEYMAP rows are plain keys, and "k" is already the fleet's cursor up); while the palette
// is open, its own capture-phase handler takes every key first, so none reaches this handler.

import { $, $$, h, hooks, loadPref, savePref, setMotion, motionOn, clampPopover, unclampPopover } from "./core.js";
import { setDockMode, toggleFocusMode, setFocusMode } from "./dock.js";
import { renderFleet, fleetKey, fleetShown } from "./fleet.js";
import { inspectorKey } from "./inspector.js";
import { renderNetwork } from "./netmap.js";
import { inventoryUnread } from "./model.js";
import { renderScene3d, urgentFocus, showUrgentGuest, uncover, lastKnown, paintUnread, unreadOpens } from "./scene3d.js";
import { renderHost, renderBackups, renderLog, renderWatch } from "./panels.js";
import { renderDigest, digestOpened } from "./digest.js";
import { renderAudit } from "./audit.js";
import { renderMemory } from "./memory.js";
import { initPalette, openPalette, paletteKey } from "./palette.js";
// (Sign out empties the drafts first: Atlas Task 11.)
import { clearDrafts } from "./composer.js";

// Storage can throw (blocked site data, some private windows): reads and writes go through these, so the console still starts.
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

/** The views, in the header's order: `more` ones sit in the More menu. `key` is the lower-case key that opens the view. */
export const VIEWS = [
	{ id: "environment", key: "e", label: "Environment", more: false },
	{ id: "fleet", key: "f", label: "Fleet", more: false },
	{ id: "signals", key: "s", label: "Signals", more: false },
	{ id: "host", key: "h", label: "Host", more: false },
	{ id: "watch", key: "w", label: "Watch", more: false },
	{ id: "network", key: "n", label: "Network", more: true },
	{ id: "backups", key: "b", label: "Backups", more: true },
	{ id: "log", key: "l", label: "Log", more: true },
	{ id: "digest", key: "d", label: "Digest", more: true },
	{ id: "audit", key: "a", label: "Audit", more: true },
	{ id: "memory", key: "m", label: "Memory", more: true },
];
const BY_ID = new Map(VIEWS.map((v) => [v.id, v]));

/** Signals (spec §7) arrives in phase 4: until then its view is a placeholder that says so. Built once. */
function renderSignals() {
	const body = $("#tab-signals");
	if (body.querySelector(".signals-later")) return;
	body.replaceChildren();
	const label = document.createElement("div"); label.className = "section-label"; label.textContent = "signals";
	const note = document.createElement("div"); note.className = "callout note signals-later";
	const l = document.createElement("span"); l.className = "label"; l.textContent = "later";
	const t = document.createElement("div");
	t.textContent = "Signals arrives in a later phase: the host's and the guests' figures on one shared clock. Until then the Host view's Trends chart and the inspector's performance section show them.";
	note.append(l, t);
	body.append(label, note);
}

const RENDER = {
	// Environment: the fleet always; the scene only while its band is not collapsed (so three.js is never loaded for a collapsed
	// band). renderScene3d never throws; a fleet failure reaches refreshView's error note.
	// (opts.scene false: the scheduler's fleet job, app.js, repaints the table only; the scene has its own job and redraws from
	// the shared model on "vmh:shared", Atlas Task 4.)
	environment: (opts = {}) => Promise.all([renderFleet(), band === "collapsed" || opts.scene === false ? null : renderScene3d()]),
	fleet: renderFleet, signals: renderSignals, host: renderHost, watch: renderWatch,
	network: renderNetwork, backups: renderBackups, log: renderLog, digest: renderDigest, audit: renderAudit, memory: renderMemory,
};

// ---- state ------------------------------------------------------------------------------------------------------------------
const BANDS = ["shown", "collapsed", "full"];
let view = "environment";
let band = "shown";
/** The view on show (hooks.currentTab). */
export const currentView = () => view;
/** The scene band: "shown" | "collapsed" | "full". */
export const sceneBand = () => band;
/** Is the fleet table on show (Fleet, or Environment with the band not taking the whole workspace)? The fleet keys act then. */
export const fleetOnShow = () => view === "fleet" || (view === "environment" && band !== "full");

/** Which sections of the workspace are on show for the current view and band. */
function sectionsOn() {
	if (view !== "environment") return new Set([`tab-${view}`]);
	if (band === "full") return new Set(["tab-3d"]);
	return new Set([band === "collapsed" ? "env-strip" : "tab-3d", "tab-fleet"]);
}
function applySections() {
	const on = sectionsOn();
	if (view === "environment" && band === "shown") on.add("env-handle"); // the handle only under a shown band
	for (const s of $$("#workspace > .tab-body, #workspace > .env-strip, #workspace > .env-handle")) s.hidden = !on.has(s.id);
	document.body.dataset.tab = view;
	document.body.dataset.band = band;
	fleetShown(); // (R14-3: a fleet read that landed while the table was hidden is painted as it comes back, before the next one)
	paintUrgent(); // (Atlas phase 3 Task 5: the chip follows the band into the strip or the toolbar)
}

// ---- the band's height (fix round 1) -------------------------------------------------------------------------------------------
const BAND_MIN = 160, FLEET_MIN = 240, BAND_STEP = 40;
/** The stored height (px) or null for the default; read in initShell. */
let bandPx = null;
/** The workspace's height now (the window less the header). */
const roomH = () => Math.max(0, window.innerHeight - ($(".top")?.getBoundingClientRect().height ?? 56));
/** The default height: the same rule as shell.css's --env-band-h (36 % of the workspace, 200 to 480 px). */
const defaultBandH = () => Math.round(Math.min(480, Math.max(200, roomH() * 0.36)));
/** The largest height the band may take now (the fleet keeps FLEET_MIN; never under BAND_MIN). */
const maxBandH = () => Math.max(BAND_MIN, roomH() - FLEET_MIN);
/** The height the band is drawn at now: the stored one (or the default) clamped to [BAND_MIN, maxBandH]. */
const effBandH = () => Math.round(Math.max(BAND_MIN, Math.min(maxBandH(), bandPx ?? defaultBandH())));
/** Put the effective height on <body> (or remove it for the default) and on the handle's aria values. Never writes storage. */
function applyBandH() {
	if (bandPx === null) document.body.style.removeProperty("--env-band-px");
	else document.body.style.setProperty("--env-band-px", `${effBandH()}px`);
	fitUrgent(); // (R16 fix round 1: the open urgent list has the band's room)
	const hd = $("#env-handle");
	if (hd) { hd.setAttribute("aria-valuenow", String(effBandH())); hd.setAttribute("aria-valuemin", String(BAND_MIN)); hd.setAttribute("aria-valuemax", String(maxBandH())); }
}
/** Set the band's height (px, or null for the default), clamped, and store it unless `save` is false (during a drag). */
function setBandH(px, save = true) {
	bandPx = px === null ? null : Math.round(Math.max(BAND_MIN, Math.min(maxBandH(), px)));
	applyBandH();
	if (save) savePref("vmh-env-band-h", bandPx);
}
/** Wire the separator: pointer drag (capture), keys, double-click. */
function initBandHandle() {
	const hd = $("#env-handle"); if (!hd) return;
	hd.addEventListener("pointerdown", (ev) => {
		ev.preventDefault(); hd.setPointerCapture(ev.pointerId); document.body.classList.add("resizing-band");
		const y0 = ev.clientY, h0 = effBandH();
		const move = (e) => setBandH(h0 + (e.clientY - y0), false); // the handle is under the band: moving down makes it taller
		const up = () => { hd.removeEventListener("pointermove", move); hd.removeEventListener("pointerup", up); hd.removeEventListener("pointercancel", up); document.body.classList.remove("resizing-band"); if (bandPx !== null) savePref("vmh-env-band-h", bandPx); };
		hd.addEventListener("pointermove", move); hd.addEventListener("pointerup", up); hd.addEventListener("pointercancel", up);
	});
	hd.addEventListener("dblclick", () => setBandH(null));
	hd.addEventListener("keydown", (ev) => {
		const h = effBandH();
		const to = { ArrowUp: h - BAND_STEP, ArrowDown: h + BAND_STEP, Home: BAND_MIN, End: maxBandH() }[ev.key];
		// The handle's own keys never reach the page's handler (Home/End/arrows are fleet keys there).
		if (to !== undefined) { ev.preventDefault(); ev.stopPropagation(); setBandH(to); }
	});
	window.addEventListener("resize", applyBandH); // recompute only: a resize never changes the stored height
}

/** Show a view (hooks.showTab). An unknown id is ignored. */
export function showView(id) {
	if (!BY_ID.has(id)) return;
	// Opening the Digest from another view starts its live view from the owner's last look again; a repaint (the same view shown
	// again, or the 60 s refresh) keeps the start it opened with (digest.js).
	if (id === "digest" && id !== view) digestOpened();
	view = id; lsSet("vmh-tab", id);
	for (const b of $$(".tabs.views [data-tab]")) { const on = b.dataset.tab === id; b.classList.toggle("active", on); b.setAttribute("aria-current", on ? "page" : "false"); }
	const more = BY_ID.get(id).more, mb = $("#more-btn");
	if (mb) { mb.classList.toggle("active", more); $("#more-now").textContent = more ? ` · ${BY_ID.get(id).label.toLowerCase()}` : ""; }
	applySections();
	refreshView();
}

/** Draw the view on show (also the scheduler's 60 s jobs, app.js). A failure shows in the view, never throws. `opts.scene` false
 *  leaves Environment's scene to its own job. */
export async function refreshView(opts = {}) {
	const id = view, main = $(id === "environment" ? "#tab-fleet" : `#tab-${id}`);
	if (!main.childElementCount) { const s = document.createElement("span"); s.className = "hint"; s.textContent = "loading…"; main.replaceChildren(s); }
	try { await RENDER[id](opts); paintUrgent(); /* (Task 5: the scene's toolbar exists once it is mounted) */ } catch (e) {
		// The fleet keeps its skeleton (filters, scroll) on a failed refresh: the error goes above the table instead.
		const note = $("#fleet-note");
		if ((id === "fleet" || id === "environment") && note) {
			note.hidden = false; note.className = "callout error inv-note";
			const l = document.createElement("span"); l.className = "label"; l.textContent = "error";
			const t = document.createElement("div"); t.textContent = `Could not load the VM list: ${e.message}`;
			note.replaceChildren(l, t);
		} else {
			const box = document.createElement("div"); box.className = "callout error";
			const l = document.createElement("span"); l.className = "label"; l.textContent = "error";
			const t = document.createElement("div"); t.textContent = e.message;
			box.append(l, t); main.replaceChildren(box);
		}
	}
}

/** Set the scene band. Showing a collapsed band starts (or resumes) the scene; leaving "full" repaints the fleet in place. → the
 *  scene's render when this call started one (Atlas phase 3 Task 5 fix round 1, M3: the urgent chip awaits that one render instead of
 *  starting a second), else undefined. */
export function setSceneBand(b) {
	if (!BANDS.includes(b) || b === band) return undefined;
	const was = band, noted = Boolean(document.activeElement?.matches("#s3-unread, #env-strip-unread"));
	// (R16 fix round 1) an open urgent list does not move with the band: its opener stays behind and the focus would fall to the page. It closes
	const listed = Boolean(urgentEls && !urgentEls.menu.hidden && (was === "collapsed" || b === "collapsed"));
	if (listed) urgentSet(false, false);
	band = b; savePref("vmh-env-band", b);
	applySections();
	const sh = $("#env-show"); if (b === "collapsed") sh?.setAttribute("aria-expanded", "false");
	if (view !== "environment") return undefined;
	if (was === "full") renderFleet().catch(() => {});
	// (R14-5 fix round 1) the keyboard on "inventory not read" follows the statement to its other copy (a hidden element drops the focus)
	// (after an open list: to that statement, else to the chip, whichever stands in the new place)
	const follow = () => { const a = document.activeElement; if (!(noted || listed) || (a && a !== document.body && a.getClientRects().length)) return;
		[$(band === "collapsed" ? "#env-strip-unread" : "#s3-unread"), listed ? urgentEls.btn : null].find((e) => e && !e.hidden && e.getClientRects().length)?.focus({ preventScroll: true }); };
	if (was === "collapsed") return renderScene3d().then(paintUrgent, paintUrgent).then(follow);
	if (b === "collapsed") follow(); // (applySections has painted the strip)
	return undefined;
}
/** V: collapse the band, or show it again (from "full" it collapses too). */
const toggleBand = () => setSceneBand(band === "collapsed" ? "shown" : "collapsed");

// ---- menus ------------------------------------------------------------------------------------------------------------------
/** A disclosure button `btn` over `menu`: click toggles (aria-expanded), Esc inside either closes and gives focus back to the
 *  button (and never reaches the page's keys, where it would clear the selection), a pointer down outside closes. Returns the
 *  setter. (R13-1) `onOpen` runs as the menu opens (before its first entry takes the focus) and `onClose` as it closes (before the
 *  button takes the focus back); both optional. */
function disclosure(btn, menu, onOpen = null, onClose = null, fit = clampPopover) {
	const set = (on, refocus = false) => {
		if (menu.hidden === !on) { if (!on && refocus) btn.focus(); return; }
		menu.hidden = !on; btn.setAttribute("aria-expanded", on ? "true" : "false");
		// (ruling P5-A: kept wholly inside the window, as core.js's disclosures; its resize listener re-clamps an open menu)
		if (on) { onOpen?.(); fit(menu); menu.querySelector("button:not([disabled]), a")?.focus({ preventScroll: true }); }
		else { onClose?.(); unclampPopover(menu); if (refocus) btn.focus({ preventScroll: true }); } // (final review 2, T5: no stale clamp)
	};
	btn.addEventListener("click", () => set(menu.hidden));
	const esc = (ev) => { if (ev.key !== "Escape" || menu.hidden) return; ev.stopPropagation(); ev.preventDefault(); set(false, true); };
	btn.addEventListener("keydown", esc); menu.addEventListener("keydown", esc);
	document.addEventListener("pointerdown", (ev) => { if (!menu.hidden && !ev.target.closest?.(`#${btn.id}, #${menu.id}`)) set(false); });
	return set;
}

// ---- the urgent chip (Atlas phase 3 Task 5, R9-C) -------------------------------------------------------------------------------
let urgentSet = null; // the chip's disclosure setter (null until initUrgent)
let urgentEls = null; // { wrap, btn, menu }: the one chip, kept here (it is moved between the strip and the toolbar, never rebuilt)
// (R13-1, Codex 013-01) the control that opened the list when it was not the chip: a count an open panel of the map repeats (scene3d.js
// urgentRep), which may lie over the chip. Esc gives the focus back to it, not to a chip a panel covers.
let urgentOpener = null;
/** (R16 fix round 1) The list's spoken name, by what it holds (listKind). */
const LIST_NAME = { now: "Urgent guests outside the focus", last: "Last known urgent guests, not current" };
/**
 * (R16 fix round 1) Keep the open list inside the room it has: the window (core.js clampPopover), and on the map the band, which cuts off what
 * passes its foot. What does not fit scrolls inside the list (shell.css), so neither the band nor the page has to. Asked again whenever the
 * room or the rows change; the place it was scrolled to is kept.
 */
function fitUrgent() {
	const menu = urgentEls?.menu; if (!menu || menu.hidden) return;
	const top = menu.scrollTop; clampPopover(menu);
	const box = menu.closest("#tab-3d")?.getBoundingClientRect(), r = menu.getBoundingClientRect();
	if (box && getComputedStyle(menu).position !== "fixed" && r.bottom > box.bottom - 4) menu.style.setProperty("max-height", `${Math.max(0, Math.floor(box.bottom - 4 - r.top))}px`);
	menu.scrollTop = top;
}
/** Focus a row and bring it whole into view by scrolling the list alone (the browser's own scrolling may move the band or the page too). */
function focusRow(b) {
	if (!b) return;
	const { menu } = urgentEls, pad = parseFloat(getComputedStyle(menu).paddingTop) || 0;
	const top = menu.dataset.kind === "last" ? menu.querySelector(".env-urgent-head")?.offsetHeight ?? 0 : 0; // (fw2 N2: the history's heading stays in view, over the rows)
	b.focus({ preventScroll: true });
	const r = b.getBoundingClientRect(), m = menu.getBoundingClientRect(), up = m.top + menu.clientTop + (top || pad), foot = m.top + menu.clientTop + menu.clientHeight - pad;
	if (b === menu.querySelector("button[data-id]")) menu.scrollTop = 0; // (the first row: the heading with it)
	else if (r.top < up) menu.scrollTop -= up - r.top; else if (r.bottom > foot) menu.scrollTop += r.bottom - foot;
}
/** Make the chip and its list once (a disclosure: click toggles, Esc closes and stays there, a pointer down outside closes). */
function initUrgent() {
	const btn = h("button", { type: "button", class: "btn env-urgent", id: "env-urgent", hidden: true, "aria-expanded": "false", "aria-controls": "env-urgent-list" });
	const menu = h("div", { class: "env-urgent-list", id: "env-urgent-list", hidden: true, role: "group", "aria-label": LIST_NAME.now });
	urgentEls = { wrap: h("span", { class: "env-urgent-wrap", id: "env-urgent-wrap" }, btn, menu), btn, menu };
	// (R13-1) While the list is open the focus row that holds the chip is lifted above the map's panels (body[data-urgent-open],
	// scene3d.css), so the list opens over a card, a fold list or the map's list, never under it; "vmh:urgent-menu" tells the map
	// (which repeat opened it, for aria-expanded, and the covered controls change).
	const said = (open) => {
		for (const el of $$('.s3-unread[role="button"]')) el.setAttribute("aria-expanded", String(open && el === urgentOpener)); // (R16)
		document.dispatchEvent(new CustomEvent("vmh:urgent-menu", { detail: { open, opener: open ? urgentOpener : null } }));
	};
	urgentSet = disclosure(btn, menu, () => { document.body.dataset.urgentOpen = "1"; said(true); }, () => {
		delete document.body.dataset.urgentOpen;
		const by = urgentOpener; urgentOpener = null;
		said(false);
		// the disclosure puts the focus back on the chip after this (Esc); a list opened from a repeat hands it back there instead,
		// once that refocus has run (a choice of an entry moves the focus to the guest's label: left alone)
		// (R16: with the chip hidden, as while the inventory is not read, the refocus cannot land on it: the focus is still in the closed list)
		if (by) queueMicrotask(() => { const a = document.activeElement; if ((a === btn || (btn.hidden && (!a || a === document.body || menu.contains(a)))) && by.isConnected && !by.hidden) by.focus({ preventScroll: true }); });
	}, fitUrgent);
	window.addEventListener("resize", () => requestAnimationFrame(fitUrgent));
	// (R13-1) The map's repeated counts open the same list: the focus goes to its first entry (as a menu opened from the keyboard should);
	// closeUrgentList(refocus) closes it, the focus back on that repeat.
	hooks.openUrgentList = (opener) => {
		if (btn.hidden && !menu.querySelector("button[data-id]")) return false; // (R16: the statement opens it with the chip hidden)
		urgentOpener = opener ?? null;
		if (menu.hidden) urgentSet(true); else said(true);
		focusRow(menu.querySelector("button[data-id]"));
		return true;
	};
	hooks.settleUrgentList = settleUrgent;
	unreadOpens($("#env-strip-unread"));
	hooks.closeUrgentList = (refocus = false) => { if (!menu.hidden) urgentSet(false, refocus); };
	// a press on the chip itself opens the list as the chip's (no repeat to come back to)
	btn.addEventListener("pointerdown", () => { if (menu.hidden) urgentOpener = null; });
	btn.addEventListener("keydown", (ev) => { if ((ev.key === "Enter" || ev.key === " ") && menu.hidden) urgentOpener = null; });
	// Choosing an entry: close the list (no refocus: the focus goes to the guest's label on the map) and show that guest.
	menu.addEventListener("click", (ev) => { const b = ev.target.closest?.("button[data-id]"); if (!b) return; urgentSet(false); showUrgentGuest(b.dataset.id).catch(() => {}); });
	// Arrow keys walk the entries; the map region's keys (P, T, O) are not taken here (scene3d.js mapKey skips the chip's wrap).
	menu.addEventListener("keydown", (ev) => {
		const items = [...menu.querySelectorAll("button[data-id]")], i = items.indexOf(document.activeElement);
		const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[ev.key];
		if (to === undefined || !items.length) return;
		ev.preventDefault(); ev.stopPropagation(); focusRow(items[(to + items.length) % items.length]);
	});
	document.addEventListener("vmh:focus", paintUrgent); // the scene applied a new focus or a new urgent list
	document.addEventListener("vmh:fleet-view", paintUrgent); // the table repainted (filter or rows), the band collapsed included
	paintUrgent();
}
/** Put the chip in the band's header: the scene's toolbar slot while the band is shown or full (once the scene is mounted), else the
 *  collapsed band's strip. Moving it keeps its focus. */
function placeUrgent() {
	const wrap = urgentEls?.wrap; if (!wrap) return;
	const target = band !== "collapsed" && $("#s3-urgent-slot") ? $("#s3-urgent-slot") : $("#env-strip");
	if (!target || wrap.parentElement === target) return;
	const had = wrap.contains(document.activeElement);
	// (R13 fix round 1, review I1) a chip the map's covered-control sync took out of the Tab order gets it back before it moves: in the
	// collapsed strip no panel covers it, and the map's sync no longer sees it there
	for (const el of [wrap, ...wrap.querySelectorAll("[data-s3-covered]")]) uncover(el);
	target.append(wrap);
	if (had) urgentEls.btn.focus({ preventScroll: true });
}
/**
 * (R14-5 fix round 1) With the scene collapsed the map's own statement that the inventory was not read is hidden with it, and the urgent chip
 * goes for want of a known fault: the strip says it instead. Called round the chip's own update, as scene3d.js syncUnread does for the map,
 * so the keyboard is never on something that has just gone: `before` shows the statement and takes the focus from the chip; after it, the
 * statement hides on a good read (or when the scene is shown) and gives the focus back.
 * @param {boolean} before  the first call
 * @param {boolean} held    what the first call returned: the statement holds the focus and is about to go
 */
function stripUnread(before, held = false) {
	const el = $("#env-strip-unread"), u = band === "collapsed" ? inventoryUnread() : null; if (!el) return false;
	if (before) {
		if (!u) return document.activeElement === el;
		const lk = lastKnown(), more = $("#env-strip-last"), text = lk.items.length ? "" : lk.words;
		paintUnread(el, u, lk);
		if (more.textContent !== text) more.textContent = text; // (R16: there is room here to say why no list is offered)
		more.hidden = !text; el.hidden = false;
		if (urgentEls.wrap.contains(document.activeElement) && !(urgentEls.menu.contains(document.activeElement) && !urgentEls.menu.hidden)) el.focus({ preventScroll: true });
		return false;
	}
	if (u) return false;
	if (held) [urgentEls.btn, $("#s3-unread"), $("#env-show"), $("#s3-stage")].find((e) => e && !e.hidden && e.getClientRects().length)?.focus({ preventScroll: true });
	el.hidden = true; $("#env-strip-last").hidden = true;
	return false;
}
/** (R16) What the urgent list holds: "now" (the chip's guests), or "last" (last known, while the inventory is not read and there are any). */
const listKind = () => (view === "environment" && lastKnown()?.items.length ? "last" : "now");
/** (R16) An open list whose kind is over closes: history must not stay up once the truth is read, nor a current list once it is not. The focus,
 *  if it was in the list, goes back to what opened it, and from there by the statement's and the chip's own rules. */
function settleUrgent() {
	const { btn, menu } = urgentEls ?? {}; if (!menu || menu.hidden || (menu.dataset.kind ?? "now") === listKind()) return;
	const inside = menu.contains(document.activeElement), by = urgentOpener ?? btn;
	urgentSet?.(false, false);
	if (inside && by.isConnected && !by.hidden) by.focus({ preventScroll: true });
}
/** Paint the chip from scene3d.js urgentFocus (computed from the fleet model, so it is right with the band collapsed): hidden on other
 *  views and when no focus mode is on or nothing urgent lies outside it; otherwise "N urgent outside focus" and the list. */
function paintUrgent() { paintUrgentNow(); fitUrgent(); }
function paintUrgentNow() {
	if (!urgentEls) return;
	const { btn, menu } = urgentEls;
	placeUrgent();
	settleUrgent();
	const kind = listKind(), past = kind === "last";
	let u = { active: false, items: [] };
	if (view === "environment") { try { u = urgentFocus(); } catch { /* (no fleet model yet) */ } }
	const n = u.items.length, on = u.active && n > 0;
	const held = stripUnread(true);
	btn.hidden = !on;
	stripUnread(false, held);
	if (past) { paintLast(menu, lastKnown().items); return; }
	if (menu.dataset.kind === "last") { delete menu.dataset.kind; delete btn.dataset.sig; menu.setAttribute("aria-label", LIST_NAME.now); menu.replaceChildren(); } // (the history goes with the read that ends it)
	if (!on) { if (!menu.hidden) urgentSet?.(false, menu.contains(document.activeElement)); return; }
	// The count in its own span (tabular figures), then the words; textContent and the accessible name read "N urgent outside focus".
	const sig = JSON.stringify(u.items.map((x) => [x.id, x.name, x.issue]));
	if (btn.dataset.sig !== sig) {
		btn.dataset.sig = sig;
		btn.replaceChildren(h("span", { class: "env-urgent-n", text: String(n) }), h("span", { class: "env-urgent-w", text: " urgent outside focus" }));
		btn.title = `Urgent guests the focus dims or filters out: ${u.items.map((x) => x.name).join(", ")}. Choose one to show it on the map (the focus and the selection stay).`;
		// (ruling T5-C b) the accessible name says what the button does, not only the count
		btn.setAttribute("aria-label", `${n} urgent outside focus: list them, to show one on the map`);
		const fi = [...menu.querySelectorAll("button[data-id]")].findIndex((b) => b === document.activeElement);
		menu.replaceChildren(h("div", { class: "label muted env-urgent-head", text: "urgent outside focus" }),
			...u.items.map((x) => h("button", { type: "button", class: "env-urgent-item", "data-id": x.id, title: `Show ${x.name} on the map`, "aria-label": `Show ${x.name} on the map: ${x.issue}` },
				h("span", { class: "env-urgent-name", text: x.name }), h("span", { class: "env-urgent-sep", text: " · " }), h("span", { class: "env-urgent-issue", text: x.issue }))));
		if (fi >= 0) focusRow([...menu.querySelectorAll("button[data-id]")][Math.min(fi, n - 1)]);
	}
}

/** (R16) The list as history: each last known urgent guest, its faults in words, when each was seen and what XO says of it now. Text only. */
function paintLast(menu, items) {
	const sig = JSON.stringify(items); if (menu.dataset.kind === "last" && menu.dataset.sig === sig) return;
	const held = menu.contains(document.activeElement) ? document.activeElement.dataset.id ?? "" : null, at = [...menu.querySelectorAll("button[data-id]")].indexOf(document.activeElement);
	menu.dataset.kind = "last"; menu.dataset.sig = sig; menu.setAttribute("aria-label", LIST_NAME.last);
	const sep = () => h("span", { class: "env-urgent-sep", text: " · " });
	menu.replaceChildren(h("div", { class: "label muted env-urgent-head", text: "last known urgent · not current" }),
		...items.map((x) => h("button", { type: "button", class: "env-urgent-item", "data-id": x.id, title: `Show ${x.name} on the map`, "aria-label": `Show ${x.name} on the map. Last known, not current: ${[...x.faults.map((f) => `${f.word}, ${f.seen}`), x.now].filter(Boolean).join(", ")}` },
			h("span", { class: "env-urgent-name", text: x.name }), ...x.faults.flatMap((f) => [sep(), h("span", { class: "env-urgent-issue", text: f.word }), sep(), h("span", { class: "env-urgent-seen", text: f.seen })]), ...(x.now ? [sep(), h("span", { class: "env-urgent-seen", text: x.now })] : []))));
	if (held !== null) { const rows = [...menu.querySelectorAll("button[data-id]")]; focusRow(rows.find((b) => b.dataset.id === held) ?? rows[Math.min(Math.max(at, 0), rows.length - 1)]); }
}

// ---- theme and density -------------------------------------------------------------------------------------------------------
// Theme (Atlas phase 1 Task 1): the button cycles atlas → light → dark → atlas; the choice is kept in vmh-theme (a plain
// string). A fresh preference opens in Atlas whatever the system appearance (the lead's ruling on open decision 4);
// index.html already carries data-theme="atlas", so a fresh visit has no flash of another theme.
const THEMES = ["atlas", "light", "dark"];
// Density (compact | default, vmh-density since phase 9): the account menu's segmented control.
const DENSITIES = ["compact", "default"];
function setDensity(d) {
	document.documentElement.dataset.density = d;
	for (const o of $$("#account-menu .seg-opt[data-density]")) o.classList.toggle("active", o.dataset.density === d);
	lsSet("vmh-density", d);
}

// ---- keys ---------------------------------------------------------------------------------------------------------------------
/** The fleet table's keys (fleet.js fleetKey), whenever the table is on show. */
const fleetRun = (ev) => fleetOnShow() && fleetKey(ev);
/** The selected guest's keys (inspector.js inspectorKey); `early` rows run before the field guard (Esc leaves a field first). */
const inspRun = (ev) => inspectorKey(ev);
/**
 * Every key the document handler acts on, one row each: `key` is ev.key (letters lower-case), `what` says what it does,
 * `run(ev)` returns true when the key was used (the handler then calls preventDefault). Rows with `early` run before the guard
 * for fields and buttons. The browser checks keep their own literal of these keys (T3_KEYS in
 * web-dev/pw/lib/ui-helpers.mjs); p2-parity.spec.mjs fails when a key here is missing from it.
 */
export const KEYMAP = [
	...VIEWS.map((v) => ({ key: v.key, what: `show ${v.label}${v.more ? " (in More)" : ""}`, run: () => { showView(v.id); return true; } })),
	{ key: "z", what: "focus mode: hide or show the dock", run: () => { toggleFocusMode(); return true; } },
	{ key: "c", what: "the dock shows the Agent", run: () => { setDockMode("agent"); return true; } },
	{ key: "i", what: "the dock shows the Inspector", run: () => { setDockMode("inspector"); return true; } },
	{ key: "v", what: "Environment: collapse the scene band, or show it again", run: () => { if (view !== "environment") return false; toggleBand(); return true; } },
	{ key: ".", what: "motion on or off (the global switch)", run: () => { setMotion(!motionOn()); return true; } },
	{ key: "/", what: "search the fleet (shows the Fleet unless the table is on show)", run: (ev) => {
		if (fleetOnShow()) return fleetKey(ev);
		showView("fleet"); setTimeout(() => { $("#fleet-q")?.focus(); $("#fleet-q")?.select(); }, 0); return true;
	} },
	{ key: "j", what: "fleet: cursor down", run: fleetRun },
	{ key: "k", what: "fleet: cursor up", run: fleetRun },
	{ key: "ArrowDown", what: "fleet: cursor down (focus in the table)", run: fleetRun },
	{ key: "ArrowUp", what: "fleet: cursor up (focus in the table)", run: fleetRun },
	{ key: "Home", what: "fleet: first row (focus in the table)", run: fleetRun },
	{ key: "End", what: "fleet: last row (focus in the table)", run: fleetRun },
	{ key: "Enter", what: "fleet: open the Inspector on the cursor row (the table or the bare page)", run: fleetRun },
	{ key: "x", what: "fleet: tick the cursor row (on Host, explain.js's X explains the selected band)", run: fleetRun },
	{ key: " ", what: "fleet: tick the cursor row (focus in the table)", run: fleetRun },
	{ key: "Escape", what: "clear the selection (focus back on its row); in a field of the inspector, leave the field", run: inspRun, early: true },
	{ key: "[", what: "inspector: previous guest", run: inspRun, early: true },
	{ key: "]", what: "inspector: next guest", run: inspRun, early: true },
	{ key: "1", what: "inspector: overview", run: inspRun, early: true },
	{ key: "2", what: "inspector: patch", run: inspRun, early: true },
	{ key: "3", what: "inspector: processes", run: inspRun, early: true },
	{ key: "4", what: "inspector: performance", run: inspRun, early: true },
	{ key: "5", what: "inspector: snapshots", run: inspRun, early: true },
	{ key: "6", what: "inspector: activity", run: inspRun, early: true },
	{ key: "7", what: "inspector: safety", run: inspRun, early: true },
	{ key: "8", what: "inspector: history", run: inspRun, early: true },
];
const KEYS = new Map();
for (const r of KEYMAP) { if (!KEYS.has(r.key)) KEYS.set(r.key, []); KEYS.get(r.key).push(r); }

/** The document's one keydown handler. */
function onKey(ev) {
	// (final review D7, TRI-9: autofill sends keydown events with no key; nothing below may read ev.key before this guard)
	if (typeof ev.key !== "string") return;
	// ⌘K / Ctrl-K first: it is the one key with a modifier the page acts on (the browser's own Ctrl-K is prevented).
	if (paletteKey(ev)) { ev.preventDefault(); openPalette(); return; }
	if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
	const rows = KEYS.get(ev.key.length === 1 ? ev.key.toLowerCase() : ev.key);
	if (!rows) return;
	for (const r of rows) if (r.early && r.run(ev)) { ev.preventDefault(); return; }
	if (ev.target.closest?.("input, textarea, select")) return;
	if (ev.target.closest?.("button") && (ev.key === "Enter" || ev.key === " ")) return; // buttons act on their own keys
	for (const r of rows) if (!r.early && r.run(ev)) { ev.preventDefault(); return; }
}

// ---- start --------------------------------------------------------------------------------------------------------------------
/** Wire the header, the menus, theme, density, the band, the keys and the command palette, and read the stored view (shown by
 *  app.js's showView). */
export function initShell() {
	// Theme first (before anything paints): the stored choice if it is one of THEMES, else atlas.
	{ const t = lsGet("vmh-theme"); document.documentElement.dataset.theme = THEMES.includes(t) ? t : "atlas"; }
	// (final review D5, A11Y-9: the ◐ button's name says the theme on show and the next one, at start and after each press)
	const paintTheme = () => { const t = document.documentElement.dataset.theme, b = $("#theme"); if (b) b.setAttribute("aria-label", `Theme: ${t}, next ${THEMES[(THEMES.indexOf(t) + 1) % THEMES.length]}`); };
	paintTheme();
	$("#theme")?.addEventListener("click", () => {
		const r = document.documentElement, i = THEMES.indexOf(r.dataset.theme);
		r.dataset.theme = THEMES[(i + 1) % THEMES.length]; // an unknown current value (i = -1) goes to atlas
		lsSet("vmh-theme", r.dataset.theme);
		paintTheme();
	});
	{ const d = lsGet("vmh-density"); if (DENSITIES.includes(d)) setDensity(d); }
	for (const o of $$("#account-menu .seg-opt[data-density]")) o.addEventListener("click", () => setDensity(o.dataset.density));
	$("#logout")?.addEventListener("click", async () => {
		clearDrafts(); // Atlas Task 11 (spec §12): the drafts go BEFORE the logout is posted, so none outlives the session
		await fetch("/api/ui/logout", { method: "POST", headers: { "x-requested-with": "vmh000-ui" } }).catch(() => {});
		location.href = "/";
	});
	const more = disclosure($("#more-btn"), $("#more-menu"));
	disclosure($("#account-btn"), $("#account-menu"));
	for (const b of $$(".tabs.views [data-tab]")) b.addEventListener("click", () => {
		const inMore = Boolean(b.closest("#more-menu"));
		showView(b.dataset.tab);
		if (inMore) more(false, true);
	});
	$("#env-show")?.addEventListener("click", () => setSceneBand("shown"));
	// The stored view (validated): an old "3d" is Environment, the older "map" is Network; anything else (or nothing) opens
	// Environment, the default view (spec §12: Environment only for a fresh preference).
	const stored = lsGet("vmh-tab");
	const id = stored === "3d" ? "environment" : stored === "map" ? "network" : stored;
	view = BY_ID.has(id) ? id : "environment";
	band = loadPref("vmh-env-band", "shown", (b) => BANDS.includes(b));
	bandPx = loadPref("vmh-env-band-h", null, (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= BAND_MIN && v <= 4000));
	applySections();
	initBandHandle(); applyBandH();
	document.addEventListener("keydown", onKey);
	initPalette(); // the dialog and the header's ⌘K button (Atlas Task 6)
	hooks.showTab = showView;
	hooks.views = () => VIEWS; // the palette's views (palette.js comes before shell.js: no import back)
	hooks.currentTab = currentView;
	hooks.fleetOnShow = fleetOnShow;
	hooks.setSceneBand = setSceneBand;
	initSkipLinks();
	initUrgent(); // (Atlas phase 3 Task 5)
}
/** Pre-004 R6: the two skip links (index.html, the first Tab stops; shell.css shows each only while it has the focus). They are
 *  handled here rather than followed: the page's state lives in its #fragment, so following href="#…" would change it. "Skip to
 *  agent" leaves focus mode, shows the Agent in the dock and puts the focus on its conversation switcher (the pane's first
 *  control, then the transcript and the composer); "Skip to fleet search" shows the Fleet unless the table is on show already (as
 *  the / key does) and focuses its search. */
function initSkipLinks() {
	$("#skip-agent")?.addEventListener("click", (ev) => {
		ev.preventDefault(); setFocusMode(false); setDockMode("agent");
		($("#conv-switch") ?? $("#prompt"))?.focus();
	});
	$("#skip-search")?.addEventListener("click", (ev) => {
		ev.preventDefault();
		if (fleetOnShow()) $("#fleet-q")?.focus();
		else { showView("fleet"); setTimeout(() => $("#fleet-q")?.focus(), 0); }
	});
}
