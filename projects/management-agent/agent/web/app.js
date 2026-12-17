// app.js: the vmh000 agent console, core module (PLAN.md phases 4-5, reworked in phase 9). No framework, no dependencies.
//
// Modules (ES modules served from web/, phase 9):
//   core.js        helpers, the api() layer, preferences, hooks between modules
//   model.js       the joined VM model (XO + inventory) shared by the fleet, inspector and network tabs
//   fleet.js       FLEET tab: compliance strip, search, filters, group-by, dense sortable table, multi-select
//   dock.js        the right-hand dock (Inspector | Agent, separate widths, opt-in split at 1800 px), focus mode, notices
//   inspector.js   VM inspector, the dock's Inspector pane (overview, patch, processes, performance, snapshots, activity, safety)
//   netmap.js      NETWORK tab: one row per network with VM chips
//   scene3d.js     the Environment view's scene band: a live 3D view of the environment (scene3d-layout.js, scene3d-gfx.js;
//                  three.js loaded lazily)
//   poll.js        the ONE poll scheduler: every periodic read is a named job (Atlas Task 4; the idle budget, spec §12)
//   runtime.js     the header's runtime pair (stream, agent) and status chips, the evidence panel, the shared reads (Task 4)
//   panels.js      host / backups / log / watch tabs (and panelCache, the shared reads' copies)
//   approvals.js   plan cards: waiting for the owner (approved with Touch ID in the broker window; deny here), running, recent
//   reviews.js     the reviews tray (header button, popover holding the cards, the Agent dock's strip; Atlas Task 5)
//   digest.js      DIGEST tab: the live view since the owner last looked, and the stored daily and weekly digests
//   audit.js       AUDIT tab (roadmap 3.2): the broker's signed audit trail, its verification and the last records (read only)
//   memory.js      MEMORY tab (roadmap 3.3): the confirmed incident memory triage reads and cites, open drafts' count (read only)
//   shell.js       the header's views and More menu, the account menu, theme and density, the Environment view's band and the
//                  one document keydown handler (KEYMAP) (Atlas phase 1 Task 3)
//   chat.js        the dock's Agent pane: the conversation switcher, the live stream and the transcript (Atlas Task 9;
//                  its pure rules in chat-logic.js): rich agent entries, tool cards, chart blocks, entry motion (Tasks 13, 15)
//   chat-logic.js  the transcript's pure rules (following, labels, anchoring) and the entries/live subscriber registry
//   authority.js   the one model of the ops lock and the plans waiting (held / free / unknown with the last good answer and
//                  its time), read by the header, the reviews tray, the activity strip and the 3D scene (Atlas Task 19)
//   activity.js    the Agent dock's activity strip: the run in progress, its tools and partial answer (Atlas Task 10)
//   drafts.js      the composer's drafts store and the send's pure rules (Atlas Task 11)
//   richtext.js    safe rich text for agent entries: a fixed element set built with createElement, link rules, id chips
//                  and "find <name>" (Atlas Tasks 12, 13); highlight.js its tokeniser for code blocks and tool JSON
//   chartblock.js  ```chart blocks in agent entries: drawn by the console from the broker's metrics route, six per view,
//                  lazily, with a provenance caption (Atlas Task 14); metrics.js draws the chart itself
//   palette.js     the command palette (⌘K / Ctrl-K): views, actions, guests, conversations (Atlas Task 6)
//   composer.js    the composer: drafts per conversation (drafts.js), context chips and askAbout, sends with their state,
//                  Check and Retry (Atlas Task 11)
//   app.js         (this file) the explicit-open hook, the scheduler's job list, the start order
//
// Data sources (all same-origin; the session cookie authenticates; writes carry X-Requested-With):
//   /api/conversations                         names → ids (a new conversation's wait)
//   /api/conversations/list                    the switcher: last activity, archived, protected (Atlas Task 9)
//   POST /api/conversations/archive|restore    archive or restore conversations (the switcher's select)
//   /api/conversations/<name>/stream?after=ID  Server-Sent Events: "entries" (new transcript entries), "gap" (the backlog
//                                              was cut at 200) and "live" (busy, partial answer, running tools)
//   /api/conversations/<name>/entries?before=  older entries for "load earlier" (Atlas Task 7)
//   POST /api/conversations/<name>/messages    send a message (wait_s 0: the stream shows the answer)
//   /api/view/<verb>                           broker read verbs for the panels (vms, inventory, networks, host, …);
//                                              /api/view/metrics also for chart blocks in agent entries (Atlas Task 14)
//   POST /api/inventory/refresh                collect the inventory now (read-only on the guests)
//   /api/approvals, POST …/<plan>/deny   (phase 5) plans waiting for the owner (approve: the broker window, roadmap 3.2)
// Safety: every string from the server is inserted as text (textContent) or through esc(); agent entries go through
// richtext.js, which builds a fixed element set with createElement and text nodes only (no innerHTML for model text); the
// Log view's small markdown renderer escapes first and only then adds a fixed set of tags.
//
// Keys: shell.js (KEYMAP), one document handler; see its header for the list. Views F N E H B L W D A M S (N B L D A M also
// under More), the dock C (Agent) and I (Inspector), Z focus mode, V the scene band, "." motion, ⌘K / Ctrl-K the palette, "/"
// the fleet search, j k x [ ] 1-8 Esc X Enter; Home/End/PageUp/PageDown scroll the transcript when it has focus (chat.js).
// Motion: core.js initMotion (the "." switch, html[data-motion]) and prefers-reduced-motion stop every transition (atlas.css's
// tokens, shell.css's chat rules); pausing motion never pauses polling.

import { $, hooks, initMotion, selection } from "./core.js";
import { initDock, setDockMode, notify } from "./dock.js";
import { renderFleet, fleetReady, refreshAvailability } from "./fleet.js";
import { initInspector, refreshInspector, inspectorOpen } from "./inspector.js";
import { initReviews, refreshReviews } from "./reviews.js";
import { fleet, loadFleet, resolveName } from "./model.js";
import { every } from "./poll.js";
import { initRuntime } from "./runtime.js";
import { initChat } from "./chat.js";
import { initComposer } from "./composer.js";
import { initShell, showView, currentView, refreshView } from "./shell.js";

// ---- the scheduler's jobs (Atlas Task 4; poll.js) ------------------------------------------------------------------------------
// Budget (idle and visible on Environment, 29 guests; spec §12): the approvals list 10 s (6 a minute), the delegated windows 30 s
// (2), the conversation list 30 s while the Agent shows (2; chat.js registers it), the fleet model 60 s (vms, inventory, networks: 3), availability
// 300 s (0.2); runtime.js adds status 60 s (1), lock 30 s (2), health 120 s (0.5), the Watch count 120 s (0.5) and host + srs
// 120 s (1); scene3d.js backups and patch status 60 s (2) and one vm-stats per 10 s tick (6). About 26 a minute, at most 30;
// none while the page is hidden. The other views (host, watch, backups, digest, audit, memory) re-read every 60 s while on show.
/** Does anything on show read the fleet model (the table, the scene, the network view, an inspector)? */
const fleetWanted = () => ["environment", "fleet", "network"].includes(currentView()) || Boolean(inspectorOpen());
/** The fleet model's job: re-read it and repaint what shows it, in place (the log view is left alone: a refresh would jump). The
 *  scene hears "vmh:shared" and redraws from the new model without asking again. */
async function refreshFleet() {
	const v = currentView();
	if (v === "environment" || v === "fleet" || v === "network") await refreshView({ scene: false });
	else await loadFleet().catch(() => {});
	if (inspectorOpen()) refreshInspector();
	document.dispatchEvent(new Event("vmh:shared"));
}
function startJobs() {
	every("approvals", 10_000, () => refreshReviews({ windows: false }), { defer: true }); // a local file read at the broker: cheap
	every("delegations", 30_000, () => refreshReviews({ list: false }), { defer: true });
	every("fleet", 60_000, refreshFleet, { when: fleetWanted, defer: true });
	every("availability", 300_000, refreshAvailability, { when: fleetWanted, defer: true });
	every("view", 60_000, () => refreshView(), { when: () => !["environment", "fleet", "network", "log", "signals"].includes(currentView()), defer: true });
}

// (hooks.renderApprovals and hooks.openReview: reviews.js initReviews sets them; hooks.askAbout and hooks.setComposerFor: composer.js
// initComposer, Atlas Task 11.)
// (hooks.openConversation and hooks.conversations: chat.js initChat sets them, Atlas Task 9.)
hooks.notify = notify;
/** An EXPLICIT open of a guest (Enter on a row, a double-click, the 3D card's button, a network chip, the mock-up's &vm=):
 *  select it AND switch the dock to the Inspector (leaving focus mode), then put the keyboard focus on its title. A plain
 *  selection (a row click, a 3D pick) is selection.set() and never switches the dock (spec §12, 001-03). */
// `vm` is a name or { uuid, name }: by uuid when one is given (a renamed guest is still found), by name only when no uuid is
// known. Final review B1 (Codex 003-02): a uuid that does not resolve is never looked up by name (another guest may carry the name
// now): the notice line says "removed / not found" and nothing opens. Task 16: a bare name opens a guest only when exactly one guest
// carries it (model.js resolveName); otherwise nothing is selected or opened and the notice line says why ("2 guests named web-01").
// Every console path passes { uuid, name } (rows, Enter, the scene's card, the palette, network chips); a bare name comes only
// from the mock-up's &vm=.
hooks.openInspector = async (vm) => {
	const uuid = typeof vm === "object" && vm ? vm.uuid ?? null : null, name = typeof vm === "string" ? vm : vm?.name ?? null;
	const find = () => (uuid ? fleet.byUuid.get(uuid) ?? null : name ? resolveName(name).row : null);
	// The inspector reads the fleet model: load it first if this tab has not (the network tab loads it too).
	// The fleet table must exist too (prev/next walk its order), even when the fleet tab has never been shown.
	if (!fleetReady() || !find()) await renderFleet().catch(() => {});
	const r = find();
	if (!r) {
		if (uuid) notify(`${String(name ?? "the guest")}: removed / not found`);
		else if (name) { const why = resolveName(name).why; notify(`${why}: nothing opened${resolveName(name).count > 1 ? "; select the one you mean in the fleet" : ""}`); }
		return;
	}
	selection.set({ uuid: r.uuid, name: r.name }, "open");
	setDockMode("inspector");
	$("#insp-title")?.focus({ preventScroll: true });
};

// ---- wiring ------------------------------------------------------------------------------------------------------
// (The composer: composer.js initComposer, Atlas Task 11. Views, theme, density, sign out and the keys: shell.js, Atlas phase 1 Task 3.)
// Motion: the stored switch (core.js initMotion; vmh-3d-motion=false migrates to off).
initShell();
initMotion();
initDock(); initInspector();
initReviews(); // the reviews button, tray and strip (Atlas Task 5)
initRuntime(); // the chips and their reads (status, lock, health, Watch count, host: at the scheduler's next tick)
initComposer(); // the composer (drafts, chips, sends; Atlas Task 11): BEFORE initChat, whose first open points it at a conversation
await initChat(); // the switcher, the transcript and the open conversation's stream (Atlas Task 9)
showView(currentView());
refreshReviews(); // the list and the windows, once at start; then the scheduler's jobs
// Every periodic read from here on is a poll.js job: none while the page is hidden, each re-read once when it is visible again.
startJobs();
