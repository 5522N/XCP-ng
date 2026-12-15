// app.js: the vmh000 agent console, core module (PLAN.md phases 4-5, reworked in phase 9). No framework, no dependencies.
//
// Modules (ES modules served from web/, phase 9):
//   core.js        helpers, the api() layer, preferences, hooks between modules
//   model.js       the joined VM model (XO + inventory) shared by the fleet, inspector and network tabs
//   fleet.js       FLEET tab: compliance strip, search, filters, group-by, dense sortable table, multi-select
//   dock.js        the right-hand dock (Inspector | Agent, separate widths, opt-in split at 1800 px), focus mode, notices
//   inspector.js   VM inspector, the dock's Inspector pane (overview, patch, processes, performance, snapshots, activity, safety)
//   netmap.js      NETWORK tab: one row per network with VM chips
//   scene3d.js     3D tab: a live 3D view of the environment (scene3d-layout.js, scene3d-gfx.js; three.js loaded lazily)
//   panels.js      status tags, rail host summary, host / backups / log / watch tabs
//   approvals.js   plans waiting for the owner (approved with Touch ID in the broker window; deny here)
//   digest.js      DIGEST tab: the live view since the owner last looked, and the stored daily and weekly digests
//   audit.js       AUDIT tab (roadmap 3.2): the broker's signed audit trail, its verification and the last records (read only)
//   memory.js      MEMORY tab (roadmap 3.3): the confirmed incident memory triage reads and cites, open drafts' count (read only)
//   app.js         (this file) conversations and their live stream (the dock's Agent pane), tabs, keyboard, refresh loop
//
// Data sources (all same-origin; the session cookie authenticates; writes carry X-Requested-With):
//   /api/conversations                         names → ids (the rail)
//   /api/conversations/<name>/stream?after=ID  Server-Sent Events: "entries" (new transcript entries)
//                                              and "live" (busy, partial answer, running tools)
//   POST /api/conversations/<name>/messages    send a message (wait_s 0: the stream shows the answer)
//   /api/view/<verb>                           broker read verbs for the panels (vms, inventory, networks, host, …)
//   POST /api/inventory/refresh                collect the inventory now (read-only on the guests)
//   /api/approvals, POST …/<plan>/deny   (phase 5) plans waiting for the owner (approve: the broker window, roadmap 3.2)
// Safety: every string from the server is inserted as text (textContent) or through esc(); the small markdown
// renderer escapes first and only then adds a fixed set of tags.
//
// Keys (ignored while typing in a field, and with ⌘/Ctrl/Alt): F fleet · N network · E 3d · H host ·
// B backups · L log · W watch · D digest · A audit · M memory (roadmap 3.3; M was the old map key's alias for network until
// then) · Z focus mode (hides the dock) · / search the fleet · j/k move · Enter inspect (switches the dock to the Inspector) ·
// x tick · [ ] previous / next VM in the inspector · 1-8 inspector sections (8 = history) · Esc clears the selection.

import { $, $$, h, api, md, openStream, hooks, oneOf, ago, initMotion, setMotion, motionOn, selection } from "./core.js";
import { initDock, setDockMode, toggleFocusMode, notify } from "./dock.js";
import { renderFleet, fleetKey, fleetReady } from "./fleet.js";
import { initInspector, inspectorKey, refreshInspector, inspectorOpen } from "./inspector.js";
import { renderNetwork } from "./netmap.js";
import { renderScene3d } from "./scene3d.js";
import { renderStatusTags, renderHostMini, renderHost, renderBackups, renderLog, renderWatch } from "./panels.js";
import { approvals, renderApprovals } from "./approvals.js";
import { renderDigest, digestOpened } from "./digest.js";
import { renderAudit } from "./audit.js";
import { renderMemory } from "./memory.js";
import { fleet } from "./model.js";

// ---- conversations and the live stream -----------------------------------------------------------------------
// newConvPoll: the interval that waits for a new conversation to exist (see the #new-conv handler); at most one runs.
// retryMs: the delay before the stream is reopened after the server closed it (see connect()).
// Storage can throw (blocked site data, some private windows): every read goes through lsGet, so the console still
// starts, without its remembered settings.
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const state = { conv: lsGet("vmh-conv") ?? "ops", seen: new Set(), stream: null, lastId: 0, newConvPoll: 0, retryMs: 3000 };

// Archiving (agent src/archive.ts, owner's request 2026-12-04): archived conversations are hidden from the main list
// and shown under a collapsed "archived · N" list; nothing is deleted. The agent archives conversations unused for 3 days
// (not ops, watch, triage); "select" lets the owner tick any rows and archive or restore them at once. A message to an
// archived conversation restores it (agent side; the rail is reloaded after every send). ops never gets a tick box.
const conv = { rows: [], selecting: false, picked: new Set() };
const lastUsed = (c) => (c.last_active ? `last used ${ago(c.last_active)}` : "last use unknown") + (c.archived ? ` · archived ${c.archived_by === "auto" ? "automatically" : "by you"} ${ago(c.archived_at)}` : "");
function convRow(c) {
	const btn = h("button", { class: `conv${c.name === state.conv ? " active" : ""}`, "data-conv": c.name, title: lastUsed(c), onclick: () => openConversation(c.name), "aria-current": c.name === state.conv ? "true" : null },
		h("span", { text: c.name }), h("span", { class: "n", text: `#${c.id}` }));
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
async function loadConversations(note) {
	let rows;
	try { rows = (await api("/api/conversations/list")).conversations; }
	catch { rows = Object.entries(await api("/api/conversations")).map(([name, id]) => ({ name, id, archived: false })); } // an agent without archiving
	conv.rows = rows;
	for (const n of [...conv.picked]) if (!rows.some((r) => r.name === n)) conv.picked.delete(n);
	renderRail(note);
	// Own names only (rows.some): "constructor" fits the name pattern and is inherited by every object (E079).
	if (!rows.some((r) => r.name === state.conv)) state.conv = "ops";
}
/** Draw the rail from the rows last loaded (select mode and done redraw at once, without asking the agent). */
function renderRail(note) {
	const rows = conv.rows;
	const open = rows.filter((c) => !c.archived), arch = rows.filter((c) => c.archived);
	$("#conv-list").replaceChildren(...open.map(convRow));
	$("#conv-archived-list").replaceChildren(...arch.map(convRow));
	$("#conv-archived").hidden = !arch.length;
	$("#conv-archived summary").textContent = `archived · ${arch.length}`;
	renderConvTools(note);
}

function renderEntry(e) {
	if (state.seen.has(e.id)) return;
	state.seen.add(e.id);
	state.lastId = Math.max(state.lastId, e.id);
	const t = $("#transcript");
	// A compaction summary (pi-durable kind "pi.compaction") is stored as a USER message that wraps the model-written
	// summary in a fixed sentence and <summary> tags. It is the agent's own text, not the owner's: show it as its own
	// block, rendered as markdown like an agent reply (md() escapes first), without the wrapper.
	if (e.kind === "pi.compaction") {
		const body = String(e.text ?? "").replace(/^[^\n]*compacted into the following summary:\s*/, "").replace(/^\s*<summary>\s*/, "").replace(/\s*<\/summary>\s*$/, "");
		t.append(h("div", { class: "msg compaction" }, h("span", { class: "label", text: `earlier conversation compacted · summary · #${e.id}` }), h("div", { class: "body", html: md(body) })));
	} else if (e.role === "user") t.append(h("div", { class: "msg user" }, h("span", { class: "label", text: `you · #${e.id}` }), h("div", { class: "body", text: e.text ?? "" })));
	else if (e.role === "assistant") {
		const box = h("div", { class: "msg agent" }, h("span", { class: "label", text: `agent · #${e.id}` }));
		if (e.text) box.append(h("div", { class: "body", html: md(e.text) }));
		if (e.tool_calls?.length) box.append(h("div", { class: "calls" }, e.tool_calls.map((c) => h("div", {}, "→ ", h("span", { class: "name", text: c.name }), ` ${JSON.stringify(c.arguments ?? {})}`))));
		t.append(box);
	} else if (e.role === "toolResult") {
		let pretty = e.text ?? "";
		try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch {}
		t.append(h("details", { class: `result${e.is_error ? " err" : ""}` }, h("summary", { text: `${e.tool}${e.is_error ? " · error" : ""} · ${(pretty.length / 1024).toFixed(1)} KB` }), h("pre", { class: "code", text: pretty })));
	} else return; // bookkeeping entries (system sections, compaction markers) are not shown
	t.scrollTop = t.scrollHeight;
}

function renderLive(live) {
	const box = $("#live"), tag = $("#run-state");
	tag.className = live.busy ? "tag live" : live.failure ? "tag" : "tag muted";
	tag.textContent = live.busy ? "working" : live.failure ? `stopped: ${live.failure}` : "idle";
	if (!live.busy) { box.hidden = true; box.replaceChildren(); return; }
	box.hidden = false;
	const running = (live.tools ?? []).filter((x) => x.name);
	// (replaceChildren(null) would insert the text "null": build the list without empty slots)
	const kids = [];
	if (live.compacting) kids.push(h("div", { class: "tools", text: `↻ compacting the conversation (${live.compacting})` }));
	if (live.retry) kids.push(h("div", { class: "tools", text: `↻ model request failed, retrying: ${live.retry}` }));
	// A parked change tool ("sleeping") is either waiting for the owner (a pending plan is shown above) or polling its job.
	const what = (x) => x.status === "sleeping" ? (approvals.pending.length ? "waiting for your approval (above)" : "waiting (job running or approval settling)") : x.status;
	if (running.some((x) => x.status === "sleeping")) renderApprovals();
	if (running.length) kids.push(h("div", { class: "tools", text: running.map((x) => `↻ ${x.name}${x.status ? ` · ${what(x)}` : ""}`).join("   ") }));
	kids.push(h("div", { class: "partial" }, live.partial ?? "", h("span", { class: "cursor" })));
	box.replaceChildren(...kids);
}

/** I3 (task 3b fix round 1): incident-* conversations belong to the automatic investigation and are read-only here; the
 *  agent refuses a message to them too (same line). The composer is disabled with that line as its placeholder. */
const INCIDENT_READ_ONLY = "incident-* conversations are read-only: they belong to the automatic investigation; ask in another conversation (for example ops)";
/** I4 (final fix wave): explain-* conversations are read-only too, for every caller (the agent refuses them with the same line,
 *  archive.ts EXPLAIN_READ_ONLY); follow-ups go through the explanation's panel. */
const EXPLAIN_READ_ONLY = "explain-* conversations are read-only: they belong to Explain this; ask a follow-up in the explanation's panel, or ask in another conversation (for example ops)";
/** The read-only line for a conversation name, or null when the owner may write to it. */
const readOnlyLine = (name) => (name.startsWith("incident-") ? INCIDENT_READ_ONLY : name.startsWith("explain-") ? EXPLAIN_READ_ONLY : null);
const PROMPT_PLACEHOLDER = $("#prompt").placeholder;
function setComposerFor(name) {
	const line = readOnlyLine(name);
	$("#prompt").disabled = !!line; $("#send").disabled = !!line;
	$("#prompt").placeholder = line ?? PROMPT_PLACEHOLDER;
}
function openConversation(name) {
	clearInterval(state.newConvPoll); // opening any conversation ends the wait for a new one (E021)
	showSwitcher(false);
	state.conv = name; lsSet("vmh-conv", name); setComposerFor(name);
	state.seen.clear(); state.lastId = 0; state.retryMs = 3000;
	$("#transcript").replaceChildren(); $("#conv-title").textContent = name;
	state.stream?.close();
	connect();
	loadConversations().catch(() => {});
}
function connect() {
	const name = state.conv;
	const es = openStream(`/api/conversations/${encodeURIComponent(name)}/stream?after=${state.lastId}`);
	state.stream = es;
	es.addEventListener("entries", (ev) => { if (state.conv === name) JSON.parse(ev.data).forEach(renderEntry); });
	es.addEventListener("live", (ev) => { if (state.conv === name) renderLive(JSON.parse(ev.data)); });
	es.addEventListener("gap", (ev) => { if (state.conv === name && !$("#transcript .gap")) $("#transcript").prepend(h("div", { class: "hint gap", text: `Earlier entries (before #${JSON.parse(ev.data).before}) are not shown: this conversation is long. Ask the agent, or use cli.ts entries, to read them.` })); });
	es.onopen = () => { state.retryMs = 3000; };
	// EventSource reconnects with its original URL; reopen it ourselves so "after" is current (no duplicates either way: entries are de-duplicated by id).
	// CLOSED means the server refused the stream (401 once the session ended or after a logout in another tab, 404
	// for an unknown conversation), so it is not reopened blindly every 3 s (E080): ask /api/status once, which sends
	// the page to the login page on a 401, and back off (3 s doubling to 60 s; reset when a stream opens). The timer
	// reconnects only if this stream is still the current one: a conversation opened in the meantime has its own.
	es.onerror = () => {
		if (es.readyState !== EventSource.CLOSED || state.stream !== es) return;
		api("/api/status").catch(() => {});
		const wait = state.retryMs; state.retryMs = Math.min(wait * 2, 60_000);
		setTimeout(() => { if (state.stream === es) connect(); }, wait);
	};
}

async function send(text) {
	if (readOnlyLine(state.conv)) return; // read-only (I3, I4); the composer is disabled anyway
	const btn = $("#send"); btn.disabled = true;
	try { await api(`/api/conversations/${encodeURIComponent(state.conv)}/messages`, { method: "POST", body: JSON.stringify({ text, wait_s: 0, request_id: crypto.randomUUID() }) }); }
	catch (e) { $("#transcript").append(h("div", { class: "callout error" }, h("span", { class: "label", text: "error" }), h("div", { text: `Not sent: ${e.message}` }))); }
	finally { btn.disabled = false; setComposerFor(state.conv); } // N7: the view may have changed to an incident meanwhile
	// A message restores an archived conversation (agent side): reload the rail so it moves back to the main list.
	if (conv.rows.some((r) => r.name === state.conv && r.archived)) loadConversations().catch(() => {});
}

/** Pre-fill the composer with a question about these VMs (fleet selection bar, inspector) and put the caret at the
 *  end, so the owner only types the question. Shows the dock's Agent pane (leaving focus mode) so the composer can be
 *  seen. Never sends by itself. */
function askAbout(names, text) {
	if (!names.length) return;
	setDockMode("agent");
	// I4: a read-only conversation (incident-*, explain-*) has a disabled composer: the question goes to ops instead. Judged by
	// the composer itself (what the owner sees): loadConversations may already have moved state.conv while the view still shows
	// the read-only one.
	if ($("#prompt").disabled || readOnlyLine(state.conv)) openConversation("ops");
	const p = $("#prompt");
	const lead = text ?? `About ${names.length === 1 ? `the VM ${names[0]}` : `these VMs: ${names.join(", ")}`}: `;
	p.value = p.value.trim() ? `${p.value.trim()}\n${lead}` : lead;
	p.focus(); p.setSelectionRange(p.value.length, p.value.length);
}

// ---- panel tabs ------------------------------------------------------------------------------------------------
const RENDER = { fleet: renderFleet, network: renderNetwork, "3d": renderScene3d, host: renderHost, backups: renderBackups, log: renderLog, watch: renderWatch, digest: renderDigest, audit: renderAudit, memory: renderMemory };
// A stored name that is not a tab (an old version's tab, or an inherited name such as "constructor") would leave
// $("#tab-…") null and break the panel on every load until the storage entry is removed: fall back to the fleet (E083).
// The old "map" tab became "network" in phase 9.
const storedTab = lsGet("vmh-tab") === "map" ? "network" : lsGet("vmh-tab");
let tab = oneOf(RENDER, storedTab) ? storedTab : "fleet";
function showTab(name) {
	// (Atlas Task 2: a view change keeps the selection; the inspector lives in the dock, never over the view.)
	// Opening the Digest tab from another tab starts its live view from the owner's last look again; a repaint (the same
	// tab shown again, or the 60 s refresh) keeps the start it opened with (digest.js).
	if (name === "digest" && name !== tab) digestOpened();
	tab = name; lsSet("vmh-tab", name);
	$$(".tabs .nav-item[data-tab]").forEach((b) => { const on = b.dataset.tab === name; b.classList.toggle("active", on); b.setAttribute("aria-current", on ? "page" : "false"); });
	$$(".tab-body").forEach((s) => { s.hidden = s.id !== `tab-${name}`; });
	document.body.dataset.tab = name;
	refreshTab();
}
async function refreshTab() {
	const body = $(`#tab-${tab}`);
	if (!body.childElementCount) body.replaceChildren(h("span", { class: "hint", text: "loading…" }));
	try { await RENDER[tab](); } catch (e) {
		// The fleet keeps its skeleton (filters, scroll) on a failed refresh: show the error above the table instead.
		if (tab === "fleet" && $("#fleet-note")) { const n = $("#fleet-note"); n.hidden = false; n.className = "callout error inv-note"; n.replaceChildren(h("span", { class: "label", text: "error" }), h("div", { text: `Could not load the VM list: ${e.message}` })); }
		else body.replaceChildren(h("div", { class: "callout error" }, h("span", { class: "label", text: "error" }), h("div", { text: e.message })));
	}
}
/** The 60 s refresh: the visible tab (in place for fleet and network), and the open inspector's model-based tabs. */
async function refreshAll() {
	if (tab !== "log") await refreshTab(); // the log tab is left alone (it is read top to bottom; a refresh would jump)
	if (inspectorOpen()) {
		if (tab !== "fleet" && tab !== "network") await renderFleet().catch(() => {}); // the inspector reads the fleet model
		refreshInspector();
	}
}

hooks.showTab = showTab;
hooks.currentTab = () => tab;
hooks.renderApprovals = renderApprovals;
hooks.askAbout = askAbout;
// roadmap 3.6: an explanation panel's link to its explain-… conversation. An explicit open of a conversation, so the dock shows
// the Agent (Atlas Task 2), or the link would seem to do nothing while the dock shows the Inspector.
hooks.openConversation = (name) => { setDockMode("agent"); openConversation(name); };
hooks.notify = notify;
/** An EXPLICIT open of a guest (Enter on a row, a double-click, the 3D card's button, a network chip, the mock-up's &vm=):
 *  select it AND switch the dock to the Inspector (leaving focus mode), then put the keyboard focus on its title. A plain
 *  selection (a row click, a 3D pick) is selection.set() and never switches the dock (spec §12, 001-03). */
// `vm` is a name or { uuid, name }: by uuid first (a renamed guest is still found), by name when no uuid is known or matches.
hooks.openInspector = async (vm) => {
	const uuid = typeof vm === "object" && vm ? vm.uuid ?? null : null, name = typeof vm === "string" ? vm : vm?.name ?? null;
	const find = () => (uuid ? fleet.byUuid.get(uuid) : null) ?? (name ? fleet.byName.get(name) : null);
	// The inspector reads the fleet model: load it first if this tab has not (the network tab loads it too).
	// The fleet table must exist too (prev/next walk its order), even when the fleet tab has never been shown.
	if (!fleetReady() || !find()) await renderFleet().catch(() => {});
	const r = find();
	if (!r) return;
	selection.set({ uuid: r.uuid, name: r.name }, "open");
	setDockMode("inspector");
	$("#insp-title")?.focus({ preventScroll: true });
};

// ---- the conversation switcher (Atlas Task 2: the old left rail, now a popover in the Agent pane's head) ------------------
// A disclosure button (#conv-switch, aria-expanded) over #conv-pop. It closes when a conversation is opened, on a click
// outside it, and on Esc inside it (focus then returns to the button). Task 4 adds its 30 s refresh and the activity dots.
function showSwitcher(on) {
	const pop = $("#conv-pop"), btn = $("#conv-switch");
	if (!pop || pop.hidden === !on) return;
	pop.hidden = !on; btn?.setAttribute("aria-expanded", on ? "true" : "false");
	if (on) $("#conv-list button.active, #conv-list button")?.focus({ preventScroll: true });
}
$("#conv-switch").addEventListener("click", () => showSwitcher($("#conv-pop").hidden));
$("#conv-pop").addEventListener("keydown", (ev) => {
	// Esc in the popover (the new-conversation field included: a typed name stays in it) closes it and never reaches the page's
	// keys, where it would clear the workspace selection.
	if (ev.key !== "Escape") return;
	ev.stopPropagation(); ev.preventDefault();
	showSwitcher(false); $("#conv-switch").focus();
});
document.addEventListener("pointerdown", (ev) => { if (!ev.target.closest?.("#conv-pop, #conv-switch")) showSwitcher(false); });

// ---- wiring ------------------------------------------------------------------------------------------------------
$("#composer").addEventListener("submit", (ev) => { ev.preventDefault(); const t = $("#prompt").value.trim(); if (t) { $("#prompt").value = ""; send(t); } });
$("#prompt").addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); $("#composer").requestSubmit(); } });
$("#new-conv").addEventListener("submit", async (ev) => {
	ev.preventDefault();
	const name = $("#new-conv-name").value.trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) { $("#new-conv-name").setCustomValidity("lower-case letters, digits and dashes"); $("#new-conv-name").reportValidity(); return; }
	if (readOnlyLine(name)) { $("#new-conv-name").setCustomValidity(readOnlyLine(name)); $("#new-conv-name").reportValidity(); return; }
	$("#new-conv-name").value = ""; showSwitcher(false);
	// A conversation is created by its first message; open it empty and let the first send create it.
	state.conv = name; lsSet("vmh-conv", name); setComposerFor(name); state.seen.clear(); state.lastId = 0; state.stream?.close();
	// Forget the closed stream and its back-off: a reconnect timer still pending for it checks state.stream, and must
	// not open a stream for this name before the first message has created it (review finding 1, E080).
	state.stream = null; state.retryMs = 3000;
	$("#transcript").replaceChildren(h("div", { class: "hint", text: `New conversation "${name}": it is created when you send the first message.` }));
	$("#conv-title").textContent = name; $("#prompt").focus();
	// Poll until the first message has created the conversation, then attach its stream. Only one poller runs, and it
	// stops as soon as the owner is no longer on this new conversation (another new name, or any conversation
	// opened), so abandoned names are not polled for the life of the tab (E021). No try limit: the owner may take
	// a while to write the first message, and this poller is what attaches the stream when they send it.
	clearInterval(state.newConvPoll);
	const unsub = setInterval(async () => {
		if (state.conv !== name) { clearInterval(unsub); return; }
		const map = await api("/api/conversations").catch(() => ({}));
		if (Object.hasOwn(map, name)) { clearInterval(unsub); if (state.conv === name) openConversation(name); }
	}, 1500);
	state.newConvPoll = unsub;
});
$("#new-conv-name").addEventListener("input", (ev) => ev.target.setCustomValidity(""));
$$(".tabs .nav-item[data-tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
// Density: the top bar's segmented control (kept in localStorage since phase 9; validated on load).
const DENSITY = { compact: 1, default: 1 };
function setDensity(d) { document.documentElement.dataset.density = d; $$(".top .seg-opt").forEach((o) => o.classList.toggle("active", o.dataset.density === d)); lsSet("vmh-density", d); }
$$(".top .seg-opt").forEach((b) => b.addEventListener("click", () => setDensity(b.dataset.density)));
// Theme (Atlas phase 1 Task 1): the button cycles atlas → light → dark → atlas and keeps the choice in vmh-theme (a plain
// string). shell.js takes this over in Task 3.
const THEMES = ["atlas", "light", "dark"];
$("#theme").addEventListener("click", () => {
	const r = document.documentElement, i = THEMES.indexOf(r.dataset.theme);
	r.dataset.theme = THEMES[(i + 1) % THEMES.length]; // an unknown current value (i = -1) goes to atlas
	lsSet("vmh-theme", r.dataset.theme);
});
$("#logout").addEventListener("click", async () => { await fetch("/api/ui/logout", { method: "POST", headers: { "x-requested-with": "vmh000-ui" } }).catch(() => {}); location.href = "/"; });
document.addEventListener("keydown", (ev) => {
	if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
	if (inspectorKey(ev)) { ev.preventDefault(); return; }
	if (ev.target.closest("input, textarea, select")) return;
	if (ev.target.closest("button") && (ev.key === "Enter" || ev.key === " ")) return; // let buttons act on their own keys
	// "." toggles the global motion switch (Atlas phase 1 Task 1); after the input guard above, so it still types a dot.
	if (ev.key === ".") { ev.preventDefault(); setMotion(!motionOn()); return; }
	if (tab === "fleet" && fleetKey(ev)) { ev.preventDefault(); return; }
	if (ev.key === "/") { ev.preventDefault(); if (tab !== "fleet") showTab("fleet"); setTimeout(() => $("#fleet-q")?.focus(), 0); return; }
	if (ev.key === "z" || ev.key === "Z") { toggleFocusMode(); return; }
	const k = { f: "fleet", n: "network", e: "3d", h: "host", b: "backups", l: "log", w: "watch", d: "digest", a: "audit", m: "memory" }[ev.key.toLowerCase()];
	if (k) showTab(k);
});

// Theme: the stored choice if it is one of THEMES, else atlas. A fresh preference opens in Atlas whatever the system
// appearance (the lead's ruling on open decision 4); index.html already carries data-theme="atlas", so a fresh visit has no
// flash of another theme. Motion: the stored switch (core.js initMotion; vmh-3d-motion=false migrates to off).
{ const t = lsGet("vmh-theme"); document.documentElement.dataset.theme = THEMES.includes(t) ? t : "atlas"; }
initMotion();
{ const d = lsGet("vmh-density"); if (oneOf(DENSITY, d)) setDensity(d); }
initDock(); initInspector();
await loadConversations().catch(() => {});
openConversation(state.conv);
showTab(tab);
renderStatusTags(); renderHostMini().catch(() => {});
// Polling pauses while the tab is hidden; health is cached for 5 minutes by the agent anyway.
setInterval(() => { if (!document.hidden) renderStatusTags(); }, 120_000);
setInterval(() => { if (!document.hidden) renderApprovals(); }, 5_000); // a local file read at the broker: cheap
setInterval(() => { if (!document.hidden) renderHostMini().catch(() => {}); }, 60_000);
setInterval(() => { if (!document.hidden) refreshAll(); }, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { renderStatusTags(); refreshAll(); } });
