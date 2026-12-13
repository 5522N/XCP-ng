// audit.js: the AUDIT tab (key A; roadmap 3.2): the broker's signed, hash-chained audit trail. One record per plan that
// reached a final status; the broker signs each record and the owner's passkey assertion is kept inside it, so the trail
// proves who approved what. This tab shows the chain's head (seq and the first 16 hex of its hash: the form LOG.md's daily
// anchor has), the record count, whether the broker appends now (and why not), the broker's verification of the whole chain
// (OK with its counts, or the first seq that fails and why) and the last records with how each plan was approved.
//
// Rules this file keeps:
//   * The data is the agent's /api/view/audit?verify=1 (ui.ts consoleAudit: audit-view.ts facts, read field by field; no
//     assertion blobs, hashes cut, free text flattened and cut). Every value reaches the page as TEXT (h()'s `text`, i.e.
//     textContent); nothing goes through innerHTML.
//   * Counts that need the owner's eye are shown plainly, never hidden behind a zero: refused (an approval the broker
//     refused to run on), unproven (approved before the trail began), gap (a plan file gone before it was recorded).
//   * Read only. Nothing here approves, stops or writes to the trail: the only link leaves for the broker's own approval page.
//   * Served without sign-in like every root .js: no site values and no secrets here (placeholders only in web-dev/).
//   * No inline style attributes (CSP): every colour comes from app.css classes on the console's own tokens.

import { $, h, view, fmtDate, BROKER_APPROVE } from "./core.js";

/** The words for how a record was approved: a COPY of src/audit-view.ts howText (this module is plain browser JS and cannot
 *  import src/). Change both together; ui-test.mjs checks that this tab's words equal howText over the mock-up's records. */
function howOf(r) {
	const base = r.via === "passkey" ? `passkey${r.passkey ? ` ${r.passkey}` : ""}`
		: r.via === "policy" ? `policy${r.rule_id ? ` ${r.rule_id}` : ""}${r.rule ? ` (${r.rule})` : ""}`
		: r.via === "unproven" ? "unproven (approved before the trail began)"
		: r.via === "none" ? "none" : "unknown";
	return r.refused ? `refused at run time after ${base}` : base;
}
/** A status tag's tone for a record's outcome. */
const toneOf = (o) => (o === "done" ? "ok" : o === "failed" || o === "interrupted" ? "fail" : o === "denied" || o === "expired" || o === "gap" ? "warn" : "info");
/** A record's "what": its plan and verb, or the genesis / gap words. */
const whatOf = (r) => (r.plan ? `${r.plan} · ${r.verb ?? "?"}` : r.outcome === "genesis" ? "genesis · the trail begins" : r.outcome === "gap" ? "gap · a plan file was gone" : "—");

/** The verify block: OK with its counts (refused, unproven and gap called out above zero), or the failing seq and why. */
function verifyBlock(v) {
	if (!v || typeof v !== "object") return h("div", { id: "au-verify", class: "hint", text: "The broker did not verify the chain for this view." });
	if (!v.ok) {
		// Final review I2b: which kind failed. "approval": the chain itself holds, some approvals cannot be proven (counted, the
		// first seqs listed); "integrity": the chain is broken at that seq. A broker without `kind` is shown as before.
		const af = v.approval_failures && typeof v.approval_failures === "object" ? v.approval_failures : null;
		const seqs = af && Array.isArray(af.seqs) && af.seqs.length ? ` (seq ${af.seqs.join(", ")}${Number(af.count) > af.seqs.length ? ", …" : ""})` : "";
		const verdict = v.kind === "approval" ? "approvals not proven" : v.kind === "integrity" ? "chain broken" : "does not verify";
		const text = v.kind === "approval"
			? `${Number(af?.count) || 1} approval${Number(af?.count) === 1 || !af ? "" : "s"} cannot be proven${seqs}; the first: ${v.why}. The chain itself (hashes, signatures, anchors) holds.`
			: `${v.seq >= 0 ? `seq ${v.seq}` : "before the first record"}: ${v.why}${v.kind === "integrity" && af && Number(af.count) > 0 ? `. Also ${af.count} approval${Number(af.count) === 1 ? "" : "s"} not proven before it${seqs}.` : ""}`;
		return h("div", { id: "au-verify", class: "callout error", "data-kind": v.kind ?? "" }, h("span", { class: "label au-verdict", text: verdict }),
			h("div", { text }));
	}
	const c = v.counts ?? {};
	const extra = [["refused", "refused at run time"], ["unproven", "unproven"], ["gap", "gap"]].filter(([k]) => Number(c[k]) > 0).map(([k, w]) => `${c[k]} ${w}`);
	// A plain block with a status word (not a tinted callout: its muted labels would fall under 4.5:1 in the light theme).
	return h("div", { id: "au-verify", class: "au-verify" },
		h("div", {}, h("span", { class: `status ${extra.length ? "warn" : "ok"} au-verdict`, text: "verifies" }),
			h("span", { class: "au-verify-text", text: ` every hash, prev and broker signature, every owner passkey approval and ${v.anchors} LOG.md anchor${v.anchors === 1 ? "" : "s"} checked${extra.length ? `. Look at: ${extra.join(", ")}.` : "."}` })),
		h("div", { class: "au-counts" }, ["records", "passkey", "policy", "none", "refused", "unproven", "genesis", "gap", "late"].map((k) =>
			h("span", { class: `au-count${["refused", "unproven", "gap"].includes(k) && Number(c[k]) > 0 ? " au-flag" : ""}`, "data-k": k },
				h("span", { class: "label muted", text: k }), h("span", { class: "num", text: String(c[k] ?? 0) })))));
}

/** The whole tab. `a`: the console's view (or null when the read failed; an older agent answers 404). */
export function auditBlock(a) {
	const label = h("div", { class: "section-label", text: "audit trail" });
	if (!a || typeof a !== "object") return h("div", { id: "audit" }, label, h("div", { class: "hint", text: "The audit view is not available from the agent yet." }));
	if (a.error === true) return h("div", { id: "audit" }, label, h("div", { class: "hint err", text: "The audit trail is not available now: the broker could not give it." }));
	const state = !a.key ? ["NO AUDIT KEY", "fail"] : a.appending ? ["appending", "ok"] : ["NOT appending", "fail"];
	const meta = h("div", { class: "rp-meta au-meta" },
		h("span", { class: "label muted", text: "head" }), h("span", { id: "au-head", class: "mono", text: a.head ? `seq ${a.head.seq} · ${a.head.hash}` : "no records yet" }),
		h("span", { class: "label muted", text: "records" }), h("span", { id: "au-count", class: "mono num", text: String(a.count ?? "?") }),
		h("span", { class: "label muted", text: "state" }), h("span", {}, h("span", { id: "au-state", class: `status ${state[1]}`, text: state[0] }), a.note ? h("span", { class: "hint au-note", text: ` ${a.note}` }) : null),
		h("span", { class: "label muted", text: "approve at" }), h("span", {}, h("a", { id: "au-approve", class: "mono", href: BROKER_APPROVE, target: "_blank", rel: "noopener noreferrer", text: "localhost:8471/approve/" })));
	const notes = [...(Array.isArray(a.notes) ? a.notes : []).map((n) => h("div", { class: "hint au-note", text: n })),
		...(a.torn ? [h("div", { id: "au-torn", class: "callout error" }, h("span", { class: "label", text: "chain file damaged" }), h("div", { text: a.torn }))] : [])];
	const rows = Array.isArray(a.records) ? a.records : [];
	const table = rows.length ? h("table", { class: "table au-table" },
		h("thead", {}, h("tr", {}, h("th", { class: "n", text: "seq" }), h("th", { text: "at" }), h("th", { text: "plan" }), h("th", { text: "outcome" }), h("th", { text: "approved" }), h("th", { text: "digest" }))),
		h("tbody", {}, rows.map((r) => h("tr", { class: `au-row${r.refused ? " au-refused" : ""}${r.via === "unproven" ? " au-unproven" : ""}`, "data-seq": String(r.seq) },
			h("td", { class: "n mono", text: String(r.seq) }),
			h("td", { class: "mono", text: fmtDate(r.at) }),
			h("td", {}, h("div", { class: "mono", text: whatOf(r) }), r.summary ? h("div", { class: "hint au-summary", text: r.summary }) : null,
				r.final_line ? h("div", { class: "hint mono au-final", text: r.final_line }) : null),
			h("td", {}, h("span", { class: `status ${toneOf(r.outcome)}`, text: `${r.outcome}${r.exit !== null && r.exit !== undefined ? ` · exit ${r.exit}` : ""}${r.late ? " · late" : ""}` })),
			h("td", { class: `mono au-how${r.refused || r.via === "unproven" || r.via === "unknown" ? " au-flag" : ""}`, text: howOf(r) }),
			h("td", { class: "mono", text: r.digest ?? "—" }))))) : h("div", { class: "hint", text: "No records yet." });
	return h("div", { id: "audit" }, label, meta, ...notes,
		h("div", { class: "section-label", text: "broker's check of the whole chain" }), verifyBlock(a.verify),
		h("div", { class: "section-label", text: `last records · newest first · ${rows.length}` }), table,
		h("div", { class: "hint", text: "Read only. Verify the chain on the Mac from the files with: node agent/cli.ts audit verify" }));
}

export async function renderAudit() {
	let a = null;
	try { a = await view("audit", "?verify=1"); } catch (e) { a = e?.status === 404 ? null : { error: true }; }
	$("#tab-audit").replaceChildren(auditBlock(a));
}
