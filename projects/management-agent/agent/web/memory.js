// memory.js: the MEMORY tab (key M; roadmap 3.3, incident memory): what the owner (Touch ID on the broker's page) or Claude Code
// (scripts/memory-ctl.sh on the Mac) recorded about earlier alerts: the signature, the cause, the fix and the plans that carried
// it out. Triage reads the entries that match each alert (the CONFIRMED MEMORY section of its context) and cites one as
// "matches memory m<id>" or "contradicts memory m<id>"; an incident report shows those citations as links to this tab.
//
// Rules this file keeps:
//   * The data is the agent's /api/view/memory (ui.ts consoleMemory: memory-view.ts facts, read field by field, every text
//     flattened and cut to the broker's limits; current entries only, newest first; the open drafts as a COUNT: their text
//     never reaches the agent). Every value reaches the page as TEXT (h()'s `text`, i.e. textContent); nothing goes through
//     innerHTML.
//   * Read only. Nothing here writes, confirms, dismisses or retracts: the only link leaves for the broker's own page
//     (http://localhost:8471/approve/memory), where the owner reads, edits and confirms drafts with Touch ID.
//   * History (final review I4): each entry's card has a "history" disclosure that reads /api/view/memory?history=<id> (the
//     broker's chain: the first entry, each supersede, a retract with its reason; oldest first) when opened, as text. A
//     retracted or superseded entry is not current, so it has no card: a report's citation link to one (openMemory) shows its
//     history at the top of the tab instead. No form, input or button: only native <details> disclosures.
//   * Served without sign-in like every root .js: no site values and no secrets here (placeholders only in web-dev/).
//   * No inline style attributes (CSP): every colour comes from app.css classes on the console's own tokens.
//   * RSI R1 Task 5: each entry shows its newest lesson-trial verdict and night (the broker's word, from a fixed list; "origin
//     unknown" when the trial may have included the incident the lesson came from), and the entries the broker's trial rule
//     SUSPENDED are listed in their own group below the current ones (triage does not see them; the owner confirms the retract
//     or reinstate draft on the broker page).

import { $, h, view, fmtDate, hooks, READ_TIMEOUT_MS } from "./core.js";

/** The broker page where drafts are confirmed (memory-view.ts MEMORY_APPROVE; a fixed address, never built from data). */
export const MEMORY_APPROVE = "http://localhost:8471/approve/memory";
const ID_RE = /^m[1-9]\d{0,5}$/;
/** The entry an incident report's citation asked to see (openMemory), highlighted and scrolled to once drawn. */
const mstate = { focus: null };

/** Open the Memory tab on one entry (an incident report's "memory cited" link). An id of another shape opens the tab only. */
export function openMemory(id) {
	mstate.focus = typeof id === "string" && ID_RE.test(id) ? id : null;
	if (hooks.currentTab() === "memory") return renderMemory();
	hooks.showTab("memory");
}
hooks.openMemory = openMemory;

// RSI R1 Task 2: "broker-rule" writes only suspend lines (history rows; never a current entry).
const authorWords = (a) => (a === "owner" ? "owner · Touch ID" : a === "claude-code" ? "Claude Code" : a === "broker-rule" ? "broker's trial rule" : "unknown");
/** One label/value row of an entry (the value as text). */
const row = (k, v) => h("div", { class: "meta-row" }, h("dt", { text: k }), h("dd", { text: v }));
function matchWords(m) {
	if (!m || typeof m !== "object") return "none";
	const parts = [Array.isArray(m.fingerprints) && m.fingerprints.length ? `fingerprints ${m.fingerprints.join(", ")}` : "", m.duty ? `duty ${m.duty}` : "",
		m.pattern ? `pattern "${m.pattern}"` : "", m.subject ? `subject ${m.subject}` : ""].filter(Boolean);
	return parts.join(" · ") || "none";
}

/** Roadmap 3.3 Task 5: the computed figures of one entry (ui.ts consoleMemory, from memory-insight.ts): the fix check's fixed
 *  words, whether it is possibly obsolete, and the reports whose checked citation said it is contradicted. All computed by the
 *  agent from its kept reports and ledger: labelled so, never a verdict of the owner's. */
const ins = (e) => (e && typeof e.insight === "object" && e.insight ? e.insight : null);
const REPORT_RE = /^[a-z0-9][a-z0-9-]{0,60}$/i;
function insightTags(e) {
	const x = ins(e);
	if (!x) return [];
	const contra = Array.isArray(x.contradicted_in) ? x.contradicted_in.filter((r) => REPORT_RE.test(String(r))) : [];
	return [
		x.verdict === "may-not-hold" ? h("span", { class: "tag warn mem-flag mem-nohold", text: "fix may not hold" }) : null,
		contra.length ? h("span", { class: "tag warn mem-flag mem-contra", text: `contradicted in ${contra.length} report${contra.length === 1 ? "" : "s"}` }) : null,
		x.obsolete === true ? h("span", { class: "tag muted mem-flag mem-obsolete", text: "possibly obsolete" }) : null,
	];
}
function insightRows(e) {
	const x = ins(e);
	if (!x) return [];
	const contra = Array.isArray(x.contradicted_in) ? x.contradicted_in.filter((r) => REPORT_RE.test(String(r))) : [];
	return [
		typeof x.words === "string" && x.words ? row("fix check", x.words) : null,
		// "a supersede draft waits" only when the broker accepted one (fix round 1: supersede_filed, from the reports' record).
		contra.length ? row("contradicted", `triage said the facts contradict this entry in ${contra.join(", ")}${x.supersede_filed === true ? "; a supersede draft waits on the broker page" : ""}`) : null,
		x.obsolete === true ? row("obsolete?", "at least 90 days old, every plan older, and no match in the kept history (reports 90 days, ledger 30 days): listed for you only, never retracted by itself") : null,
	];
}

/** Final review I4: one entry's chain (the agent's /api/view/memory?history=<id>: memory-view.ts memoryHistoryFacts) as text
 *  lines, oldest first: "m1 · entry · owner · Touch ID · 2026.12.10", the title, then a supersede's or retract's reason and an
 *  entry's or supersede's cause and fix. `x`: the answer, or null when it could not be read. */
function historyList(x) {
	if (!x || typeof x !== "object" || x.error === true || !Array.isArray(x.history)) return h("div", { class: "hint err mem-hist-err", text: "The history could not be read now." });
	if (!x.history.length) return h("div", { class: "hint", text: "No history for this id." });
	const kindWords = (r) => (r.kind === "supersede" ? `supersedes ${r.target ?? "?"}` : r.kind === "retract" ? `retracts ${r.target ?? "?"}`
		: r.kind === "suspend" ? `suspends ${r.target ?? "?"}` : r.kind === "reinstate" ? `reinstates ${r.target ?? "?"}` : "entry");
	// Retract, suspend and reinstate lines repeat the content of the head they name: their cause and fix are not shown again.
	const repeats = (r) => r.kind === "retract" || r.kind === "suspend" || r.kind === "reinstate";
	const rowKind = (r) => (["retract", "supersede", "suspend", "reinstate"].includes(r.kind) ? r.kind : "entry");
	return h("ol", { class: "mem-hist-list" }, x.history.map((r) => h("li", { class: `mem-hist-row mem-hist-${rowKind(r)}`, "data-id": String(r.id ?? "") },
		h("div", { class: "mono mem-hist-head", text: `${r.id} · ${kindWords(r)} · ${authorWords(r.author)} · ${r.date ? fmtDate(`${r.date}T00:00`).slice(0, 10) : "date unknown"}` }),
		h("div", { class: "mem-hist-title", text: r.title || "untitled" }),
		r.reason ? h("div", { class: "hint mem-hist-reason", text: `reason: ${r.reason}` }) : null,
		!repeats(r) && r.cause ? h("div", { class: "hint mem-hist-cause", text: `cause: ${r.cause}` }) : null,
		!repeats(r) && r.fix ? h("div", { class: "hint mem-hist-fix", text: `fix: ${r.fix}` }) : null)));
}
/** Read one entry's chain from the agent (an id of the m<n> shape only); null when it could not be read. */
async function loadHistory(id) {
	if (!ID_RE.test(id)) return null;
	try { return await view("memory", `?history=${id}`, { timeoutMs: READ_TIMEOUT_MS }); } catch { return null; }
}
/** The "history" disclosure on an entry's card: read when first opened, drawn as text. */
function historyDisclosure(id) {
	const body = h("div", { class: "mem-hist-body" }, h("div", { class: "hint", text: "Reading the history…" }));
	let asked = false;
	return h("details", { class: "mem-hist", "data-id": id, ontoggle: async (ev) => {
		if (!ev.currentTarget.open || asked) return;
		asked = true;
		body.replaceChildren(historyList(await loadHistory(id)));
	} }, h("summary", { class: "label mem-hist-sum", text: "history" }), body);
}

/** RSI R1 Task 5: the trial words the broker may give (memory-view.ts TRIAL_WORDS); anything else is not shown. */
const TRIAL_WORDS = ["untested", "helps", "no clear effect", "hurts", "floor", "sealed: floor", "untested (stale)", "untested (changed since tested)"];
const NIGHT_RE = /^\d{4}-\d{2}-\d{2}$/;
/** The entry's trial tag: "trial: hurts · 2026.12.16 · origin unknown", marked for hurts and floor; null when none. */
function trialTag(e) {
	const t = e && typeof e.trial === "object" && e.trial ? e.trial : null;
	if (!t || !TRIAL_WORDS.includes(t.verdict)) return null;
	const night = typeof t.night === "string" && NIGHT_RE.test(t.night) ? ` · ${t.night.replace(/-/g, ".")}` : "";
	const bad = t.verdict === "hurts" || t.verdict === "floor" || t.verdict === "sealed: floor";
	return h("span", { class: `tag ${bad ? "warn" : "muted"} mem-trial${bad ? " mem-trial-bad" : ""}`, text: `trial: ${t.verdict}${night}${t.origin_unknown === true ? " · origin unknown" : ""}` });
}

/** One entry as a card: head (id, author, date, title; a supersede names the entry it replaces; Task 5's computed flags), then
 *  cause, fix, plans, references, the match it is chosen by and the computed figures. */
function entryCard(e, suspended = false) {
	const id = String(e?.id ?? "");
	// A suspended entry's card has its own class (mem-entry-suspended), so the current list's cards stay `.mem-entry` alone.
	return h("article", { class: `${suspended ? "mem-entry-suspended" : "mem-entry"}${mstate.focus === id ? " is-focus" : ""}`, id: ID_RE.test(id) ? `mem-${id}` : null, "data-id": id },
		h("div", { class: "mem-head" },
			h("span", { class: "mono mem-id", text: id }),
			h("span", { class: `tag muted mem-author${e?.author === "owner" ? " mem-owner" : ""}`, text: authorWords(e?.author) }),
			h("span", { class: "mono mem-date", text: e?.date ? fmtDate(`${e.date}T00:00`).slice(0, 10) : "date unknown" }),
			e?.kind === "supersede" && e?.target ? h("span", { class: "tag muted mem-replaces", text: `replaces ${e.target}` }) : null,
			suspended ? h("span", { class: "tag warn mem-suspended-tag", text: "suspended" }) : null,
			trialTag(e),
			...insightTags(e)),
		h("div", { class: "mem-title", text: e?.title || "untitled" }),
		h("dl", { class: "mem-meta" },
			row("cause", e?.cause || "not given"),
			row("fix", e?.fix || "not given"),
			row("plans", Array.isArray(e?.plans) && e.plans.length ? e.plans.join(", ") : "none"),
			row("refs", Array.isArray(e?.refs) && e.refs.length ? e.refs.join("; ") : "none"),
			row("match", matchWords(e?.match)),
			...insightRows(e)),
		ID_RE.test(id) ? historyDisclosure(id) : null);
}

/** The whole tab. `m`: the console's view (or null when the read failed with 404: an older agent). */
export function memoryBlock(m) {
	const label = h("div", { class: "section-label", text: "incident memory" });
	if (!m || typeof m !== "object") return h("div", { id: "memory" }, label, h("div", { class: "hint", text: "The memory view is not available from the agent yet." }));
	if (m.error === true) return h("div", { id: "memory" }, label, h("div", { class: "hint err", text: "The incident memory is not available now: the broker could not give it." }));
	const rows = Array.isArray(m.entries) ? m.entries : [];
	const drafts = typeof m.drafts_open === "number" ? m.drafts_open : null;
	const meta = h("div", { class: "rp-meta mem-sum" },
		h("span", { class: "label muted", text: "entries" }), h("span", { id: "mem-count", class: "mono num", text: String(rows.length) }),
		h("span", { class: "label muted", text: "drafts" }), h("span", {},
			h("span", { id: "mem-drafts", class: `mono num${drafts ? " mem-waiting" : ""}`, text: drafts === null ? "unknown" : String(drafts) }),
			h("span", { class: "hint", text: drafts ? " waiting for your Touch ID" : " none waiting" })),
		h("span", { class: "label muted", text: "confirm at" }),
		h("span", {}, h("a", { id: "mem-approve", class: "mono", href: MEMORY_APPROVE, target: "_blank", rel: "noopener noreferrer", text: "localhost:8471/approve/memory" })));
	const list = rows.length ? h("div", { id: "mem-list", class: "mem-list" }, rows.map((e) => entryCard(e)))
		: h("div", { class: "hint", text: "No confirmed entries yet. Claude Code adds entries from the Mac; triage's drafts become entries once you confirm them." });
	// RSI R1 Task 5: the entries the broker's trial rule suspended, in their own group (only when there are any).
	const sus = Array.isArray(m.suspended) ? m.suspended : [];
	const susGroup = sus.length ? [h("div", { class: "section-label", text: `suspended by the trial rule · ${sus.length}` }),
		h("div", { id: "mem-suspended", class: "mem-list mem-suspended" }, sus.map((e) => entryCard(e, true))),
		h("div", { class: "hint", text: "Triage does not see a suspended entry. Nothing is deleted: confirm its reinstate draft (or its retract draft) on the broker page with Touch ID." })] : [];
	return h("div", { id: "memory" }, label, meta,
		h("div", { class: "section-label", text: `current entries · newest first · ${rows.length}` }), list, ...susGroup,
		h("div", { class: "hint", text: "Read only. Triage cites an entry as 'matches memory m<id>'; memory never closes, quiets or acknowledges an alert. Superseded and retracted entries are not listed here (the broker serves current entries only): open an entry's history to see what it replaced, and a report's link to an entry that is no longer current shows that entry's history above." }),
		h("div", { id: "mem-computed", class: "hint", text: typeof m.insight_at === "string"
			? `Fix checks, contradiction flags and the obsolete list are computed by the agent from its kept incident reports (90 days) and alert ledger, last at ${fmtDate(m.insight_at)} UTC. They inform only.`
			: "Computed figures (fix checks, contradiction flags) are not available yet." }));
}

export async function renderMemory() {
	let m = null;
	// (Task 16 carry, ST-5: the "view" job awaits this read, so it carries the opt-in time limit)
	try { m = await view("memory", "", { timeoutMs: READ_TIMEOUT_MS }); } catch (e) { m = e?.status === 404 ? null : { error: true }; }
	const body = $("#tab-memory");
	body.replaceChildren(memoryBlock(m));
	// Final review I4: a citation of an entry that is no longer current (superseded or retracted) has no card: its history is
	// shown at the top instead, so the owner can see what replaced it or why it was retracted.
	const cur = [...(Array.isArray(m?.entries) ? m.entries : []), ...(Array.isArray(m?.suspended) ? m.suspended : [])].map((e) => e?.id);
	if (mstate.focus && m && m.error !== true && !cur.includes(mstate.focus)) {
		const id = mstate.focus;
		mstate.focus = null;
		const hist = await loadHistory(id);
		$("#memory")?.prepend(h("div", { id: "mem-gone", class: "mem-gone", "data-id": id },
			h("div", { class: "section-label", text: `${id} is not current · its history` }), historyList(hist)));
		return;
	}
	// A citation link asked for one entry: bring it into view once (later repaints leave the scroll alone).
	if (mstate.focus) { const el = body.querySelector(`#mem-${mstate.focus}`); el?.scrollIntoView({ block: "start" }); el?.setAttribute("tabindex", "-1"); el?.focus({ preventScroll: true }); mstate.focus = null; }
}
