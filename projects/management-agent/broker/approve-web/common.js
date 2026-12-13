// common.js: shared helpers of the broker's approval page and passkey page (roadmap 3.2, Task 3).
//
// Served by the broker itself from a fixed file list at http://localhost:8471/approve/…, without any token. Everything the
// broker sends is put on the page with textContent (never as markup): plan summaries and arguments can name VMs and quote
// text another agent wrote. The base64url helpers and the WebAuthn option conversion are the console's (agent/web/
// passkeys.js, approvals.js), copied so this page loads nothing from the agent.

/** One element: tag, class, text (textContent only), children. */
export function el(tag, cls, text, ...kids) {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text !== undefined && text !== null) e.textContent = String(text);
	for (const k of kids.flat()) if (k) e.append(k);
	return e;
}
export const $ = (s) => document.querySelector(s);

/** Control and bidi characters in a broker string made VISIBLE as escapes ("\u202e"), so an argument or a memory draft cannot
 *  reorder or hide text on the screen the owner reads before Touch ID: every C0 control but tab (and, with `keepNewlines`, line
 *  feed: a draft's cause and fix are multi-line), DEL, the C1 controls, the marks U+200E/U+200F, the embeddings and overrides
 *  U+202A-U+202E and the isolates U+2066-U+2069. (Moved here from approve.js in roadmap 3.3 Task 3.) */
export const visible = (t, keepNewlines = false) => String(t).replace(keepNewlines
	? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
	: /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
	(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
export const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Broker options (base64url strings) for navigator.credentials.get(), as ArrayBuffers. */
export function getOptions(o) {
	return { ...o.publicKey, challenge: b64uToBuf(o.publicKey.challenge), allowCredentials: (o.publicKey.allowCredentials ?? []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
}
/** Run navigator.credentials.get() (Touch ID) for broker options and flatten the answer for the broker. */
export async function assertWith(options) {
	const cred = await navigator.credentials.get({ publicKey: getOptions(options) });
	return { id: cred.id, clientDataJSON: bufToB64u(cred.response.clientDataJSON), authenticatorData: bufToB64u(cred.response.authenticatorData), signature: bufToB64u(cred.response.signature) };
}

/** The broker's JSON routes on this same origin. A POST is a same-origin fetch, so the browser itself sends the Origin and
 *  Sec-Fetch-Site headers the broker requires. Throws the broker's own error text on anything but 2xx. */
export async function api(path, body) {
	const r = await fetch(path, { method: body === undefined ? "GET" : "POST", credentials: "omit", cache: "no-store",
		headers: body !== undefined ? { "content-type": "application/json" } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
	const j = await r.json().catch(() => ({}));
	if (!r.ok) { const e = new Error(j.error ?? `HTTP ${r.status}`); e.status = r.status; throw e; }
	return j;
}

/** Local date and time, 24-hour: "2026-12-13 15:42". */
export function fmtTime(iso) {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso ?? "");
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** Time left until `iso`, in words ("12 min 5 s"); "expired" once past. */
export function left(iso) {
	const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
	if (!(s > 0)) return "expired";
	return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

/** A broker answer or a refusal, as a callout (kind: ok, error, warn, note). */
export function callout(kind, label, text) {
	return el("div", `callout ${kind}`, undefined, el("span", "label", label), el("div", "", text));
}

/** Light or dark: ?theme=light|dark, else the stored choice, else the system's. The toggle stores the choice. */
export function initTheme() {
	const q = new URLSearchParams(location.search).get("theme");
	let stored = null;
	try { stored = localStorage.getItem("approve-theme"); } catch { /* storage off: system theme */ }
	const sys = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
	const theme = q === "light" || q === "dark" ? q : stored === "light" || stored === "dark" ? stored : sys;
	document.documentElement.dataset.theme = theme;
	const btn = $("#theme");
	if (btn) btn.addEventListener("click", () => {
		const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
		document.documentElement.dataset.theme = next;
		try { localStorage.setItem("approve-theme", next); } catch { /* not kept */ }
	});
}

/** The footer: the audit chain's head (seq and first 16 hex), how many records, and the broker's last verify (at most every
 *  10 minutes, the broker's cache). */
export function renderAudit(a) {
	const box = $("#audit");
	if (!box) return;
	if (!a || a.available !== true) { box.replaceChildren(el("span", "label", "| audit"), el("span", "label", a?.note ?? "no audit trail yet")); return; }
	const head = a.head ? `seq ${a.head.seq} · ${a.head.hash16}` : "no records";
	const v = a.verify ?? {};
	// ok null: nothing to verify yet (an empty chain, e.g. before the audit key exists): neutral, never "broken".
	// Approval follow-up F1: the approval kinds in fixed words (the same as the console's, src/audit-view.ts); only for them are
	// the hash links, broker signatures and anchors intact. "approval" is the broker of the final review (no split).
	const n = (k) => `${k} approval${k === 1 ? "" : "s"}`;
	const first = v.seq !== null && v.seq !== undefined ? `, first at seq ${v.seq}` : "";
	const approvalKind = v.kind === "proof-failed" || v.kind === "key-missing" || v.kind === "approval";
	const tags = [];
	if (v.ok === false && approvalKind) {
		const pf = Number.isInteger(v.proof_failed) ? v.proof_failed : v.kind === "proof-failed" ? (Number.isInteger(v.failed) ? v.failed : 1) : 0;
		const km = Number.isInteger(v.key_missing) ? v.key_missing : v.kind === "key-missing" ? (Number.isInteger(v.failed) ? v.failed : 1) : 0;
		if (pf) tags.push(el("span", "tag bad", `${n(pf)} NOT proven: looks like a rewrite by someone holding the broker's audit key${v.kind === "proof-failed" ? first : ""}`));
		if (km) tags.push(el("span", "tag bad", `${n(km)} cannot be checked: signed by a passkey that is no longer registered or retired${v.kind === "key-missing" ? first : ""}`));
		if (!pf && !km) tags.push(el("span", "tag bad", `${Number.isInteger(v.failed) ? n(v.failed) : "some approvals"} cannot be proven (a passkey no longer registered or retired, or a rewrite by someone holding the broker's audit key)${first}`));
		tags.push(el("span", "label", "hash links, broker signatures and anchors are intact"));
	} else tags.push(v.ok === true ? el("span", "tag ok", "chain verified") : v.ok === null ? el("span", "tag", String(v.why ?? "nothing recorded yet"))
		: el("span", "tag bad", `chain broken${v.seq !== null && v.seq !== undefined ? ` at seq ${v.seq}` : ""}`));
	// F3: approvals resting on retired passkeys, and a retired passkey file the broker could not read.
	if (v.ok === true && Number.isInteger(v.retired) && v.retired > 0) tags.push(el("span", "label", `${n(v.retired)} on retired passkeys`));
	if (v.retired_error) tags.push(el("span", "tag bad", `retired passkey file unreadable: ${String(v.retired_error)}`));
	box.replaceChildren(el("span", "label", "| audit"), el("span", "label nocase", `head ${head}`), el("span", "label", `${a.count} records`), ...tags,
		...(v.ok === false ? [el("span", "label", String(v.why ?? ""))] : []), ...(v.at ? [el("span", "label muted", `checked ${fmtTime(v.at)}`)] : []),
		...(a.note ? [el("span", "label nocase", a.note)] : []));
}
