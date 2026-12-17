// dock.js: the console's right-hand DOCK (Atlas phase 1 Task 2; spec §4.1, §12 001-03). It replaces layout.js.
//
// The page is a header, the WORKSPACE (the current view) and the dock. The dock holds the Inspector (#insp-dock) or the Agent
// (#agent-dock: the conversation switcher, approvals, transcript, live row and composer), chosen by a two-segment control.
// - Mode: "agent" | "inspector", kept in localStorage vmh-dock-mode (default agent). setDockMode() is for EXPLICIT acts only
//   (the segment control, an explicit open of a guest, askAbout); a plain selection never switches it (selection in core.js).
// - Widths: remembered per mode (vmh-dock-w-agent, vmh-dock-w-insp; null = the default clamp(480px, 30vw, 560px) and
//   clamp(400px, 28vw, 450px)), each resizable from 360 px to innerWidth - 640 (the workspace keeps at least 640 px). They
//   reach the CSS as --dock-w-agent / --dock-w-insp on <body> (CSSOM, allowed by the CSP), always the EFFECTIVE width: the
//   stored value (or the default) clamped to what the window allows now. The stored values change only when the owner drags,
//   uses the handle's keys or double-clicks it, never on a window resize (Review Focus 2).
// - Split (opt-in, vmh-dock-split): Inspector and Agent SIDE BY SIDE, each at its own width, only while innerWidth >= 1800;
//   narrower, the split button is disabled with the reason in its title and the dock shows the selected mode; wider again,
//   the split comes back. The handle on the dock's left edge resizes the pane it borders: the Inspector in split and
//   inspector mode, the Agent in agent mode.
// - Focus mode (Z, vmh-focus): the dock is hidden and the workspace takes the whole width (body.focus-workspace).
// - The handle is a real focusable separator: ←/→ resize by 40 px (← widens), Home/End jump to the limits, double-click resets
//   the shown pane's width to its default. Pointer capture keeps a fast drag on the handle.
// - notify(): a short note (20 s) in the header's notice line (#panel-notice, index.html since Atlas Task 3).
// State for tests and later tasks is reflected on <body>: data-dock-mode = the selected mode, data-dock = what is on show
// (agent | inspector | split), class focus-workspace. Below 900 px wide the page stacks (shell.css) and the handle steps aside.

import { $, h, hooks, loadPref, savePref } from "./core.js";

const MIN_W = 360, WORKSPACE_MIN = 640, SPLIT_MIN = 1800, STEP = 40;
const MODES = ["agent", "inspector"];
const W_KEY = { agent: "vmh-dock-w-agent", inspector: "vmh-dock-w-insp" };
const W_VAR = { agent: "--dock-w-agent", inspector: "--dock-w-insp" };
/** The default width of a pane at the current window width (the same clamps shell.css falls back to). */
const defaultW = (m) => (m === "agent" ? Math.min(560, Math.max(480, 0.30 * window.innerWidth)) : Math.min(450, Math.max(400, 0.28 * window.innerWidth)));
const okW = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= MIN_W && v <= 4000);
const okBool = (v) => typeof v === "boolean";
// Filled by initDock() (storage is read there, never at import). label: the guest named on the Inspector segment.
const st = { mode: "agent", split: false, focus: false, w: { agent: null, inspector: null }, label: "", ready: false };

/** Is the split on show now (wanted, and the window wide enough)? */
const splitOn = () => st.split && window.innerWidth >= SPLIT_MIN;
/** The pane the handle borders (the dock's leftmost pane on show). */
const edgePane = () => (splitOn() ? "inspector" : st.mode);
/** The largest width pane `m` may take now: the workspace keeps WORKSPACE_MIN, and in split the other pane keeps its width. */
function maxW(m) {
	let room = window.innerWidth - WORKSPACE_MIN;
	if (splitOn()) room -= m === "inspector" ? effW("agent") : MIN_W;
	return Math.max(MIN_W, room);
}
/** The width pane `m` is drawn at now: its stored width or default, clamped to [MIN_W, maxW]. In split the Agent is clamped
 *  first (leaving the Inspector at least MIN_W), then the Inspector to what is left. */
function effW(m) {
	const want = st.w[m] ?? defaultW(m);
	const cap = splitOn() && m === "agent" ? window.innerWidth - WORKSPACE_MIN - MIN_W : m === "agent" ? window.innerWidth - WORKSPACE_MIN : maxW(m);
	return Math.round(Math.max(MIN_W, Math.min(Math.max(MIN_W, cap), want)));
}

/** Apply the current state to the page: body attributes and classes, the panes' visibility, the widths, the controls. Never
 *  writes storage. */
function apply() {
	const was = document.activeElement; // (A11Y-5: where the keyboard focus was, to hand it on if its pane hides below)
	const b = document.body, split = splitOn(), shown = split ? "split" : st.mode;
	b.dataset.dockMode = st.mode; b.dataset.dock = shown;
	b.classList.toggle("focus-workspace", st.focus);
	for (const m of MODES) b.style.setProperty(W_VAR[m], `${effW(m)}px`);
	const ins = $("#insp-dock"), ag = $("#agent-dock");
	if (ins) ins.hidden = !(split || st.mode === "inspector");
	if (ag) ag.hidden = !(split || st.mode === "agent");
	for (const m of MODES) { const s = $(`#dock-${m === "agent" ? "agent" : "insp"}-btn`); if (s) { const on = st.mode === m; s.classList.toggle("active", on); s.setAttribute("aria-pressed", on ? "true" : "false"); } }
	const ib = $("#dock-insp-btn"); if (ib) { ib.textContent = st.label ? `Inspector · ${st.label}` : "Inspector"; ib.title = ib.textContent; } // (title: A11Y-7, the segment is cut at 28ch)
	const sb = $("#dock-split");
	if (sb) {
		const wide = window.innerWidth >= SPLIT_MIN;
		sb.disabled = !wide; sb.setAttribute("aria-pressed", split ? "true" : "false"); sb.classList.toggle("active", split);
		sb.title = wide ? (st.split ? "Show one pane at a time" : "Show the Inspector and the Agent side by side") : `Split needs a window 1800 px wide or more (now ${window.innerWidth} px)`;
	}
	const hd = $("#dock-handle");
	if (hd) { const m = edgePane(); hd.setAttribute("aria-valuenow", String(effW(m))); hd.setAttribute("aria-valuemin", String(MIN_W)); hd.setAttribute("aria-valuemax", String(maxW(m))); hd.setAttribute("aria-label", `Resize the ${m === "agent" ? "Agent" : "Inspector"} pane`); }
	const fb = $("#focus-toggle");
	if (fb) { fb.setAttribute("aria-pressed", st.focus ? "true" : "false"); fb.lastChild.textContent = st.focus ? " dock" : " focus"; /* the word after the "[Z]" hint (span.focus-word, hidden under 1800 px) */ fb.title = st.focus ? "Bring the dock back (Z)" : "Hide the dock: the view takes the whole width (Z)"; }
	handOn(was);
}
/**
 * Final review D5 (A11Y-5): C, I, Z and the dock's segments can hide the pane (or the whole dock) that holds the keyboard focus,
 * which would drop it to the page's body and restart the Tab order and a screen reader's place from the top. The focus goes on
 * to the shown pane's main element (the Agent's transcript, the Inspector's title), else its segment button; in focus mode (no
 * dock) to the focus button.
 */
function handOn(was) {
	if (!was || was === document.body || !$("#dock")?.contains(was)) return;
	const pane = was.closest("#insp-dock, #agent-dock");
	if (!(document.body.classList.contains("focus-workspace") || (pane && pane.hidden))) return;
	const to = document.body.classList.contains("focus-workspace") ? $("#focus-toggle")
		: st.mode === "agent" ? $("#transcript") : $("#insp-title") ?? $("#dock-insp-btn");
	to?.focus({ preventScroll: true });
}

/** Set pane m's width (px, or null for its default), clamped, and store it unless `save` is false (during a drag). */
function setWidth(m, px, save = true) {
	st.w[m] = px === null ? null : Math.round(Math.max(MIN_W, Math.min(maxW(m), px)));
	apply();
	if (save) savePref(W_KEY[m], st.w[m]);
}

/** Show the dock's "agent" or "inspector" pane (an explicit act: it also leaves focus mode, so what was asked for is seen). */
export function setDockMode(m) {
	if (!MODES.includes(m)) return;
	st.mode = m; savePref("vmh-dock-mode", m);
	if (st.focus) { st.focus = false; savePref("vmh-focus", false); }
	apply();
}
/** The selected mode ("agent" | "inspector"; in split both are on show and this is what the dock falls back to). */
export const dockMode = () => st.mode;
/** The guest named on the Inspector segment ("Inspector · <text>"); empty → "Inspector". */
export function setDockLabel(text) { st.label = String(text ?? ""); if (st.ready) apply(); }
export function setFocusMode(on) { st.focus = Boolean(on); savePref("vmh-focus", st.focus); apply(); }
export const toggleFocusMode = () => setFocusMode(!st.focus);
/** Want the split (it shows only while the window is 1800 px wide or more). */
export function setSplit(on) { st.split = Boolean(on); savePref("vmh-dock-split", st.split); apply(); }

/** Show a short note in the header's notice line for 20 s (the full text stays in its tooltip). One note at a time. */
let noticeTimer = 0;
export function notify(text) {
	const n = $("#panel-notice"); if (!n) return;
	n.textContent = text; n.title = text;
	clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { n.textContent = ""; n.title = ""; }, 20_000);
}
/** Clear the notice line now, but only while it still shows `text` (a newer note is left alone). Pre-004 R5: a removal notice is
 *  stale once the operator has selected another guest. */
export function clearNotice(text) {
	const n = $("#panel-notice"); if (!n || n.textContent !== text) return;
	clearTimeout(noticeTimer); n.textContent = ""; n.title = "";
}

export function initDock() {
	st.mode = loadPref("vmh-dock-mode", "agent", (v) => MODES.includes(v));
	st.split = loadPref("vmh-dock-split", false, okBool);
	st.focus = loadPref("vmh-focus", false, okBool);
	for (const m of MODES) st.w[m] = loadPref(W_KEY[m], null, okW); // the old single panel width (vmh-panel-w) is ignored
	const dock = $("#dock");
	const handle = h("div", { class: "dock-handle", id: "dock-handle", role: "separator", "aria-orientation": "vertical", tabindex: "0", title: "Drag to resize the dock; double-click to reset (←/→ with the keyboard)" });
	dock.prepend(handle);
	handle.addEventListener("pointerdown", (ev) => {
		ev.preventDefault(); handle.setPointerCapture(ev.pointerId); document.body.classList.add("resizing");
		const m = edgePane(), x0 = ev.clientX, w0 = effW(m);
		const move = (e) => setWidth(m, w0 + (x0 - e.clientX), false); // the handle is on the left edge: moving left widens
		const up = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); handle.removeEventListener("pointercancel", up); document.body.classList.remove("resizing"); savePref(W_KEY[m], st.w[m]); };
		handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", up); handle.addEventListener("pointercancel", up);
	});
	handle.addEventListener("dblclick", () => setWidth(edgePane(), null));
	handle.addEventListener("keydown", (ev) => {
		const m = edgePane(), w = effW(m);
		const to = { ArrowLeft: w + STEP, ArrowRight: w - STEP, Home: maxW(m), End: MIN_W }[ev.key];
		if (to !== undefined) { ev.preventDefault(); setWidth(m, to); }
	});
	$("#dock-insp-btn")?.addEventListener("click", () => setDockMode("inspector"));
	$("#dock-agent-btn")?.addEventListener("click", () => setDockMode("agent"));
	$("#dock-split")?.addEventListener("click", () => setSplit(!st.split));
	// The notice line and the focus-mode button sit in the header (index.html, Atlas Task 3); the button's label is set by apply().
	$("#focus-toggle")?.addEventListener("click", toggleFocusMode);
	window.addEventListener("resize", apply); // recompute only: a resize never changes a stored preference
	hooks.setDockMode = setDockMode;
	st.ready = true;
	apply();
}
