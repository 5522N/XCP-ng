// runtime.js: the header's runtime pair and status chips, the runtime evidence panel and the shared reads behind them (Atlas
// phase 1 Task 4; spec §12, review 001-07).
//
// The runtime pair (one button, #runtime-btn, which opens the evidence panel #evidence):
//   #chip-stream  the conversation stream: "stream · live", "stream · reconnecting since HH:MM" (from the first error until the
//                 stream opens again), "stream · offline since HH:MM" (closed, and the agent did not answer). app.js reports
//                 the stream's state (setStream) and every event on it (noteStreamEvent).
//   #chip-agent   the agent as the stream's "live" events say: "agent · idle", "agent · working", "agent · stopped"; "agent ·
//                 unknown" until a live event has arrived on the current stream (a stream that errored forgets it: setAgent(null)).
// The status chips (#status-tags), each a fixed element of index.html:
//   #approval-tag (approvals.js), #chip-window (the open delegated windows, read by approvals.js), #watch-tag (the duties not ok),
//   #chip-lock (the ops lock and its holder), #chip-health (the host checks), #chip-model (the agent's model).
// Room (ruling T3-a): when the chips do not all fit the header, the least urgent (highest data-rank; the mock-up's own tag first)
// step aside, one at a time, into +N (#chip-more), a disclosure that lists them; a chip is never clipped or silently hidden.
// The stream and agent chips never step aside.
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

import { $, h, api, view, kv, bar, hooks } from "./core.js";
import { fleet } from "./model.js";
import { every } from "./poll.js";
import { approvals } from "./approvals.js";
import { panelCache } from "./panels.js";

const hhmm = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 5);
const hhmmss = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 8);
/** One line of chip text: control characters replaced, at most `n` characters (… when cut). */
const clip = (s, n) => { const t = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " "); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** The runtime state the chips and the evidence show. */
const rt = { stream: "connecting", streamAt: 0, since: 0, lastEvent: 0, live: null, liveAt: 0 };

// ---- the chips -------------------------------------------------------------------------------------------------------------------
function setChip(id, text, cls, title = "") {
	const c = $(`#${id}`); if (!c) return;
	// The lock and window chips hold their words in an inner span that CSS shortens with an ellipsis (ruling T4-a: the whole text
	// is in the title, the +N list and the evidence panel); the other chips hold plain text.
	if (id === "chip-lock" || id === "chip-window") c.replaceChildren(h("span", { class: "chip-t", text })); else c.textContent = text;
	c.className = `tag ${cls} chip`.replace(/\s+/g, " "); c.title = title;
	relayout();
}
function paintStream() {
	const word = rt.stream === "live" ? "stream · live" : rt.stream === "reconnecting" ? `stream · reconnecting since ${hhmm(rt.since)}` : rt.stream === "offline" ? `stream · offline since ${hhmm(rt.since)}` : "stream · connecting";
	setChip("chip-stream", word, rt.stream === "live" ? "" : rt.stream === "offline" ? "bad" : rt.stream === "reconnecting" ? "warn" : "muted",
		rt.lastEvent ? `last event ${hhmmss(rt.lastEvent)}` : "no event yet");
}
const agentWord = () => (!rt.live ? "unknown" : rt.live.busy ? "working" : rt.live.failure ? "stopped" : "idle");
function paintAgent() { setChip("chip-agent", `agent · ${agentWord()}`, rt.live?.busy ? "live" : rt.live?.failure ? "bad" : "muted", rt.live ? `from the stream's live events, ${hhmmss(rt.liveAt)}` : "no live event on the current stream yet"); }

/**
 * The conversation stream's state: "live" (open), "reconnecting" (an error; the browser or app.js reopens it) or "offline"
 * (closed and the agent did not answer). `at` is when it changed; "since" stays at the first error until the stream is live again.
 */
export function setStream(state, at = Date.now()) {
	if (!["live", "reconnecting", "offline"].includes(state)) return;
	if (state === "live") rt.since = at;
	else if (rt.stream === "live" || rt.stream === "connecting" || !rt.since) rt.since = at;
	rt.stream = state; rt.streamAt = at;
	paintStream(); paintEvidence();
}
/** An event arrived on the stream (entries, live, gap): the evidence's "last event". */
export function noteStreamEvent(at = Date.now()) { rt.lastEvent = at; if (!$("#evidence")?.hidden) paintEvidence(); }
/** The agent's live summary from the stream ({ busy, failure, … }), or null when it is not known (no live event yet). */
export function setAgent(live) { rt.live = live && typeof live === "object" ? live : null; rt.liveAt = Date.now(); paintAgent(); if (!$("#evidence")?.hidden) paintEvidence(); }

function paintLock() {
	const l = panelCache.lock;
	if (!l) return;
	const holder = l.patch_run ? "patch run" : String(l.info?.holder ?? "held");
	setChip("chip-lock", l.held ? `lock · ${clip(holder, 120)}` : "lock · free", l.held ? "live" : "muted", l.held ? `lock held by ${holder}` : "the operation lock is free");
}
function paintHealth(failed) {
	if (failed) { setChip("chip-health", "health · unknown", "bad", "the broker or Xen Orchestra did not answer"); return; }
	const hl = panelCache.health; if (!hl) return;
	const checks = (hl.checks ?? []).filter((c) => c.result !== "INFO"), pass = checks.filter((c) => c.result === "PASS").length;
	setChip("chip-health", `health · ${pass}/${checks.length}`, pass === checks.length ? "" : "bad", `checked ${String(hl.checked_at ?? "").slice(0, 16).replace("T", " ")}`);
}
function paintModel(failed) {
	if (failed) { setChip("chip-model", "model · unknown", "bad", "the agent did not answer /api/status"); return; }
	const s = panelCache.status; if (!s) return;
	setChip("chip-model", `model · ${clip(String(s.model ?? "unknown").split(":")[0], 24)}`, "", String(s.llm ?? ""));
}
/** The Watch chip: the duties that are not ok (from this module's read, or the Watch tab's own: hooks.setWatchCount). */
function setWatchCount(bad) {
	const t = $("#watch-tag"); if (!t) return;
	t.hidden = !bad; t.textContent = bad ? `watch · ${bad}` : "";
	relayout();
}
/** The delegated-window chip from approvals.js's read of the open windows. */
function paintWindows(wins) {
	const c = $("#chip-window"); if (!c) return;
	const list = Array.isArray(wins) ? wins : [];
	c.hidden = !list.length;
	c.replaceChildren(h("span", { class: "chip-t", text: list.length === 1 ? `window · ${clip(list[0].conversation, 48)}` : list.length ? `windows · ${list.length}` : "" }));
	c.title = list.map((w) => `"${w.conversation}" may change ${(w.vms ?? []).map((v) => v.name).join(", ")} without asking until ${String(w.end ?? "").slice(11, 16)}`).join("; ");
	relayout();
}

// ---- room: the chips that do not fit step aside into +N ------------------------------------------------------------------------
let laying = false;
/** Lay the chips out: all back on, then while the row overflows the least urgent chip on show steps aside (the mock-up's tag and
 *  unknown extras first, then by data-rank, highest first). +N then lists them. */
function relayout() {
	const box = $("#status-tags"), more = $("#chip-more"); if (!box || !more || laying) return;
	laying = true;
	try {
		// The candidates: the agent chip (in the runtime pair) and the row's chips (the mock-up's own tag included, data-keep).
		const inRow = [...box.children].filter((c) => c.classList.contains("chip") || c.dataset.keep !== undefined);
		const chips = [$("#chip-agent"), ...inRow].filter(Boolean);
		for (const c of chips) { c.classList.add("chip"); c.classList.remove("chip-off"); }
		more.hidden = true;
		// Ruling T4-a: the fold order is the agent chip, then the model, then the rest by data-rank (highest first; an unranked
		// extra such as the mock-up's tag next); approvals, window and lock fold last of all.
		const rank = (c) => (c.dataset.rank ? Number(c.dataset.rank) : 80);
		const order = chips.filter((c) => !c.hidden).sort((x, y) => rank(y) - rank(x));
		const off = [];
		// Overflowing: the row scrolls, or a chip on show ends past the row's edge (sub-pixel widths: scrollWidth is rounded).
		const over = () => { const edge = box.getBoundingClientRect().right + 0.5; return box.scrollWidth > box.clientWidth || inRow.some((c) => !c.hidden && !c.classList.contains("chip-off") && c.getBoundingClientRect().right > edge); };
		while (order.length && over()) {
			const c = order.shift(); c.classList.add("chip-off"); off.push(c);
			more.hidden = false; more.textContent = `+${off.length}`;
		}
		// +N lists them in the header's order, each with its full words (a chip's title carries the long form: the lock's whole
		// holder); a button chip's entry does what the chip does, the agent's opens the evidence. A lock chip on show but
		// shortened by its ellipsis adds one detail line with its whole holder.
		const listed = chips.filter((c) => off.includes(c));
		const full = (c) => (c.id === "chip-lock" && c.title ? `lock · ${c.title.replace(/^lock held by /, "")}` : c.textContent);
		const lk = $("#chip-lock"), lkT = lk?.querySelector(".chip-t");
		const lockCut = lk && !off.includes(lk) && lkT && lkT.scrollWidth > lkT.clientWidth + 1;
		$("#chip-overflow").replaceChildren(...listed.map((c) => h("button", { type: "button", class: "nav-item ov-item", title: c.title || null, text: full(c),
			onclick: () => { showOverflow(false); if (c.id === "chip-agent") $("#runtime-btn")?.click(); else if (c.tagName === "BUTTON") c.click(); } })),
			...(lockCut ? [h("div", { class: "ov-detail", text: lk.title })] : []));
		if (!off.length) showOverflow(false);
	} finally { laying = false; }
}

// ---- disclosures: the evidence panel and +N -------------------------------------------------------------------------------------
function disclosure(btn, panel, onOpen) {
	const set = (on, refocus = false) => {
		if (!btn || !panel) return;
		if (panel.hidden === !on) { if (!on && refocus) btn.focus(); return; }
		panel.hidden = !on; btn.setAttribute("aria-expanded", on ? "true" : "false");
		if (on) onOpen?.();
		else if (refocus) btn.focus({ preventScroll: true });
	};
	btn?.addEventListener("click", () => set(panel.hidden));
	const esc = (ev) => { if (ev.key !== "Escape" || panel.hidden) return; ev.stopPropagation(); ev.preventDefault(); set(false, true); };
	btn?.addEventListener("keydown", esc); panel?.addEventListener("keydown", esc);
	document.addEventListener("pointerdown", (ev) => { if (panel && !panel.hidden && !ev.target.closest?.(`#${btn.id}, #${panel.id}`)) set(false); });
	// Esc anywhere closes an open panel (the button may have lost the focus to the page); it then never reaches the page's keys.
	document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && panel && !panel.hidden) { ev.stopPropagation(); ev.preventDefault(); set(false, true); } }, true);
	return set;
}
let showOverflow = () => {};

// ---- the evidence panel -------------------------------------------------------------------------------------------------------------
/** When a plan ended: final_at, else decision.at (null when neither parses). */
const endOf = (p) => { const t = Date.parse(p?.final_at ?? p?.decision?.at ?? ""); return Number.isFinite(t) ? t : null; };
/** The verification state of an executed plan against the fleet's last inventory collection. */
function verification(p) {
	const end = endOf(p), inv = Date.parse(fleet.inventory?.generated_at ?? "");
	if (end === null || !Number.isFinite(inv)) return { word: "verification time unknown", cls: "" };
	return inv > end ? { word: `inventory read after it (${hhmm(inv)})`, cls: "" } : { word: "verification pending", cls: "pending" };
}
function paintEvidence() {
	const box = $("#evidence"); if (!box || box.hidden) return;
	const at = (k) => panelCache.at?.[k];
	const row = (k, label, value) => h("div", { class: "ev-row", "data-ev": k }, h("span", { class: "label", text: label }), h("span", { class: "ev-val", text: value }));
	const s = panelCache.status, l = panelCache.lock;
	const streamWord = rt.stream === "live" ? `live since ${hhmmss(rt.since)}` : rt.stream === "connecting" ? "connecting" : `${rt.stream} since ${hhmmss(rt.since)}`;
	const executed = (approvals.recent ?? []).filter((p) => p && ["done", "failed"].includes(p.status)).slice(0, 5);
	box.replaceChildren(
		h("div", { class: "section-label", text: "runtime evidence" }),
		row("stream", "stream", `${streamWord} · last event ${rt.lastEvent ? hhmmss(rt.lastEvent) : "none yet"}`),
		row("agent", "agent", `${agentWord()} (the stream's live events${rt.live ? `, ${hhmmss(rt.liveAt)}` : ""})`),
		row("busy", "busy", s && typeof s.busy === "boolean" ? `${s.busy ? "yes" : "no"} (/api/status, read ${hhmmss(at("status"))})` : s ? `not reported (/api/status, read ${hhmmss(at("status"))})` : "unknown (/api/status not read yet)"),
		row("model", "model", s ? `${String(s.model ?? "unknown")} (read ${hhmmss(at("status"))})` : "unknown"),
		row("lock", "lock", l ? (l.held ? `held by ${l.patch_run ? "the patch run" : String(l.info?.holder ?? "unknown")} (read ${hhmmss(at("lock"))})` : `free (read ${hhmmss(at("lock"))})`) : "not read yet"),
		h("div", { class: "section-label", text: "recent executed plans" }),
		executed.length ? h("div", { class: "ev-plans" }, executed.map((p) => {
			const v = verification(p), end = endOf(p);
			return h("div", { class: `ev-plan ${v.cls}`.trim(), "data-plan": String(p.id ?? ""), text: `${clip(p.summary ?? p.id, 90)} · ${p.status}${end === null ? "" : ` ${hhmm(end)}`} · ${v.word}` });
		})) : h("div", { class: "hint", text: "no executed plan in the broker's recent list" }));
}

// ---- the shared reads ----------------------------------------------------------------------------------------------------------------
const shared = () => document.dispatchEvent(new Event("vmh:shared"));
const keep = (k, v) => { panelCache[k] = v; panelCache.at[k] = Date.now(); };
async function readStatus() { try { keep("status", await api("/api/status")); paintModel(false); } catch { paintModel(true); } paintEvidence(); shared(); }
async function readLock() { try { keep("lock", await view("lock")); paintLock(); } catch { /* the last answer stays */ } paintEvidence(); shared(); }
async function readHealth() { try { keep("health", await view("health")); paintHealth(false); } catch { paintHealth(true); } shared(); }
async function readWatch() {
	try { const w = await api("/api/watch?items=1"); keep("watch", w); setWatchCount(Object.values(w?.status ?? {}).filter((s) => s && !s.ok).length); } catch { /* the last count stays */ }
	shared();
}
async function readHost() {
	try {
		const [host, srs] = await Promise.all([view("host"), view("srs")]);
		keep("host", host); keep("srs", srs);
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
/** Re-read every runtime source now (status, lock, health, the Watch count, host). */
export async function refreshChips() { await Promise.all([readStatus(), readLock(), readHealth(), readWatch(), readHost()]); }

/** Wire the chips, the panels and the scheduler's jobs (once, at start; the first reads run at the scheduler's next tick). */
export function initRuntime() {
	hooks.setWatchCount = setWatchCount;
	hooks.refreshShared = refreshChips; // the scene's vmh:refresh re-reads the shared sources through here
	hooks.windowsChanged = paintWindows;
	hooks.approvalsChanged = () => paintEvidence();
	$("#watch-tag")?.addEventListener("click", () => hooks.showTab("watch"));
	$("#approval-tag")?.addEventListener("click", () => { hooks.setDockMode("agent"); $("#approvals")?.scrollIntoView(); });
	disclosure($("#runtime-btn"), $("#evidence"), paintEvidence);
	showOverflow = disclosure($("#chip-more"), $("#chip-overflow"));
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
}
