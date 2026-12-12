// layout.js: the console's resizable right-hand panel and its focus mode (phase 9).
//
// - A drag handle on the panel's left edge sets its width (CSS variable --panel-w on <body>, read by app.css's grid).
//   It is a real focusable separator: ←/→ resize by 40 px, Home/End jump to the limits, double-click resets. The width
//   is kept in localStorage ("vmh-panel-w") and validated (a number in range) when read back.
// - Focus mode lets the panel take over the chat's column (the rail stays). Toggle with the "focus" button in the
//   panel's tab bar or the key Z; it is kept in localStorage ("vmh-focus"). Asking the agent about a VM leaves focus
//   mode, so the composer is visible.
// - Below 900 px wide the page stacks (app.css) and both controls step aside: the handle is hidden.

import { $, h, loadPref, savePref } from "./core.js";

const MIN_W = 380;
const RAIL_AND_CHAT_MIN = 220 + 360; // the rail plus the narrowest useful chat
const maxW = () => Math.max(MIN_W, window.innerWidth - RAIL_AND_CHAT_MIN);
const layout = { w: loadPref("vmh-panel-w", null, (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= MIN_W && v <= 4000)),
	focus: loadPref("vmh-focus", false, (v) => typeof v === "boolean") };

function applyWidth() {
	const b = document.body;
	if (layout.w === null) b.style.removeProperty("--panel-w");
	else b.style.setProperty("--panel-w", `${Math.min(layout.w, maxW())}px`);
	const hd = $("#panel-handle");
	if (hd) { const w = $(".panel").getBoundingClientRect().width; hd.setAttribute("aria-valuenow", String(Math.round(w))); hd.setAttribute("aria-valuemax", String(maxW())); }
}
function setWidth(px, save = true) { layout.w = px === null ? null : Math.round(Math.max(MIN_W, Math.min(maxW(), px))); applyWidth(); if (save) savePref("vmh-panel-w", layout.w); }

export function setFocusMode(on) {
	layout.focus = on; savePref("vmh-focus", on);
	document.body.classList.toggle("focus-panel", on);
	const b = $("#focus-toggle");
	if (b) { b.setAttribute("aria-pressed", on ? "true" : "false"); b.lastChild.textContent = on ? " chat" : " focus"; /* the label is the text after the "[Z]" hint */ b.title = on ? "Bring the chat back beside the panel (Z)" : "Let the panel take over the chat area (Z)"; }
}
export const toggleFocusMode = () => setFocusMode(!layout.focus);

/** Show a short note in the tab bar for 20 s (the full text stays in its tooltip). One note at a time. */
let noticeTimer = 0;
export function notify(text) {
	const n = $("#panel-notice"); if (!n) return;
	n.textContent = text; n.title = text;
	clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { n.textContent = ""; n.title = ""; }, 20_000);
}

export function initLayout() {
	const panel = $(".panel");
	const handle = h("div", { class: "panel-handle", id: "panel-handle", role: "separator", "aria-orientation": "vertical", "aria-label": "Resize the panel", "aria-valuemin": String(MIN_W), tabindex: "0", title: "Drag to resize the panel; double-click to reset (←/→ with the keyboard)" });
	panel.prepend(handle);
	handle.addEventListener("pointerdown", (ev) => {
		ev.preventDefault(); handle.setPointerCapture(ev.pointerId); document.body.classList.add("resizing");
		const move = (e) => setWidth(window.innerWidth - e.clientX, false);
		const up = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); document.body.classList.remove("resizing"); savePref("vmh-panel-w", layout.w); };
		handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", up);
	});
	handle.addEventListener("dblclick", () => setWidth(null));
	handle.addEventListener("keydown", (ev) => {
		const w = panel.getBoundingClientRect().width;
		const to = { ArrowLeft: w + 40, ArrowRight: w - 40, Home: maxW(), End: MIN_W }[ev.key];
		if (to !== undefined) { ev.preventDefault(); setWidth(to); }
	});
	const tabs = $(".panel .tabs");
	tabs.append(h("div", { class: "grow" }), h("span", { class: "panel-notice", id: "panel-notice", role: "status" }), h("button", { type: "button", class: "nav-item focus-btn", id: "focus-toggle", "aria-pressed": "false", onclick: toggleFocusMode }, h("span", { class: "kbd", text: "[Z]" }), " focus"));
	window.addEventListener("resize", applyWidth);
	applyWidth(); setFocusMode(layout.focus);
}
