// memory.js: the broker's memory drafts page (roadmap 3.3, Task 3), at /approve/memory.
//
// The open drafts come from GET /ceremony/memory/drafts, in the broker's draft-id order (d2 before d10), which this page keeps.
// Drafts are model-written text (triage reads guest output) or Claude Code's: every string is put on the page with textContent,
// or as the VALUE of a <textarea>/<input> (never markup), with control and bidi characters shown as escapes (common.js visible),
// so planted markup stays inert text and a right-to-left override cannot reorder what the owner reads.
//
// Two steps, so the owner signs exactly what the broker will store:
//   1. Review: POST /ceremony/memory/options with the selected drafts and their edited fields. The broker answers with the
//      contents as it will store them (cleaned) and the content hash; the page writes them back into the fields. If the
//      cleaning changed anything, the page says so and asks for another review; otherwise it freezes the fields and shows the
//      hash's first 8 hex beside the Touch ID button.
//   2. Confirm: navigator.credentials.get (Touch ID) for that challenge, then POST /ceremony/memory/confirm with the same drafts.
// Dismissing an open draft needs no passkey (POST /ceremony/memory/drafts/<id>/dismiss). Nothing here can act on the host.
//
// RSI R1 Task 5: each card carries ONE "TRIAL" line under its content (the broker's trials.ts trialCard: the lesson replayed with
// and without it on past cases; spec section 5), as text. Hurts and floor lines are marked in the warning colour, never
// pre-unticked or hidden: the owner still decides. When the ticked drafts include a hurts or floor verdict, one sentence above
// the Touch ID button says how many. The trial line is evidence, like "backed by": it is not part of what Touch ID signs.
import { $, api, assertWith, callout, el, fmtTime, initTheme, left, renderAudit, visible } from "/approve/common.js";

/** A list typed into one field ("a, b c") as its items. */
const split = (s) => String(s ?? "").split(/[\s,]+/).filter(Boolean);
/** The parts of a content that the owner can see and edit, in one comparable form. */
const proj = (c) => JSON.stringify([c?.match?.fingerprints ?? [], c?.match?.duty ?? "", c?.match?.pattern ?? "", c?.match?.subject ?? "", c?.title ?? "", c?.cause ?? "", c?.fix ?? "", c?.plans ?? []]);

let drafts = [];       // the drafts as the broker listed them
let forms = new Map(); // draft id -> { pick, fields: { name: element }, kind }
let prepared = null;   // { options, sent, hash } after a review that the broker answered with unchanged contents

/** One labelled field: a <textarea> (multi-line, wraps) or an <input>; its value set as text, never markup. */
function field(label, name, value, multi, rows = 3) {
	const id = `f-${Math.random().toString(36).slice(2, 10)}`;
	const box = multi ? el("textarea", "input wide") : el("input", "input wide");
	box.id = id; box.name = name; box.spellcheck = false;
	if (multi) box.rows = rows; else box.type = "text";
	box.value = value;
	const lab = el("label", "", label); lab.htmlFor = id;
	return { wrap: el("div", "field", undefined, lab, box), box };
}

/** Read-only labelled rows (a retract draft's content, which cannot be edited). */
function rows(pairs) {
	return el("dl", "rows", undefined, pairs.map(([k, v]) => el("div", "meta-row", undefined, el("dt", "", k), el("dd", "", visible(v, true)))));
}

/** RSI R1 Task 2: the draft kinds whose content repeats the entry they name (never edited here): a retract, and a reinstate of a
 *  suspended entry. */
const repeatsHead = (kind) => kind === "retract" || kind === "reinstate";
/** RSI R1 Task 5: a card's trial block when it has the expected shape (text, warn), else null. */
// RSI R1 Task 9 (E2): `variants` is the separate "variants: ..." line (case variants: separate evidence, never marked as a warning).
const trialOf = (x) => (x && typeof x.trial === "object" && x.trial && typeof x.trial.text === "string" ? { text: x.trial.text, warn: x.trial.warn === true, earlier: x.trial.earlier,
	variants: typeof x.trial.variants === "string" ? x.trial.variants : null } : null);
/** The tag's colour per kind: a retract removes (bad), a supersede changes (warn), a reinstate gives a suspended entry back (ok). */
const kindTag = (kind) => (kind === "retract" ? "bad" : kind === "supersede" ? "warn" : kind === "reinstate" ? "ok" : "");

function draftBlock(x) {
	const pick = el("input", "pick"); pick.type = "checkbox"; pick.value = x.id; pick.setAttribute("aria-label", `select ${x.id}`);
	const src = x.source ?? {};
	const head = el("div", "row", undefined, pick,
		el("span", "draft-id", visible(`${x.id} · ${x.kind}${x.target ? ` of ${x.target}` : ""}`)),
		el("span", `tag ${kindTag(x.kind)}`, x.kind));
	const meta = el("p", "label nocase muted draft-meta", visible(`from ${src.by === "explain" ? "an explanation" : (src.by ?? "?")} · conversation ${src.conversation ?? "?"}${src.submission !== undefined ? ` · submission ${src.submission}` : ""} · filed ${fmtTime(x.at)} · expires ${fmtTime(x.expires)} (${left(x.expires)})`));
	// Fix round 1 (spec's console link, controller's ruling): this page links to no other origin, so the investigation is named
	// as text with a fixed hint.
	const hint = el("p", "label nocase muted", "Open the console's Watch feed to read this investigation.");
	const parts = [head, meta, hint];
	const f = {};
	if (x.reason) parts.push(rows([["reason", x.reason]]));
	// Fix round 1 (review I1): a supersede or retract shows the CURRENT entry it replaces, from the broker's own file, read-only.
	// RSI R1 Task 2: or the SUSPENDED entry it names (a reinstate always names a suspended one).
	if (x.kind !== "entry") {
		const r = x.replaces;
		parts.push(el("div", "section-label replaces-label", visible(`replaces ${x.target ?? "?"}`)));
		parts.push(r ? el("div", "replaces", undefined, rows([["title", r.title], ["cause", r.cause], ["fix", r.fix || "—"], ["match", JSON.stringify(r.match ?? {})],
				["plans", (r.plans ?? []).join(", ") || "—"], ["written", `${r.author ?? "?"} · ${fmtTime(r.at)}`]]))
			: callout("warn", "gone", x.kind === "reinstate"
				? `${visible(x.target ?? "?")} is no longer suspended (reinstated, superseded or retracted since this draft was filed): this draft cannot be confirmed. Dismiss it.`
				: `${visible(x.target ?? "?")} is no longer current (superseded or retracted since this draft was filed): this draft cannot be confirmed. Dismiss it.`));
	}
	if (x.kind === "retract") {
		parts.push(el("p", "body-sm", `Confirming this retracts ${visible(x.target ?? "?")}: triage stops seeing it.`));
	} else if (x.kind === "reinstate") {
		parts.push(el("p", "body-sm", `Confirming this reinstates ${visible(x.target ?? "?")}: triage sees it again.`));
	} else {
		const m = x.match ?? {};
		const add = (label, name, value, multi, r) => { const q = field(label, name, value, multi, r); f[name] = q.box; parts.push(q.wrap); };
		add(`title (at most ${limits.title})`, "title", visible(x.title ?? ""), true, 2);
		add(`cause (at most ${limits.cause})`, "cause", visible(x.cause ?? "", true), true, 6);
		add(`fix (at most ${limits.fix})`, "fix", visible(x.fix ?? "", true), true, 4);
		add("plans (plan ids)", "plans", visible((x.plans ?? []).join(", ")), false);
		add("match · fingerprints", "fingerprints", visible((m.fingerprints ?? []).join(", ")), false);
		add("match · duty", "duty", visible(m.duty ?? ""), false);
		add("match · pattern", "pattern", visible(m.pattern ?? ""), false);
		add("match · subject", "subject", visible(m.subject ?? ""), false);
	}
	if ((x.refs ?? []).length) parts.push(rows([["refs", x.refs.join(", ")]]));
	// RSI R1 Task 5: the TRIAL line (text only; the broker's words), marked when it hurts or breaks a floor, and up to two earlier
	// nights' verdicts. Never part of the hash.
	const tr = trialOf(x);
	if (tr) {
		const line = el("p", `trial-line${tr.warn ? " trial-warn" : ""}`, undefined, el("span", `tag${tr.warn ? " warn" : ""}`, "trial"), el("span", "trial-text", visible(tr.text)));
		parts.push(line);
		const earlier = (Array.isArray(tr.earlier) ? tr.earlier : []).filter((h) => typeof h?.verdict === "string" && typeof h?.night === "string").slice(0, 2);
		if (earlier.length) parts.push(el("p", "label nocase muted trial-earlier", visible(`earlier nights: ${earlier.map((h) => `${h.verdict} ${h.night.replace(/-/g, ".")}`).join(" · ")}`)));
		// RSI R1 Task 9: case variants on their own line, text only, never marked (they never count for a rule or the batch sentence).
		if (tr.variants) parts.push(el("p", "label nocase muted trial-variants", visible(tr.variants)));
	}
	// Controller's ruling (Task 5 review): what backs the draft, as text only, under "Backed by". Never part of the entry.
	const ev = x.evidence;
	if (ev && ((ev.alerts ?? []).length || (ev.plans ?? []).length)) {
		parts.push(el("div", "section-label", "backed by"),
			el("ul", "evidence", undefined, (ev.alerts ?? []).map((a) => el("li", "", visible(a)))),
			...((ev.plans ?? []).length ? [el("p", "label nocase evidence-plans", visible(`plans: ${ev.plans.join(", ")}`))] : []));
	}
	const dismiss = el("button", "btn danger", "dismiss"); dismiss.type = "button";
	dismiss.addEventListener("click", () => dismissDraft(x.id, dismiss));
	parts.push(el("div", "row", undefined, dismiss));
	forms.set(x.id, { pick, fields: f, kind: x.kind });
	pick.addEventListener("change", () => { unprepare(); updateTrialWarn(); });
	for (const b of Object.values(f)) b.addEventListener("input", () => unprepare());
	return el("section", "draft", undefined, ...parts);
}

let limits = { title: 100, cause: 1000, fix: 1000, batch: 20 };
/** RSI R1 Task 5: the sentence above the Touch ID button while ticked drafts include a hurts or floor trial verdict. */
const trialWarn = el("p", "body-sm trial-batch"); trialWarn.setAttribute("role", "note"); trialWarn.hidden = true;
function updateTrialWarn() {
	const n = selected().filter((id) => trialOf(drafts.find((x) => x.id === id))?.warn).length;
	trialWarn.hidden = n === 0;
	trialWarn.textContent = n === 0 ? "" : `${n} of the ticked drafts ${n === 1 ? "has" : "have"} a trial verdict of hurts or floor (marked TRIAL lines): in replay, triage did worse with ${n === 1 ? "it" : "them"}. You still decide.`;
}
const out = el("div", "", undefined); out.setAttribute("role", "status");
const review = el("button", "btn", "review selected"); review.type = "button";
const confirm = el("button", "btn accent", "confirm with touch id"); confirm.type = "button"; confirm.disabled = true;
const hex = el("span", "purpose-hex", "--------"); hex.title = "first 8 hex of the content hash your Touch ID signs";

/** A draft's edited content as the page sends it (a retract or a reinstate sends none). */
function contentOf(id) {
	const g = forms.get(id);
	if (!g || repeatsHead(g.kind)) return undefined;
	const f = g.fields;
	const match = {};
	const fps = split(f.fingerprints.value);
	if (fps.length) match.fingerprints = fps;
	if (f.duty.value.trim()) match.duty = f.duty.value.trim();
	if (f.pattern.value.trim()) match.pattern = f.pattern.value;
	if (f.subject.value.trim()) match.subject = f.subject.value;
	return { match, title: f.title.value, cause: f.cause.value, fix: f.fix.value, plans: split(f.plans.value) };
}
/** Put the broker's cleaned content back into a draft's fields. */
function writeBack(id, c) {
	const g = forms.get(id);
	if (!g || repeatsHead(g.kind) || !c) return;
	const f = g.fields;
	f.title.value = c.title ?? ""; f.cause.value = c.cause ?? ""; f.fix.value = c.fix ?? ""; f.plans.value = (c.plans ?? []).join(", ");
	f.fingerprints.value = (c.match?.fingerprints ?? []).join(", "); f.duty.value = c.match?.duty ?? ""; f.pattern.value = c.match?.pattern ?? ""; f.subject.value = c.match?.subject ?? "";
}
/** Freeze or free the fields and the selection (frozen while a reviewed batch waits for Touch ID). */
function freeze(on) {
	for (const g of forms.values()) { g.pick.disabled = on; for (const b of Object.values(g.fields)) b.readOnly = on; }
	review.textContent = on ? "edit again" : "review selected";
}
function unprepare() {
	if (!prepared) return;
	prepared = null; confirm.disabled = true; hex.textContent = "--------"; freeze(false);
}
const selected = () => [...forms.entries()].filter(([, g]) => g.pick.checked).map(([id]) => id);

async function doReview() {
	if (prepared) { unprepare(); out.replaceChildren(); return; }
	const ids = selected();
	if (!ids.length) { out.replaceChildren(callout("warn", "nothing selected", "Tick the drafts to confirm first.")); return; }
	review.disabled = true;
	try {
		const sent = ids.map((id) => ({ id, ...(repeatsHead(forms.get(id)?.kind) ? {} : { content: contentOf(id) }) }));
		const o = await api("/ceremony/memory/options", { drafts: sent });
		const back = new Map((o.drafts ?? []).map((x) => [x.id, x]));
		let changed = [];
		for (const s of sent) {
			if (s.content === undefined) continue;
			const c = back.get(s.id)?.content;
			if (proj(c) !== proj(s.content)) changed.push(s.id);
			writeBack(s.id, c);
		}
		if (changed.length) {
			out.replaceChildren(callout("warn", "cleaned", `The broker will store ${changed.join(", ")} as now shown (it removed or folded some characters). Read the fields again, then review again. Nothing was confirmed.`));
			return;
		}
		prepared = { options: o, sent: (o.ids ?? []).map((id) => ({ id, ...(repeatsHead(back.get(id)?.kind) ? {} : { content: back.get(id)?.content }) })), hash: o.purpose_hash };
		hex.textContent = String(o.purpose_hash ?? "").slice(0, 8);
		confirm.disabled = false; freeze(true);
		out.replaceChildren(callout("note", "review", `${o.ids.length} draft${o.ids.length === 1 ? "" : "s"} (${o.ids.join(", ")}), content ${hex.textContent}. Confirm with Touch ID within two minutes, or edit again.`));
	} catch (e) {
		out.replaceChildren(callout("error", "refused", `Not ready: ${e.message}`));
	} finally { review.disabled = false; }
}

async function doConfirm() {
	if (!prepared) return;
	confirm.disabled = true; review.disabled = true;
	const p = prepared;
	try {
		if (!window.PublicKeyCredential) throw new Error("this browser has no WebAuthn: use Safari or Chrome on this Mac");
		out.replaceChildren(callout("note", "touch id", `Confirm with Touch ID: content ${p.hash.slice(0, 8)}…`));
		const assertion = await assertWith(p.options);
		const r = await api("/ceremony/memory/confirm", { drafts: p.sent, assertion });
		const pairs = (r.entries ?? []).map((e) => `${e.draft} → ${e.id} (${e.kind}${e.target ? ` of ${e.target}` : ""})`).join(", ");
		const stuck = (r.stuck ?? []).length ? ` The status of ${r.stuck.join(", ")} could not be written yet; the broker marks ${r.stuck.length === 1 ? "it" : "them"} confirmed at its next read.` : "";
		out.replaceChildren(callout("ok", "confirmed", `The broker wrote ${pairs}, content ${String(r.purpose_hash ?? "").slice(0, 8)}. Triage sees them from now on.${stuck}`));
		prepared = null;
		setTimeout(() => load().catch(fail), 1500);
	} catch (e) {
		const why = e.name === "NotAllowedError" ? `Touch ID was cancelled, timed out or not allowed (${e.message}). Nothing was confirmed.`
			: e.name === "SecurityError" ? `The browser refused the passkey here (${e.message}). Open this page at http://localhost:8471/approve/memory.`
			: `Not confirmed: ${e.message}`;
		out.replaceChildren(callout("error", "refused", why));
		unprepare();
	} finally { review.disabled = false; }
}

async function dismissDraft(id, btn) {
	btn.disabled = true;
	try {
		await api(`/ceremony/memory/drafts/${id}/dismiss`, {});
		out.replaceChildren(callout("ok", "dismissed", `Draft ${id} dismissed. Nothing was written to the memory.`));
		setTimeout(() => load().catch(fail), 1500);
	} catch (e) { out.replaceChildren(callout("error", "refused", `Not dismissed: ${e.message}`)); btn.disabled = false; }
}

async function load() {
	const j = await api("/ceremony/memory/drafts");
	renderAudit(j.audit);
	limits = { ...limits, ...(j.limits ?? {}) };
	drafts = j.drafts ?? [];
	forms = new Map(); prepared = null; confirm.disabled = true; hex.textContent = "--------";
	const n = drafts.length;
	const head = [el("p", "label muted", "| memory drafts"), el("h1", "display", n ? `${n} draft${n === 1 ? "" : "s"} to confirm.` : "No memory draft is waiting."),
		el("p", "lede", "A draft becomes an entry that triage cites only when you confirm it here with Touch ID. Drafts are written by the agent from what it read, so read every word: edit the match, title, cause, fix and plans as needed, tick the drafts, review, then confirm the batch.")];
	if (!n) { $("#view").replaceChildren(...head, Object.assign(el("a", "label", "← approvals"), { href: "/approve/" })); return; }
	const blocks = drafts.map(draftBlock);
	const controls = el("div", "row confirm-row", undefined, review, confirm, el("span", "label muted", "content"), hex);
	updateTrialWarn();
	$("#view").replaceChildren(...head, ...blocks, trialWarn, controls, out,
		el("p", "body-sm", "The broker stores exactly the reviewed text and checks your Touch ID itself; the agent cannot change what you confirm here. Memory informs triage; it never acts."),
		Object.assign(el("a", "label", "← approvals"), { href: "/approve/" }));
}

function fail(e) { $("#view").replaceChildren(el("p", "label muted", "| error"), callout("error", "error", e?.message ?? String(e))); }

review.addEventListener("click", () => { doReview().catch(fail); });
confirm.addEventListener("click", () => { doConfirm().catch(fail); });
initTheme();
document.addEventListener("keydown", (ev) => {
	if (ev.metaKey || ev.ctrlKey || ev.altKey || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? "")) return;
	if (ev.key === "t") $("#theme")?.click();
	if (ev.key === "a") location.href = "/approve/";
	if (ev.key === "p") location.href = "/approve/passkeys";
});
load().catch(fail);
