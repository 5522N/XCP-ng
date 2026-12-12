// passkeys.js: browser side of passkey registration and the Touch ID test (PHASE5.md).
// The broker issues the options (challenges), checks the responses and stores the credentials; this
// script converts between base64url and ArrayBuffers and calls navigator.credentials. It asks for user
// verification every time ("required"), so Touch ID (or the device PIN) is part of each ceremony.
// Dates go through core.js's fmtDate (the one Intersect date rule; core.js has no top-level side effects, so importing it
// here only brings the helpers).
import { fmtDate } from "./core.js";

const $ = (s) => document.querySelector(s);
const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function api(path, body) {
	const r = await fetch(path, { method: body === undefined ? "GET" : "POST", credentials: "same-origin",
		headers: { "x-requested-with": "vmh000-ui", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body) });
	if (r.status === 401) { location.href = "/"; throw new Error("signed out"); }
	const j = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
	return j;
}
function show(kind, text) {
	const box = document.createElement("div");
	box.className = `callout ${kind}`;
	const l = document.createElement("span"); l.className = "label"; l.textContent = kind === "ok" ? "done" : kind;
	const t = document.createElement("div"); t.textContent = text;
	box.append(l, t);
	$("#result").replaceChildren(box);
}

/** Turn broker options (base64url strings) into what navigator.credentials expects (ArrayBuffers). */
function getOptions(o) {
	return { ...o.publicKey, challenge: b64uToBuf(o.publicKey.challenge), allowCredentials: o.publicKey.allowCredentials.map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
}
async function assertWith(options) {
	const cred = await navigator.credentials.get({ publicKey: getOptions(options) });
	return { id: cred.id, clientDataJSON: bufToB64u(cred.response.clientDataJSON), authenticatorData: bufToB64u(cred.response.authenticatorData), signature: bufToB64u(cred.response.signature) };
}

async function refresh() {
	const p = await api("/api/passkeys");
	$("#tofu").hidden = p.credentials.length > 0;
	if (!p.credentials.length) { $("#list").replaceChildren(Object.assign(document.createElement("span"), { className: "hint", textContent: "none yet" })); return; }
	const dl = document.createElement("dl");
	for (const c of p.credentials) {
		const row = document.createElement("div"); row.className = "meta-row";
		const dt = document.createElement("dt"); dt.textContent = c.label;
		const dd = document.createElement("dd"); dd.textContent = `${c.fingerprint} · ${c.alg} · ${fmtDate(c.created)} · ${c.id}`;
		row.append(dt, dd); dl.append(row);
	}
	$("#list").replaceChildren(dl);
	$("#test").disabled = false;
}

$("#register").addEventListener("click", async () => {
	try {
		if (!window.PublicKeyCredential) throw new Error("this browser has no WebAuthn");
		const o = await api("/api/webauthn/register-options", {});
		// With a passkey already registered, the broker first wants a signature from it (trust on first use).
		const existing_assertion = o.existing_assertion_required ? await assertWith(o.existing) : undefined;
		const pk = o.publicKey;
		const cred = await navigator.credentials.create({ publicKey: { ...pk, challenge: b64uToBuf(pk.challenge), user: { ...pk.user, id: b64uToBuf(pk.user.id) },
			excludeCredentials: pk.excludeCredentials.map((c) => ({ ...c, id: b64uToBuf(c.id) })) } });
		const res = cred.response;
		if (typeof res.getPublicKey !== "function" || typeof res.getAuthenticatorData !== "function") throw new Error("this browser cannot export the public key (getPublicKey); use current Chrome or Safari");
		const out = await api("/api/webauthn/register", { id: cred.id, clientDataJSON: bufToB64u(res.clientDataJSON), authenticatorData: bufToB64u(res.getAuthenticatorData()),
			publicKey: bufToB64u(res.getPublicKey()), publicKeyAlgorithm: res.getPublicKeyAlgorithm(), label: $("#label").value, existing_assertion });
		show("ok", `Registered "${out.label}", fingerprint ${out.fingerprint}. ${out.registered} passkey(s) now registered.`);
		await refresh();
	} catch (e) { show("error", `Not registered: ${e.message}`); }
});
$("#test").addEventListener("click", async () => {
	try {
		const out = await api("/api/webauthn/test", await assertWith(await api("/api/webauthn/test-options", {})));
		show("ok", `Touch ID works: the broker verified a signature from "${out.label}" (${out.fingerprint}).`);
	} catch (e) {
		fetch("/api/ui/client-error", { method: "POST", headers: { "x-requested-with": "vmh000-ui", "content-type": "application/json" }, body: JSON.stringify({ what: "passkey test", name: e.name, message: e.message }) }).catch(() => {});
		show("error", `Test failed: ${e.name}: ${e.message}`);
	}
});
refresh().catch((e) => show("error", e.message));
