// approvals.js: plans waiting for the owner (phase 5), shown above the transcript. Moved out of app.js in phase 9
// with its logic unchanged.
//
// Roadmap 3.2 stage 2 (Task 5): the console approves NOTHING. Each card shows the plan as the broker lists it (the summary is
// the broker's own text, every resolved argument a row, the first 8 hex of the content digest) and links to the broker's own
// approval page, "Approve in the broker window" (http://localhost:8471/approve/<plan id>, a new tab with no opener and no
// referrer), where the owner's Touch ID is checked by the broker against the plan it shows itself; the card names the 8 hex to
// compare there. The only decision made here is deny (no passkey: a denial is always safe), and withdrawing an approved
// plan that has not started under "recent decisions". No WebAuthn code is left in this file.

import { $, $$, h, api, fmtDate, hooks, BROKER_APPROVE, PLAN_ID_RE } from "./core.js";
import { every, pageHidden } from "./poll.js";

// Atlas Task 4: the list and the open delegated windows are read separately (poll.js jobs in app.js: the list every 10 s, the
// windows every 30 s); both are kept here so either read can redraw the cards from the other's last answer. `last` is the
// broker's last list ({ pending, recent, running }) or null before the first read; `windows` the open windows. Other modules
// read them (runtime.js: the window chip and the evidence's recent plans; scene3d.js: the plans waiting).
export const approvals = { pending: [], recent: [], last: null, windows: [], busy: new Set() };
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

/** Deny one plan from its card (no passkey). The card is busy meanwhile (renderApprovals keeps it), and the answer is shown
 *  on it; a failure leaves a trace in the agent's log and gives the buttons back. */
async function deny(p, card) {
	const out = $(".outcome", card);
	approvals.busy.add(p.id);
	$$("button", card).forEach((b) => { b.disabled = true; });
	try {
		const r = await api(`/api/approvals/${p.id}/deny`, { method: "POST", body: JSON.stringify({ reason: "denied in the console" }) });
		out.className = "outcome"; out.textContent = `Denied (${r.plan.status}). Nothing was changed.`;
		setTimeout(renderApprovals, 1500);
	} catch (e) {
		// Leave a trace in the agent's log (name and message only), so a failure can be diagnosed afterwards.
		// (plain fetch, as before phase 9: api() would send the page to the login page on a 401 and hide the message below)
		fetch("/api/ui/client-error", { method: "POST", headers: { "x-requested-with": "vmh000-ui", "content-type": "application/json" }, body: JSON.stringify({ what: `deny ${p.id}`, name: e.name, message: e.message }) }).catch(() => {});
		out.className = "outcome error"; out.textContent = `Not done: ${e.name}: ${e.message}`;
		$$("button", card).forEach((b) => { b.disabled = false; });
	} finally { approvals.busy.delete(p.id); }
}

function planCard(p) {
	// W0.3 / roadmap 3.2: the first 8 hex of the content digest, once (the digest row and the broker link both show it), or null.
	const d8 = /^[0-9a-f]{64}$/.test(String(p.digest ?? "")) ? p.digest.slice(0, 8) : null;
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
	const card = h("article", { class: "plan", "data-plan": p.id },
		h("span", { class: "label", text: "| approval needed" }),
		h("div", { class: "summary", text: p.summary }),
		h("dl", {}, rows.map(([k, v]) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v })))),
		brokerLink,
		h("div", { class: "row" },
			h("button", { class: "btn", onclick: () => deny(p, card) }, "deny"),
			// A console plan (STOP, RELEASE) has no tool waiting: approval-watch.ts starts it within a few seconds of the owner's
			// Touch ID on the broker page (the agent's minute loop is the fallback).
			h("span", { class: "hint" }, "expires in ", h("span", { class: "countdown", "data-expires": p.expires, text: left(p.expires) }), String(p.key).startsWith("console-") ? " · from the console: it starts within a few seconds of your approval in the broker window" : " · the agent's conversation waits until you decide")),
		h("div", { class: "outcome", role: "status" }));
	return card;
}

/** How many job lines a running card shows, and how often they are refreshed (the job's own log, read through the agent). */
const JOB_LINES = 15, JOB_REFRESH_MS = 5000;

/** The card of a running host plan: label, summary, status, the last job lines and, for host_maintenance and host_bios, Stop.
 *  Job lines may quote guest or iLO text: they are set with textContent only, never as markup. */
function runningCard(p) {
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
	const card = h("article", { class: "plan running", "data-plan": p.id },
		h("span", { class: "label", text: "| running" }),
		h("div", { class: "summary", text: p.summary }),
		h("div", { class: "row" }, h("span", { class: "tag muted status", text: p.status }), h("span", { class: "hint mono", text: `${p.id} · since ${fmtDate(p.created)}` })),
		pre,
		...(stopBtn ? [h("div", { class: "row" }, stopBtn, h("span", { class: "hint" }, words.hint))] : []),
		out);
	// `load(first)`: the very first read runs before the card is on the page (renderApprovals attaches it after one more
	// await), so only later reads are skipped for a detached card; a hidden tab does not poll (as the list's own refresh).
	const load = async (first) => {
		if (!first && (!card.isConnected || pageHidden())) return;
		try {
			const j = await api(`/api/plans/${p.id}/job?lines=${JOB_LINES}`);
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

/** Read the open delegated windows (phase 10 stage 3). A broker without windows answers an error: none then. Tells runtime.js
 *  (the window chip) through hooks.windowsChanged. */
export async function loadWindows() {
	let wins = [];
	try { wins = await api("/api/delegations"); } catch { wins = []; }
	approvals.windows = Array.isArray(wins) ? wins : [];
	hooks.windowsChanged?.(approvals.windows);
	return approvals.windows;
}

/**
 * Draw the cards. `opts.list` (default true) re-reads the broker's list; `opts.windows` (default true) re-reads the open windows.
 * An explicit act (a deny, a revoke, the agent waiting) re-reads both; the scheduler's jobs re-read one each and draw from the
 * other's last answer. A failed list read leaves the cards as they are.
 */
export async function renderApprovals(opts = {}) {
	const list = opts.list !== false, windows = opts.windows !== false;
	let a = approvals.last;
	if (list) { try { a = await api("/api/approvals"); } catch { if (windows) await loadWindows(); return; } }
	if (windows) await loadWindows();
	if (!a) return; // no list read yet: the windows alone are kept for the next draw
	approvals.last = a; approvals.pending = a.pending ?? []; approvals.recent = a.recent ?? [];
	hooks.approvalsChanged?.(a);
	const box = $("#approvals");
	// Keep cards with a deny in flight; rebuild the rest from the broker's list.
	const keep = new Map($$(".plan", box).filter((c) => approvals.busy.has(c.dataset.plan)).map((c) => [c.dataset.plan, c]));
	const cards = a.pending.map((p) => keep.get(p.id) ?? planCard(p));
	// Running host plans come after the approval cards.
	// A card already on the page is kept (its job lines, timer and any Stop answer stay); only its status tag is refreshed.
	const keptRun = new Map($$(".plan.running", box).map((c) => [c.dataset.plan, c]));
	const runCards = (a.running ?? []).map((p) => { const c = keptRun.get(p.id); if (!c) return runningCard(p); $(".status", c).textContent = p.status; return c; });
	const statusTag = (s) => h("span", { class: `tag ${s === "done" ? "" : s === "failed" || s === "interrupted" ? "bad" : "muted"}`, text: s });
	const recent = a.recent.length ? h("details", { class: "recent-plans" }, h("summary", { text: `recent decisions · ${a.recent.length}` }),
		h("table", { class: "table" }, h("tbody", {}, a.recent.map((p) => h("tr", {}, h("td", {}, statusTag(p.status)), h("td", { text: typeof p.held === "string" ? `${p.summary} · ${p.held}` : p.summary }), h("td", { class: "mono", text: fmtDate(p.decision?.at ?? p.created) }),
			// An approved plan that has not started yet (waiting for the agent or the lock) can still be withdrawn.
			h("td", {}, p.status === "approved" ? h("button", { class: "btn ghost", onclick: async (ev) => { ev.target.disabled = true; await api(`/api/approvals/${p.id}/deny`, { method: "POST", body: JSON.stringify({ reason: "withdrawn in the console" }) }).catch(() => {}); renderApprovals(); } }, "withdraw") : null)))))) : null;
	// Phase 10 stage 3: open delegated windows, each with its time left and a Revoke button (no Touch ID: closing a window
	// is always safe, like a denial). A broker without windows answers an error: nothing is shown then.
	const winCards = approvals.windows.map((w) => h("article", { class: "plan window", "data-window": w.id },
		h("span", { class: "label", text: "| delegated window open" }),
		h("div", { class: "summary", text: `Conversation "${w.conversation}" may set up and run commands on ${w.vms.map((v) => v.name).join(", ")} without asking.${w.note ? ` (${w.note})` : ""}` }),
		h("div", { class: "row" },
			h("button", { class: "btn", onclick: async (ev) => { ev.target.disabled = true; await api(`/api/delegations/${w.id}/revoke`, { method: "POST", body: JSON.stringify({ reason: "revoked in the console" }) }).catch(() => {}); renderApprovals(); } }, "revoke now"),
			h("span", { class: "hint" }, "ends in ", h("span", { class: "countdown", "data-expires": w.end, text: left(w.end) }), ` · ${w.id} · snapshots taken when it opened`))));
	const open = $(".recent-plans", box)?.open;
	box.replaceChildren(...winCards, ...cards, ...runCards, ...(recent ? [recent] : []));
	if (open && recent) recent.open = true;
	box.hidden = !winCards.length && !cards.length && !runCards.length && !recent;
	// The header's approvals chip (index.html, a fixed element since Atlas Task 4: runtime.js lays the chips out).
	const tag = $("#approval-tag");
	if (tag) { tag.hidden = !a.pending.length; tag.textContent = a.pending.length ? `approvals · ${a.pending.length}` : ""; }
}
setInterval(() => $$("#approvals .countdown").forEach((el) => { el.textContent = left(el.dataset.expires); }), 1000);
