// approvals.js: the plan cards (phase 5): plans waiting for the owner, running host plans, open delegated windows and recent
// decisions. Moved out of app.js in phase 9 with its logic unchanged.
//
// Roadmap 3.2 stage 2 (Task 5): the console approves NOTHING. Each card shows the plan as the broker lists it (the summary is
// the broker's own text, every resolved argument a row, the first 8 hex of the content digest) and links to the broker's own
// approval page, "Approve in the broker window" (http://localhost:8471/approve/<plan id>, a new tab with no opener and no
// referrer), where the owner's Touch ID is checked by the broker against the plan it shows itself; the card names the 8 hex to
// compare there. The only decision made here is deny (no passkey: a denial is always safe), and withdrawing an approved
// plan that has not started under "recent decisions". No WebAuthn code is left in this file.
//
// Atlas phase 1 Task 5: this file keeps the card BUILDERS (planCard, runningCard, windowCard, recentBlock), STOP_VERBS and
// STOP_WORDS (hostplans-ui-test reads them here) and the shared state; the container (the header's reviews tray, #approvals in
// #reviews-tray), the header button and the dock strip are reviews.js's. reviews.js comes after this module in the bundle
// order, so every refresh after an act here (deny, withdraw, revoke) goes through hooks.renderApprovals, which reviews.js
// points at its refreshReviews. Recent plans and running cards show the decision, the execution and its verification on
// three separate lines (spec §12, 001-05): "verification pending" until the fleet's inventory was collected after the plan
// ended. Every server string is set as text.

import { $, $$, h, api, ApiError, fmtDate, hooks, BROKER_APPROVE, PLAN_ID_RE, READ_TIMEOUT_MS } from "./core.js";
import { fleet, inventoryUnread } from "./model.js";
import { every, pageHidden } from "./poll.js";
import { windowsShapeOk, UNREADABLE } from "./authority.js";

// Atlas Task 4: the list and the open delegated windows are read separately (poll.js jobs in app.js: the list every 10 s, the
// windows every 30 s); both are kept here so either read can redraw the cards from the other's last answer. `last` is the
// broker's last list ({ pending, recent, running }) or null before the first read; `windows` the open windows. Other modules
// read them (runtime.js: the window chip and the evidence's recent plans; scene3d.js: the plans waiting).
// windows: the open delegated windows as the last GOOD read listed them; windowsReadAt: when that read was (ms, null before the
// first); windowsFailedAt: when the newest read failed (null after a good one). Final review A1 (Codex 003-01): a failed read
// keeps the last confirmed list and marks it stale, so an open window never vanishes from the header because a read failed.
// windowsWhy: the reason the newest failure is known by, when one is ("windows: route not found" for a 404; Atlas Task 19), else
// null. winSeq / winTaken: the delegations reads started and the newest one whose answer was kept (Task 19, hypothesis 1).
export const approvals = { pending: [], recent: [], last: null, windows: [], windowsReadAt: null, windowsFailedAt: null, windowsWhy: null, busy: new Set() };
const win = { seq: 0, taken: 0 };
/** Task 26 (ruling R7-C): a cached card's deadline as recorded, never counted down: "deadline recorded 14:05" (24-hour local time),
 *  or "deadline not recorded" when the broker's time does not parse. */
export const deadlineWords = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? `deadline recorded ${new Date(t).toLocaleTimeString("en-GB").slice(0, 5)}` : "deadline not recorded"; };
/** Task 26 (R7-C): a cached plan card's footer: what was true at the last good read, never the present tense. */
export const FOOT_CACHED = " · was waiting for your decision at the last good read";
const left = (iso) => {
	const s = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
	return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};
// Plain labels for the action row of a plan card; the sandbox verbs reach the owner when over quota or contained, and
// sandbox_destroy always (E081). Destructive and emergency verbs are written in capitals.
const VERB_LABEL = { vm_contain: "EMERGENCY STOP", vm_release: "release vm", vm_start: "start vm", vm_clean_shutdown: "shut down vm", vm_clean_reboot: "reboot vm", snapshot_create: "snapshot", snapshot_delete: "DELETE SNAPSHOT", patch_vm: "patch vm", vm_build: "build vm", vm_build_iso: "build vm from iso",
	sandbox_create: "create sandbox", sandbox_reset: "reset sandbox", sandbox_destroy: "DESTROY sandbox",
	// F16 (2026-12-02): the administrator's command in ANOTHER owner's sandbox; the card's rows show the exact command.
	sandbox_exec: "RUN COMMAND in another owner's sandbox",
	// 2026-12-03: inside an agent-built VM (broker/guestops.ts). vm_exec's card shows the whole command in its rows.
	vm_setup: "set up vm (users, packages)", vm_exec: "RUN COMMAND in vm",
	// Phase 10 stage 3: a delegated window (changes on the named VMs without asking, for the named conversation).
	vm_delegate: "OPEN A WINDOW (changes without asking)",
	// Host maintenance (roadmap 2.1): every guest goes down, so the label says so.
	host_maintenance: "HOST MAINTENANCE (all guests go down)", host_guests_up: "start guests after maintenance",
	// Roadmap 2.2: a BIOS cooling experiment (the host reboots once, twice if it backs out; every guest goes down).
	host_bios: "BIOS EXPERIMENT (host reboots, all guests go down)" };
/** Roadmap 2.2: the running host plans the owner can Stop (the broker refuses any other verb). What a Stop does differs, so
 *  each verb has its own confirm text and hint (a BIOS experiment backs out when stopped in its watch, and refuses a Stop
 *  during its back-out: half a back-out is worse than a finished one). */
const STOP_VERBS = new Set(["host_maintenance", "host_bios"]);
const STOP_WORDS = {
	host_maintenance: { confirm: "Stop this maintenance cycle at the next safe point?", hint: "stops at the next safe point; once the host has gone down for a reboot it finishes the cycle", done: "The job ends at the next safe point." },
	host_bios: { confirm: "Stop this BIOS experiment? In the watch it backs out now (the old value is set back and the host reboots again); in a host cycle it stops at the next safe point; during the back-out it is refused.",
		hint: "in the watch a Stop backs out now (the old value back, a second host reboot); in a host cycle it stops at the next safe point; during the back-out it is refused",
		done: "The job lines show what the experiment does with it (a back-out, a stop at the next safe point, or a refusal during the back-out)." },
};

/** Deny one plan from its card (no passkey). The card is busy meanwhile (reviews.js keeps it across refreshes), and the answer is shown
 *  on it; a failure leaves a trace in the agent's log and gives the buttons back. */
async function deny(p, card) {
	const out = $(".outcome", card);
	approvals.busy.add(p.id);
	$$("button", card).forEach((b) => { b.disabled = true; });
	try {
		const r = await api(`/api/approvals/${p.id}/deny`, { method: "POST", body: JSON.stringify({ reason: "denied in the console" }) });
		out.className = "outcome"; out.textContent = `Denied (${r.plan.status}). Nothing was changed.`;
		setTimeout(() => hooks.renderApprovals(), 1500);
	} catch (e) {
		// Leave a trace in the agent's log (name and message only), so a failure can be diagnosed afterwards.
		// (plain fetch, as before phase 9: api() would send the page to the login page on a 401 and hide the message below)
		fetch("/api/ui/client-error", { method: "POST", headers: { "x-requested-with": "vmh000-ui", "content-type": "application/json" }, body: JSON.stringify({ what: `deny ${p.id}`, name: e.name, message: e.message }) }).catch(() => {});
		out.className = "outcome error"; out.textContent = `Not done: ${e.name}: ${e.message}`;
		$$("button", card).forEach((b) => { b.disabled = false; });
	} finally { approvals.busy.delete(p.id); }
}

/** W0.3 / roadmap 3.2: the first 8 hex of a plan's content digest (a 64-hex `digest`), or null when it has none usable. */
export const digest8 = (p) => (/^[0-9a-f]{64}$/.test(String(p?.digest ?? "")) ? p.digest.slice(0, 8) : null);
/** A pending card's key (Atlas Task 5, spec §12 001-05): plan id + the digest's first 8 hex ("none" without a digest). A card
 *  is replaced, never patched, when its key changes. */
export const planKey = (p) => `${p.id}:${digest8(p) ?? "none"}`;

/**
 * The card of a plan waiting for the owner. `opts.changedFrom` (8 hex, or "none") is the digest this page first read for this
 * plan id: when it differs from the plan's own, the card says so at its top ("changed since this page first read it": the first
 * read, not the owner opening the card; final review E5, TRI-13), so the owner
 * compares the NEW digest on the broker page. The card can take the focus (tabindex -1: reviews.js openReview moves it there).
 */
export function planCard(p, opts = {}) {
	// W0.3 / roadmap 3.2: the first 8 hex of the content digest, once (the digest row and the broker link both show it), or null.
	const d8 = digest8(p);
	// Nested values (sandbox_create's quota_after object, over_quota array) are shown as JSON: String() would print
	// "[object Object]" and hide the quota figures (E082). Plain values and null print as before.
	const rows = [["action", VERB_LABEL[p.verb] ?? p.verb], ...Object.entries(p.resolved ?? {}).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.stringify(v) : String(v)]),
		["requested", fmtDate(p.created)], ["plan", p.id],
		// Quiet hours: when a host card would start if approved now (the broker's text: "at 09:00 …" at night).
		...(typeof p.starts === "string" ? [["starts", p.starts]] : []),
		// W0.3: the first 8 hex of the content digest the owner's Touch ID will be bound to (textContent, like every row).
		["digest", d8 ?? "unknown (cannot be approved)"]];
	// Roadmap 3.2: the link to the broker window, the ONLY place to approve since stage 2: only for a plan id of the broker's
	// shape (it becomes part of a URL), with the digest's first 8 hex to compare on that page; without a usable digest the card
	// says so instead of a figure. A plan id of another shape gets the list page's address as text, never a built link.
	const brokerLink = PLAN_ID_RE.test(String(p.id)) ? h("div", { class: "broker-link" },
		h("a", { class: "broker-approve", href: `${BROKER_APPROVE}${p.id}`, target: "_blank", rel: "noopener noreferrer", text: "Approve in the broker window →" }),
		h("span", { class: "muted", text: d8 ? `check it shows ${d8}` : "no digest to compare" }))
		: h("div", { class: "broker-link" }, h("span", { class: "muted", text: `approve in the broker window: ${BROKER_APPROVE}` }));
	const changed = typeof opts.changedFrom === "string" && opts.changedFrom !== (d8 ?? "none");
	const card = h("article", { class: `plan${changed ? " changed" : ""}`, "data-plan": p.id, "data-key": planKey(p), "data-digest": d8 ?? "none", tabindex: "-1" },
		h("span", { class: "label", text: "| approval needed" }),
		changed ? h("div", { class: "changed-note", role: "note", text: `changed since this page first read it: the digest was ${opts.changedFrom}, it is now ${d8 ?? "none"}; compare the new one in the broker window` }) : null,
		h("div", { class: "summary", text: p.summary }),
		h("dl", {}, rows.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		brokerLink,
		h("div", { class: "row" },
			h("button", { class: "btn", onclick: () => deny(p, card) }, "deny"),
			// A console plan (STOP, RELEASE) has no tool waiting: approval-watch.ts starts it within a few seconds of the owner's
			// Touch ID on the broker page (the agent's minute loop is the fallback).
			// Task 26 (ruling R7-C): while the plans read is unknown, reviews.js markCached shows the RECORDED deadline ("deadline
			// recorded HH:MM") instead of the live countdown and the cached footer (FOOT_CACHED) instead of the present tense, then
			// puts both back on a good read; the parts are separate spans so the card is changed in place, never rebuilt.
			h("span", { class: "hint plan-deadline" },
				h("span", { class: "dl-live" }, "expires in ", h("span", { class: "countdown", "data-expires": p.expires, text: left(p.expires) })),
				h("span", { class: "dl-rec", hidden: true, text: deadlineWords(p.expires) }),
				h("span", { class: "dl-foot", "data-live": String(p.key).startsWith("console-") ? " · from the console: it starts within a few seconds of your approval in the broker window" : " · the agent's conversation waits until you decide",
					text: String(p.key).startsWith("console-") ? " · from the console: it starts within a few seconds of your approval in the broker window" : " · the agent's conversation waits until you decide" }))),
		h("div", { class: "outcome", role: "status" }));
	return card;
}

/** How many job lines a running card shows, and how often they are refreshed (the job's own log, read through the agent). */
const JOB_LINES = 15, JOB_REFRESH_MS = 5000;

/** The card of a running host plan: label, summary, status, the last job lines and, for host_maintenance and host_bios, Stop.
 *  Job lines may quote guest or iLO text: they are set with textContent only, never as markup. */
export function runningCard(p) {
	const pre = h("pre", { class: "job-lines", text: "reading the job log…" });
	// Not class "outcome": the approval cards' own outcome lines are found by that class (and by the tests), and this one is Stop's.
	const out = h("div", { class: "stop-outcome", role: "status" });
	const words = STOP_WORDS[p.verb];
	const stopBtn = STOP_VERBS.has(p.verb) ? h("button", { class: "btn stop", onclick: async (ev) => {
		// A plain confirm: Stop is not destructive, but a mis-click would end a cycle the owner has planned.
		if (!window.confirm(words.confirm)) return;
		ev.target.disabled = true;
		try {
			const r = await api(`/api/plans/${p.id}/stop`, { method: "POST", body: "{}" });
			out.className = "stop-outcome"; out.textContent = `Stop requested (${r.status ?? "ok"}). ${words.done}`;
		} catch (e) { out.className = "stop-outcome error"; out.textContent = `Stop not done: ${e.message}`; ev.target.disabled = false; }
	} }, "stop") : null;
	const card = h("article", { class: "plan running", "data-plan": p.id, tabindex: "-1" },
		h("span", { class: "label", text: "| running" }),
		h("div", { class: "summary", text: p.summary }),
		h("div", { class: "row" }, h("span", { class: "tag muted status", text: p.status }), h("span", { class: "hint mono", text: `${p.id} · since ${fmtDate(p.created)}` })),
		planLines(p),
		pre,
		...(stopBtn ? [h("div", { class: "row" }, stopBtn, h("span", { class: "hint" }, words.hint))] : []),
		out);
	// `load(first)`: the very first read runs before the card is on the page (refreshReviews attaches it after one more
	// await), so only later reads are skipped for a detached card; a hidden tab does not poll (as the list's own refresh).
	const load = async (first) => {
		if (!first && (!card.isConnected || pageHidden())) return;
		try {
			const j = await api(`/api/plans/${p.id}/job?lines=${JOB_LINES}`, { timeoutMs: READ_TIMEOUT_MS });
			// The broker's jobView answers { output: "<last lines>" } (already scrubbed and cut there); show the tail as text.
			pre.textContent = String(j.output ?? "").trimEnd().split("\n").slice(-JOB_LINES).join("\n") || "(no output yet)";
		} catch (e) { pre.textContent = `(job log not available: ${e.message})`; }
	};
	load(true);
	// Atlas Task 4: later reads come from ONE scheduler job for every running card ("job-lines" below), which re-reads each card
	// on the page every JOB_REFRESH_MS while the page is visible: a card built while a slow read held it off the page is read as
	// soon as it is attached, and a card that has left the page is never read again.
	card.__load = load;
	return card;
}

/** The running cards' job lines: one job for all of them (a running host plan is not an idle console: each card on the page
 *  costs one read every JOB_REFRESH_MS). */
every("job-lines", JOB_REFRESH_MS, () => Promise.all($$("#approvals .plan.running").map((c) => c.__load?.(false))), { when: () => !!$("#approvals .plan.running"), defer: true });

/**
 * Read the open delegated windows (phase 10 stage 3) and tell runtime.js (the window chip) through hooks.windowsChanged.
 * Final review A1 (Codex 003-01, ST-1): a good answer replaces the list (an empty one means none open); any failure (the
 * broker or the agent not answering, a timeout) KEEPS the last confirmed list and stamps windowsFailedAt, so the chip says
 * "window · unknown" and the windows the last good read listed stay on show, marked stale, instead of vanishing as if closed.
 * Atlas Task 19 (Codex 004, hypothesis 2): a 404 is a failed read too ("windows: route not found"), never "none open": the
 * broker answers 404 for ANY path it does not know, so it says only that some hop has no such route (a version mismatch).
 * Task 19 (hypothesis 1): reads may overlap (the 30 s job, the start read, an act, openReview) and answer out of order; as the
 * plans list's read does, only an answer newer than the last one taken is kept (success or failure), so an older success can
 * never clear a newer failure. A dropped answer changes nothing and tells nobody.
 */
export async function loadWindows() {
	const my = ++win.seq;
	let ok = false, wins = null, why = null;
	// (Task 23, Codex 005-01: an answer that is not a list, or a body that did not parse, is a failed read with the reason "unreadable
	// answer", never a good read of "no window open")
	try { wins = await api("/api/delegations", { timeoutMs: READ_TIMEOUT_MS }); ok = windowsShapeOk(wins); if (!ok) why = UNREADABLE; } // (C1/ST-5)
	catch (e) { why = e instanceof ApiError && e.status === 404 ? "windows: route not found" : e?.unreadable ? UNREADABLE : null; }
	if (my <= win.taken) return approvals.windows; // an older read answering after a newer one: dropped
	win.taken = my;
	if (ok) { approvals.windows = wins; approvals.windowsReadAt = Date.now(); approvals.windowsFailedAt = null; approvals.windowsWhy = null; }
	else { approvals.windowsFailedAt = Date.now(); approvals.windowsWhy = why; }
	hooks.windowsChanged?.(approvals.windows);
	return approvals.windows;
}

// ---- decision, execution and verification (Atlas Task 5; spec §12, 001-05) ------------------------------------------------------
const hhmm = (t) => new Date(t).toLocaleTimeString("en-GB").slice(0, 5);
const timeOf = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? t : null; };
/** When a plan ended: final_at, else decision.at (null when neither parses). The runtime evidence panel uses the same rule. */
export const endOf = (p) => timeOf(p?.final_at ?? p?.decision?.at);
/** The verification state of an executed plan against the fleet's last inventory collection: "verification pending" until the
 *  inventory was collected after the plan ended, then "inventory read after it (HH:MM)"; "verification time unknown" when either
 *  time is missing, with the reason when that is an inventory that was not read (R14-5 fix round 1). (runtime.js's evidence panel shows the same words.) */
export function verification(p) {
	const end = endOf(p), inv = timeOf(fleet.inventory?.generated_at);
	if (end === null || inv === null) {
		const un = end !== null ? inventoryUnread() : null; // (a plan with no end time of its own stays unknown whatever the inventory says)
		return { word: `verification time unknown${un ? `: inventory ${un.words}` : ""}`, cls: "" };
	}
	return inv > end ? { word: `inventory read after it (${hhmm(inv)})`, cls: "" } : { word: "verification pending", cls: "pending" };
}
const ENDED = new Set(["done", "failed", "interrupted"]);
/** The three words of a plan: what was decided, what ran, and whether the fleet has been read since. Never inferred from the
 *  model: from the broker's own record (status, decision.at, final_at or finished) and the inventory's collection time. */
export function lineWords(p) {
	const at = (t) => (t === null ? "" : ` ${hhmm(t)}`);
	const decided = timeOf(p.decision?.at), ended = timeOf(p.final_at ?? p.finished) ?? endOf(p), started = timeOf(p.created);
	const s = String(p.status ?? "");
	const decision = s === "pending" ? "waiting for your decision" : s === "denied" ? `denied${at(decided)}` : s === "expired" ? "expired without a decision"
		: ["approved", "executing", "running", "done", "failed", "interrupted"].includes(s) ? `approved${at(decided)}` : s || "unknown";
	const exec = s === "done" ? `executed${at(ended)}` : s === "failed" ? `failed${at(ended)}` : s === "interrupted" ? `interrupted${at(ended)}`
		: s === "executing" || s === "running" ? `running since${at(started) || " an unknown time"}` : s === "approved" ? (typeof p.held === "string" ? `not started: ${p.held}` : "not started yet")
		: s === "pending" ? "not started" : "not run";
	const v = ENDED.has(s) ? verification(p) : { word: s === "executing" || s === "running" ? "verification after it ends" : "nothing to verify", cls: "" };
	return { decision, exec, verify: v.word, verifyCls: v.cls };
}
/** The three lines as elements (class rv-decision, rv-exec, rv-verify; each on its own line). */
export function planLines(p) {
	const w = lineWords(p);
	const box = h("div", { class: "rv-lines" },
		h("div", { class: "rv-line rv-decision", text: w.decision }),
		h("div", { class: "rv-line rv-exec", text: w.exec }),
		h("div", { class: `rv-line rv-verify ${w.verifyCls}`.trim(), text: w.verify }));
	box.__plan = p;
	return box;
}
/** Repaint the verification line of every plan on the page (after a fleet read: the inventory may now be newer). */
export function repaintVerification(root = document) {
	for (const box of $$(".rv-lines", root)) {
		if (!box.__plan) continue;
		const w = lineWords(box.__plan), el = $(".rv-verify", box);
		if (el && el.textContent !== w.verify) { el.textContent = w.verify; el.className = `rv-line rv-verify ${w.verifyCls}`.trim(); }
	}
}

/**
 * Withdraw or Revoke (no passkey: both are always safe). The button is disabled while the request runs. On success the tray is
 * re-read (the plan or window leaves the list). On failure the button is given back and the row's .act-outcome line says why,
 * as deny and Stop do (Task 5 fix round 1, review I1: reviews.js keeps an unchanged card or block across refreshes, so a
 * refresh would never re-enable it). The message is set as text.
 */
async function act(btn, path, body) {
	const out = btn.closest(".rv-plan, article.plan")?.querySelector(".act-outcome");
	btn.disabled = true;
	if (out) { out.className = "act-outcome"; out.textContent = ""; }
	try {
		await api(path, { method: "POST", body: JSON.stringify(body) });
		hooks.renderApprovals();
	} catch (e) {
		btn.disabled = false;
		if (out) { out.className = "act-outcome error"; out.textContent = `Not done: ${e.message}`; }
	}
}

// ---- the other builders -----------------------------------------------------------------------------------------------------------
const statusTag = (s) => h("span", { class: `tag ${s === "done" ? "" : s === "failed" || s === "interrupted" ? "bad" : "muted"}`, text: s });

/**
 * "recent decisions · N": the broker's recent plans (newest first), each with its status, summary and time, its decision,
 * execution and verification lines, and Withdraw for an approved plan that has not started yet. null when there are none.
 */
export function recentBlock(recent) {
	if (!recent?.length) return null;
	return h("details", { class: "recent-plans" }, h("summary", { text: `recent decisions · ${recent.length}` }),
		h("div", { class: "rv-list" }, recent.map((p) => h("div", { class: "rv-plan", "data-plan": String(p.id ?? "") },
			h("div", { class: "rv-head" }, statusTag(p.status),
				h("span", { class: "rv-summary", text: typeof p.held === "string" ? `${p.summary} · ${p.held}` : p.summary }),
				h("span", { class: "mono hint", text: fmtDate(p.decision?.at ?? p.created) }),
				// An approved plan that has not started yet (waiting for the agent or the lock) can still be withdrawn.
				p.status === "approved" ? h("button", { class: "btn ghost", onclick: (ev) => act(ev.target, `/api/approvals/${p.id}/deny`, { reason: "withdrawn in the console" }) }, "withdraw") : null),
			planLines(p),
			h("div", { class: "act-outcome", role: "status" })))));
}

/** Phase 10 stage 3: an open delegated window, with its time left and a Revoke button (no Touch ID: closing a window is always
 *  safe, like a denial). opts.cachedAt (Atlas Task 19, Codex 004-02): when the newest windows read failed, the time of the last
 *  good read this card comes from; the label then says "open at the last good read HH:MM", never plain "open". */
export function windowCard(w, opts = {}) {
	const cachedAt = Number.isFinite(opts.cachedAt) ? opts.cachedAt : null;
	return h("article", { class: "plan window", "data-window": w.id },
		h("span", { class: "label", text: cachedAt !== null ? `| delegated window open at the last good read ${hhmm(cachedAt)}` : "| delegated window open" }),
		h("div", { class: "summary", text: `Conversation "${w.conversation}" may set up and run commands on ${w.vms.map((v) => v.name).join(", ")} without asking.${w.note ? ` (${w.note})` : ""}` }),
		h("div", { class: "row" },
			h("button", { class: "btn", onclick: (ev) => act(ev.target, `/api/delegations/${w.id}/revoke`, { reason: "revoked in the console" }) }, "revoke now"),
			// (Task 26, ruling R7-C: from the last good read, the recorded deadline as a time, never a live countdown)
			cachedAt !== null ? h("span", { class: "hint", text: `${deadlineWords(w.end)} · ${w.id} · snapshots taken when it opened` })
				: h("span", { class: "hint" }, "ends in ", h("span", { class: "countdown", "data-expires": w.end, text: left(w.end) }), ` · ${w.id} · snapshots taken when it opened`)),
		h("div", { class: "act-outcome", role: "status" }));
}
// The countdowns: a plain 1 s timer that asks the server nothing (poll.js's rule: only reads go through every()).
setInterval(() => $$("#approvals .countdown").forEach((el) => { el.textContent = left(el.dataset.expires); }), 1000);
