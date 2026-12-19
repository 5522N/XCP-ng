// core.js: shared helpers for the vmh000 agent console (phase 9). Every other module imports from here.
//
// What lives here: DOM helpers ($, $$, h), escaping (esc) and the small escaping markdown renderer (md), date and
// size formatters, the api() layer every request goes through, the view() shorthand for the broker's read verbs,
// validated localStorage preferences, and a tiny hook registry that lets modules call each other without
// circular imports (app.js fills it at start).
//
// The api() layer is a seam on purpose: the dev-only mock-up (agent/web-dev/build-mockup.mjs) installs a fixture
// transport with setTransport(), so the very same modules run on fixtures with no network access. In the real console
// no transport is installed and api() uses fetch() against the agent, exactly as before phase 9.
//
// Safety: every string from the server is inserted as text (textContent, the h() "text" attribute) or through
// esc(); md() escapes first and only then adds a fixed set of tags. Guest output (inventory, process names, unit
// names) is untrusted data and follows the same rule.

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Build an element. attrs: "class", "text" (textContent), "html" (only for md() output or fixed markup),
 *  "on<event>" listeners, anything else as an attribute (true → empty attribute; null/undefined/false → left out).
 *  Children: nodes, strings (as text) or arrays of them; null and undefined are skipped. */
export const h = (tag, attrs = {}, ...kids) => {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") el.className = v; else if (k === "text") el.textContent = v; else if (k === "html") el.innerHTML = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : v);
	}
	for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
	return el;
};

// ---- formatters ---------------------------------------------------------------------------------------------
export const fmtDate = (iso) => (iso ? String(iso).slice(0, 16).replace("T", " ").replace(/-/g, ".") : "—"); // Intersect dates: 2026.11.30 11:42
/** A month as Intersect writes dates: "2026-12" → "2026.12". Anything else is returned as text unchanged (never guessed);
 *  null or empty → "—". The one rule for months (the inspector's monthly run, the host tab's last patch month). */
export const fmtMonth = (m) => (m ? String(m).replace(/^(\d{4})-(\d\d)$/, "$1.$2") : "—");
export const gib = (n) => (typeof n === "number" ? `${n.toLocaleString("en-GB", { maximumFractionDigits: 1 })} GiB` : "—");
/** A duration in seconds as a short figure: "45 s", "12 min", "5 h", "12 d". null/NaN → "—". */
export const fmtDur = (s) => {
	if (typeof s !== "number" || !Number.isFinite(s) || s < 0) return "—";
	return s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min` : s < 172_800 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86_400)} d`;
};
/** Seconds since an ISO time (null when absent or unparsable). */
export const ageS = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 1000) : null; };
/** "3 h ago" style age of an ISO time, or "never". */
export const ago = (iso) => { const a = ageS(iso); return a === null ? "never" : `${fmtDur(a)} ago`; };
export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** A thin horizontal bar (the .prog style of the rail); `hot` turns it to the warning colour. Width is set through
 *  the CSSOM, which the Content-Security-Policy allows (no style attribute in markup). */
export function bar(pct, hot = 85) {
	const b = h("div", { class: `prog${pct >= hot ? " hot" : ""}`, role: "img", "aria-label": `${Math.round(pct)} %` }, h("i"));
	b.firstChild.style.width = `${Math.min(100, Math.max(0, pct))}%`;
	return b;
}
export function kv(k, v) { return h("div", { class: "kv" }, h("span", { text: k }), h("span", { class: "num", text: v })); }

// ---- minimal, escaping markdown (the model answers in markdown: tables, lists, bold, code) -----------------------
export function md(src) {
	const lines = esc(src).split("\n");
	const out = [];
	// A task item's marker, after escaping and the inline pass: "[x]" done, "[ ]" open. Fixed markup only.
	const task = (t) => t.replace(/^\[([ xX])\] /, (_m, c) => c === " " ? '<span class="task open" aria-label="to do">○</span> ' : '<span class="task done" aria-label="done">✓</span> ');
	const inline = (t) => t.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|\W)\*([^*\s][^*]*)\*(?=\W|$)/g, "$1<em>$2</em>");
	for (let i = 0; i < lines.length; ) {
		const l = lines[i];
		if (/^```/.test(l)) { const buf = []; i++; while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]); i++; out.push(`<pre class="code">${buf.join("\n")}</pre>`); continue; }
		if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
			const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
			const head = cells(l); i += 2; const rows = [];
			while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
			out.push(`<table class="table"><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
			continue;
		}
		// A horizontal rule: a line of three or more dashes, stars or underscores on its own (tables were handled above).
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push("<hr>"); i++; continue; }
		// Bullet lists; an item starting "[x] " or "[ ] " is a task and gets a fixed tick or circle (text, no input).
		if (/^\s*[-*] /.test(l)) { const items = []; while (i < lines.length && /^\s*[-*] /.test(lines[i])) items.push(task(inline(lines[i++].replace(/^\s*[-*] /, "")))); out.push(`<ul>${items.map((x) => `<li>${x}</li>`).join("")}</ul>`); continue; }
		// Block quotes ("> " arrives escaped as "&gt; ").
		if (/^\s*&gt; ?/.test(l)) { const q = []; while (i < lines.length && /^\s*&gt; ?/.test(lines[i])) q.push(inline(lines[i++].replace(/^\s*&gt; ?/, ""))); out.push(`<blockquote>${q.join("<br>")}</blockquote>`); continue; }
		if (/^\s*\d+[.)] /.test(l)) { const items = []; while (i < lines.length && /^\s*\d+[.)] /.test(lines[i])) items.push(inline(lines[i++].replace(/^\s*\d+[.)] /, ""))); out.push(`<ol>${items.map((x) => `<li>${x}</li>`).join("")}</ol>`); continue; }
		// Headings: # and ## become h3, deeper levels h4 (the transcript is a small column; h1/h2 would shout).
		if (/^#{1,6} /.test(l)) { const tag = /^#{1,2} /.test(l) ? "h3" : "h4"; out.push(`<${tag}>${inline(l.replace(/^#+ /, ""))}</${tag}>`); i++; continue; }
		if (!l.trim()) { i++; continue; }
		const para = []; while (i < lines.length && lines[i].trim() && !/^(```|\s*[-*] |\s*\d+[.)] |#{1,6} |\s*\||\s*&gt; ?)/.test(lines[i])) para.push(inline(lines[i++]));
		if (para.length) out.push(`<p>${para.join("<br>")}</p>`); else { out.push(`<p>${inline(l)}</p>`); i++; }
	}
	return out.join("");
}

// ---- the api layer ---------------------------------------------------------------------------------------------
// transport: null in the real console (fetch is used); the mock-up installs { api(path, opts) → Promise<{status, body}>,
// stream(url) → an EventSource-like object }. Nothing else in the console talks to the network directly, apart from
// the two fire-and-forget calls in approvals.js and app.js (client-error trace, logout), which are harmless to miss.
let transport = null;
export function setTransport(t) { transport = t; }

/** An error that keeps the HTTP status, so callers can tell 409/429 (refresh) or 404 apart from other failures. */
export class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }

/**
 * A request to the agent: resolves with its JSON answer, rejects with an ApiError (the HTTP status) or the network failure; a 401
 * sends the page to the sign-in page.
 *
 * `opts.timeoutMs` (final review C1, ruling FR-C1): OPT-IN per call, never a default. When given (> 0), a request that has not
 * answered within it rejects with an ApiError of status 0 and `timeout: true` ("timed out after N s"), and the fetch is aborted.
 * The send path (floor read, POST, Check) and the scheduler's reads pass one, so a hung request ends in their existing failure
 * paths instead of holding "sending", "checking" or a job's busy flag for good; slow legitimate POSTs (collect inventory, an
 * explain ask, approvals' actions) pass none and keep no limit. The limit covers both the fetch and the mock-up's transport (whose
 * test seams delay answers): it races the request, so a transport that ignores the abort signal is still cut off.
 */
export async function api(path, opts = {}) {
	const { timeoutMs, ...rest } = opts;
	if (!(Number(timeoutMs) > 0)) return request(path, rest);
	const ctl = typeof AbortController === "function" ? new AbortController() : null;
	let timer = 0;
	const deadline = new Promise((_, reject) => {
		timer = setTimeout(() => {
			ctl?.abort();
			const e = new ApiError(`timed out after ${Math.round(timeoutMs / 1000)} s`, 0); e.timeout = true; reject(e);
		}, timeoutMs);
	});
	try { return await Promise.race([request(path, ctl ? { ...rest, signal: ctl.signal } : rest), deadline]); }
	finally { clearTimeout(timer); }
}
/** One request, with no time limit of its own (api() adds the opt-in one). */
async function request(path, opts) {
	if (transport) {
		const r = await transport.api(path, opts);
		if (r.status >= 400) throw new ApiError(r.body?.error ?? `HTTP ${r.status}`, r.status);
		hooks.signedIn(); // (an answered authenticated request: the composer clears a stale sign-out marker, once)
		return r.body;
	}
	const r = await fetch(path, { credentials: "same-origin", ...opts, headers: { "x-requested-with": "vmh000-ui", ...(opts.body ? { "content-type": "application/json" } : {}), ...(opts.headers ?? {}) } });
	if (r.status === 401) { location.href = "/"; throw new ApiError("signed out", 401); }
	// Atlas Task 23 (Codex 005-01): the body is parsed here, and a 2xx answer whose body does not parse (cut short in transit, empty,
	// not JSON) is a FAILED read: ApiError "unreadable answer" with `unreadable` set, never `{}`, which every caller would take as a
	// good answer saying nothing (a free lock, no plans, no window). The agent's only bodiless answers (204: POST /api/ui/logout and
	// /api/ui/client-error) are sent with raw fetch, never through api(). A non-2xx answer keeps its HTTP status whatever its body.
	let j, parsed = true;
	try { j = JSON.parse(await r.text()); } catch { parsed = false; }
	if (!r.ok) throw new ApiError((parsed ? j?.error : undefined) ?? `HTTP ${r.status}`, r.status);
	if (!parsed) { const e = new ApiError("unreadable answer", r.status); e.unreadable = true; throw e; }
	hooks.signedIn(); // (Task 18 carry: the first answered authenticated request is the sign-in; composer.js clears a stale marker)
	return j;
}
/** Open the Server-Sent Events stream of a conversation (the mock-up replaces it with a fixture stream). */
export const openStream = (url) => (transport ? transport.stream(url) : new EventSource(url));
/** A broker read verb through the agent: /api/view/<verb>[?query]; `opts` passes on to api() (a scheduler read's timeoutMs). */
export const view = (v, q = "", opts = {}) => api(`/api/view/${v}${q}`, opts);
/** The time limit of a scheduler job's read (final review C1/ST-5, opt-in per call): long enough that a slow but working broker
 *  (its own reads are bounded at 240 s by the agent) is not called "unknown" on a safety chip after a few seconds, short enough
 *  that a hung request ends and the job reads again at its next period instead of staying busy. Not measured against the live
 *  agent: set, not tested live. */
export const READ_TIMEOUT_MS = 90_000;
export const nameQ = (name) => `?name=${encodeURIComponent(name)}`;

// ---- preferences (localStorage) ---------------------------------------------------------------------------------
// Values are stored as JSON and VALIDATED on the way back: a stored value from an older version, a hand-edited one or
// an inherited property name ("constructor") must never break the page on every load (E083). Every reader passes a
// check; anything that fails it falls back to the default. Storage can be unavailable (private window): both helpers
// swallow those errors.
export function loadPref(key, fallback, check) {
	try { const raw = localStorage.getItem(key); if (raw === null) return fallback; const v = JSON.parse(raw); return check(v) ? v : fallback; }
	catch { return fallback; }
}
export function savePref(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} }
/** Is v one of the own keys of the table (never an inherited name)? */
export const oneOf = (table, v) => typeof v === "string" && Object.hasOwn(table, v);

// ---- the global motion switch (Atlas phase 1 Task 1) --------------------------------------------------------------
// html[data-motion] is "on" or "off", kept in localStorage vmh-motion as the plain string. The header's "." key (app.js)
// and the 3D toolbar's motion button (scene3d.js) both drive it; atlas.css, app.css and scene3d.css stop transitions and
// animations under "off" or prefers-reduced-motion. It never touches a timer: pausing motion never pauses polling.
// Import-clean: nothing here runs at import (web-dev/units-test.mjs imports core.js in Node); the DOM and storage are
// touched only when a function is called.
const MOTION_KEY = "vmh-motion";
let motionMq = null; // the system's prefers-reduced-motion query, made on first use (never at import) and then reused
/** True when the page should not animate: the console's switch is off OR the system asks for reduced motion. Read
 *  fresh on every call (scene3d-gfx asks several times a frame; the media query list is cached, its .matches is live),
 *  so either change applies at once. */
export function reducedMotion() {
	if (typeof document === "undefined") return false;
	motionMq ??= globalThis.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
	return document.documentElement.dataset.motion === "off" || Boolean(motionMq?.matches);
}
/** The switch's own state (the system preference aside): true when motion is on. */
export const motionOn = () => typeof document === "undefined" || document.documentElement.dataset.motion !== "off";
/** Set the switch, store it, and say so on <html> (observers such as the 3D scene react to the attribute). */
export function setMotion(on) {
	document.documentElement.dataset.motion = on ? "on" : "off";
	try { localStorage.setItem(MOTION_KEY, on ? "on" : "off"); } catch {}
}
/** Apply the stored switch at start. An absent or unknown value means on, except that the 3D tab's old switch
 *  (vmh-3d-motion, JSON false) migrates to off: an owner who turned the scene's motion off keeps it off. */
export function initMotion() {
	let v = null, old = null;
	try { v = localStorage.getItem(MOTION_KEY); old = localStorage.getItem("vmh-3d-motion"); } catch {}
	if (v === "on" || v === "off") { document.documentElement.dataset.motion = v; return; }
	setMotion(old !== "false");
}

// ---- disclosures (Atlas phase 1 Task 4, shared since Task 5) ---------------------------------------------------------
/**
 * Wire a disclosure: a button (aria-expanded) that shows and hides a non-modal panel. A click on the button toggles it; a
 * pointerdown outside both closes it; Esc (anywhere, the panel's own fields included) closes it and returns the focus to the
 * button, and never reaches the page's keys. `onOpen` runs after the panel is shown, `onClose` after it is hidden.
 * Returns set(on, refocus = false), which opens or closes it from code (an Esc-like close passes refocus = true).
 * Import-clean: nothing runs until it is called (with the DOM).
 */
/** The inline properties clampPopover sets (and clears first). */
const CLAMP_PROPS = ["translate", "max-width", "min-width", "max-height", "overflow-y", "position", "top"];
/**
 * Ruling P5-A (Codex review 005 evidence, Observation 1): a popover that hangs from the header (a menu, the evidence panel, the
 * reviews tray, the window detail, the +N list) is kept wholly inside the window. At real 200 % zoom (a 720 x 460 CSS window) the
 * 620 px tray, right-aligned under its button, started 283 px left of the window and could not be scrolled to.
 *
 * After the panel is placed by its own rules (CSS, and --tray-right where its module anchors it), this:
 *   - caps its width at the window less 2 x `margin` (its own CSS cap kept when narrower; a min-width wider than the room gives way);
 *   - shifts it sideways (the CSS `translate` property) until its right edge is at most `margin` from the window's right edge and
 *     then its left edge at least `margin` from the left (the left edge wins when the panel is as wide as the room);
 *   - when its top is not in the window (the page is scrolled down, as when the dock's review strip opens the tray at 200 %, where
 *     the header lies a window or more above), it is held at `margin` from the window's top (position: fixed) instead of opening
 *     out of sight;
 *   - caps its height at what is left below its top (at least 120 px), scrolling inside, so its bottom stays on screen too.
 * Every inline value it sets is cleared first, so a later call (a resize, a re-anchor) starts from the panel's own placement.
 * Geometry goes through the CSSOM only (the console's CSP forbids style attributes in markup). A hidden panel is left alone.
 * @param {HTMLElement|null} panel the open popover
 * @param {number} margin the gap kept to the window's edges, in CSS px (default 8, the ruling's figure)
 */
export function clampPopover(panel, margin = 8) {
	if (!panel || panel.hidden || !panel.getClientRects().length) return;
	const s = panel.style;
	for (const p of CLAMP_PROPS) s.removeProperty(p);
	const vw = document.documentElement.clientWidth, vh = window.innerHeight, room = Math.max(0, vw - 2 * margin);
	const cs = getComputedStyle(panel), cssMax = parseFloat(cs.maxWidth);
	s.setProperty("max-width", `${Number.isFinite(cssMax) ? Math.min(cssMax, room) : room}px`);
	if (parseFloat(cs.minWidth) > room) s.setProperty("min-width", `${room}px`);
	{ const t = panel.getBoundingClientRect().top; if (t < 0 || t > vh - 48) { s.setProperty("position", "fixed"); s.setProperty("top", `${margin}px`); } }
	const r = panel.getBoundingClientRect();
	let dx = 0;
	if (r.right > vw - margin) dx = vw - margin - r.right;
	if (r.left + dx < margin) dx = margin - r.left;
	if (Math.abs(dx) >= 0.5) s.setProperty("translate", `${Math.round(dx)}px 0`);
	if (r.bottom > vh - margin) {
		const top = Math.max(0, r.top);
		s.setProperty("max-height", `${Math.max(120, Math.floor(vh - margin - top))}px`);
		s.setProperty("overflow-y", "auto");
	}
}
/**
 * Final review 2 (T5, pre-005 Minor 1): a header popover that closes drops clampPopover's inline placement, so a later opening (the
 * window resized meanwhile, or the panel reopened from another anchor) never starts from a stale clamp. Only these properties are
 * cleared: a module's own placement (reviews.js's --tray-right) stays.
 * @param {HTMLElement|null} panel the popover that closed
 */
export function unclampPopover(panel) {
	if (!panel) return;
	for (const p of CLAMP_PROPS) panel.style.removeProperty(p);
}
// One resize listener for every open header popover (registered by the first disclosure; it runs a frame later, after any
// module's own re-anchoring on the same resize, such as reviews.js's place()).
let clampWired = false;
function wireClamp() {
	if (clampWired) return;
	clampWired = true;
	window.addEventListener("resize", () => requestAnimationFrame(() => { for (const p of document.querySelectorAll(".top .menu:not([hidden])")) clampPopover(p); }));
}

export function disclosure(btn, panel, onOpen, onClose) {
	wireClamp();
	const set = (on, refocus = false) => {
		if (!btn || !panel) return;
		if (panel.hidden === !on) { if (!on && refocus) btn.focus(); return; }
		panel.hidden = !on; btn.setAttribute("aria-expanded", on ? "true" : "false");
		// (P5-A: placed by its module first, then kept inside the window)
		if (on) { onOpen?.(); if (panel.closest(".top")) clampPopover(panel); }
		else { onClose?.(); unclampPopover(panel); if (refocus) btn.focus({ preventScroll: true }); } // (T5: no stale clamp)
	};
	btn?.addEventListener("click", () => set(panel.hidden));
	const esc = (ev) => { if (ev.key !== "Escape" || panel.hidden) return; ev.stopPropagation(); ev.preventDefault(); set(false, true); };
	btn?.addEventListener("keydown", esc); panel?.addEventListener("keydown", esc);
	document.addEventListener("pointerdown", (ev) => { if (panel && !panel.hidden && !ev.target.closest?.(`#${btn.id}, #${panel.id}`)) set(false); });
	// Esc anywhere closes an open panel (the button may have lost the focus to the page); it then never reaches the page's keys.
	document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && panel && !panel.hidden) { ev.stopPropagation(); ev.preventDefault(); set(false, true); } }, true);
	return set;
}

// ---- the workspace selection (Atlas phase 1 Task 2; spec §12, 001-03) ------------------------------------------------
// One of the console's four independent identities (the others: the open conversation, the fleet's ticked rows, the open
// review). It names the guest the workspace is about, keyed by VM uuid with its current name: a row click, a 3D pick or
// [ / ] in the inspector SET it; the Inspector follows it (in the background while the dock shows the Agent) and the dock's
// toggle reads "Inspector · <name>". Setting it never switches the dock: only an explicit open does (hooks.openInspector).
// Import-clean: nothing runs at import; listeners are called synchronously, in the order they subscribed, and only when the
// selection really changes (another uuid or name, or to or from none). Limits: kept in memory only (a reload starts empty).
let selCur = null;
const selFns = new Set();
export const selection = {
	/** The selected guest ({ uuid, name }) or null. */
	get: () => selCur,
	/** Select a guest ({ uuid, name }; uuid may be null for a VM the model has no uuid for) or clear it (null). `source` names
	 *  the caller ("fleet", "scene", "step", "open", "esc", "gone"…) and is passed to the listeners. */
	set(vm, source = "") {
		const next = vm && typeof vm.name === "string" && vm.name ? { uuid: typeof vm.uuid === "string" ? vm.uuid : null, name: vm.name } : null;
		if (next?.uuid === selCur?.uuid && next?.name === selCur?.name) return;
		selCur = next;
		for (const fn of [...selFns]) fn(selCur, source);
	},
	/** Subscribe to changes: fn(vm | null, source). Returns the unsubscribe function. */
	on(fn) { selFns.add(fn); return () => selFns.delete(fn); },
};

// ---- hooks between modules --------------------------------------------------------------------------------------
// The module named with each hook sets it at start; modules call them instead of importing a module that comes LATER in the
// bundle (no import cycles, and the mock-up bundle can concatenate the modules in a fixed order: build-mockup.mjs ORDER, where
// shell and app come after every view module). Each default below is a no-op, so a hook called before its module ran does nothing.
//   showTab(name)          switch the workspace's view (shell.js showView; Atlas Task 3)
//   openInspector(vm)      an EXPLICIT open (vm = a name or { uuid, name }; uuid first): select the VM and switch the dock to the Inspector (Atlas Task 2; Enter on a row,
//                          the 3D card's "open in inspector", a network chip); a plain selection is selection.set()
//   setDockMode(mode)      show the dock's "agent" or "inspector" (dock.js sets it; it also leaves focus mode)
//   askAbout(list, text?)  add these guests ({ uuid, name }, Task 20) or scopes (plain strings) as context chips of the composer's
//                          draft (text, if any, into the field), show the Agent and focus the field; never sends (composer.js, Task 11)
//   setComposerFor(name)   point the composer at the conversation just opened (composer.js sets it; chat.js calls it, since
//                          composer.js comes after chat.js in the bundle: Atlas Task 11)
//   renderApprovals(opts?) re-read the approvals list and redraw the reviews tray (reviews.js refreshReviews since Atlas Task 5;
//                          the name is kept: approvals.js's deny, withdraw and revoke and inspector.js's STOP call it)
//   openReview(planId)     open the reviews tray on one plan (reviews.js; richtext's plan chips in the transcript, Atlas Task 13)
//   currentTab()           the view on show (shell.js currentView): environment, fleet, signals, host, watch, network, …
//   fleetOnShow()          is the fleet table on show (Fleet, or Environment unless its scene band is full; shell.js)? Ask
//                          this, never currentTab() === "fleet", wherever the question is "can the owner see the table"
//   setSceneBand(band)     the Environment view's scene band: "shown" | "collapsed" | "full" (shell.js; the scene's
//                          "full height" button)
//   notify(text)           a short note in the header's notice line (e.g. "db-01 is no longer in Xen Orchestra")
//   openReport(id)         open an incident report's view in the Watch tab (panels.js sets it; the mock-up's &report=)
//   openMemory(id)         open the Memory tab on one entry (memory.js sets it; an incident report's citation links, richtext's
//                          memory chips in the transcript, Atlas Task 13)
//   openConversation(name) show a conversation in the Agent dock (chat.js sets it, Atlas Task 9; an explanation's "explain-…"
//                          link, the palette's conversations)
//   views()                the views in the header's order, [{ id, key, label, more }] (shell.js VIEWS; the palette, Atlas Task 6)
//   conversations()        the conversation rows the switcher lists, [{ name, id, archived, … }] (chat.js; the palette, Atlas Task 6)
//   setWatchCount(n), refreshShared(), windowsChanged(), approvalsChanged()
//                          runtime.js (Atlas Task 4): the Watch chip's count, a re-read of the shared sources (the scene's
//                          vmh:refresh), the delegated-window chip and the evidence panel after the approvals changed
//   pollRuns()             poll.js: each job's run count (the mock-up's window.__mock.pollRuns; the idle-budget checks)
//   chatStats(), activityStats()
//                          chat.js and activity.js: their counters for the tests (window.__mock.chatStats / activityStats)
/** URLs of signed-in media the console shows as images (an <img> asks with the session cookie). The mock-up replaces these
 *  with data: URLs, since a file:// page has no agent to ask (mock-shim.js). */
/** Roadmap 3.2: the broker's own approval page and passkey page (served by the broker on the Mac, never by the agent; every
 *  approval made there is recorded in the signed audit trail). The console only LINKS to them; it never sends anything there. */
export const BROKER_APPROVE = "http://localhost:8471/approve/";
export const BROKER_PASSKEYS = "http://localhost:8471/approve/passkeys";
/** A plan id as the broker makes them ("p-" and 10 to 40 lower-case letters or digits; the console's own approve routes use
 *  the same pattern), safe to put in the broker page's URL path. Anything else gets no link. */
export const PLAN_ID_RE = /^p-[a-z0-9]{10,40}$/;
export const media = { restoreShot: (uuid) => `/api/restores/${encodeURIComponent(uuid)}/screenshot` };
export const hooks = { showTab() {}, openInspector() {}, setDockMode() {}, askAbout() {}, setComposerFor() {}, signedIn() {}, renderApprovals() {}, openReview() {}, currentTab: () => "environment", fleetOnShow: () => false, setSceneBand() {}, notify() {}, openReport() {}, openMemory() {}, openConversation() {}, pollRuns: () => ({}), views: () => [], conversations: () => [] };
