// passkeys.js: the broker's passkey page (roadmap 3.2, Task 3): list, register and test the passkeys that approve agent actions.
//
// The broker issues every challenge (POST /ceremony/passkeys/register-options, test-options), checks every answer and keeps
// the store; this page only converts between base64url and ArrayBuffers and calls navigator.credentials, with user
// verification required (Touch ID or the device PIN) every time. The first passkey is registered only while the broker runs
// with PASSKEY_FIRST_USE=1 (the owner's switch; otherwise the broker answers 409 naming it, shown as the result); a later one
// needs a signature from a registered passkey first (the broker's register-extra options, signed before create()).
import { $, api, assertWith, b64uToBuf, bufToB64u, callout, el, fmtTime, initTheme, renderAudit } from "/approve/common.js";

const show = (kind, label, text) => $("#result").replaceChildren(callout(kind, label, text));

async function refresh() {
	const p = await api("/ceremony/passkeys");
	renderAudit(p.audit);
	const none = !p.credentials?.length;
	$("#tofu").hidden = !none;
	if (none) $("#tofu").replaceChildren(callout("warn", "first use", "No passkey is registered yet. The first one registered becomes the trust anchor: after it, a new passkey can only be added by signing with an existing one. The broker registers the first one only while it runs with PASSKEY_FIRST_USE=1 in its environment: set it, restart the broker, register yours here on this Mac, then remove it."));
	$("#test").disabled = none;
	if (none) { $("#list").replaceChildren(el("span", "label muted", "none yet")); return; }
	$("#list").replaceChildren(el("dl", "rows", undefined, p.credentials.map((c) => el("div", "meta-row", undefined,
		el("dt", "", c.label), el("dd", "", `${c.fingerprint} · ${c.alg} · ${fmtTime(c.created)} · ${c.id}`)))));
}

$("#register").addEventListener("click", async () => {
	try {
		if (!window.PublicKeyCredential) throw new Error("this browser has no WebAuthn: use Safari or Chrome on this Mac");
		const o = await api("/ceremony/passkeys/register-options", {});
		// With a passkey already registered, the broker first wants a signature from it (trust on first use).
		const existing_assertion = o.existing_assertion_required ? await assertWith(o.existing) : undefined;
		const pk = o.publicKey;
		const cred = await navigator.credentials.create({ publicKey: { ...pk, challenge: b64uToBuf(pk.challenge), user: { ...pk.user, id: b64uToBuf(pk.user.id) },
			excludeCredentials: (pk.excludeCredentials ?? []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) } });
		const res = cred.response;
		if (typeof res.getPublicKey !== "function" || typeof res.getAuthenticatorData !== "function") throw new Error("this browser cannot export the public key (getPublicKey); use current Safari or Chrome");
		const out = await api("/ceremony/passkeys/register", { id: cred.id, clientDataJSON: bufToB64u(res.clientDataJSON), authenticatorData: bufToB64u(res.getAuthenticatorData()),
			publicKey: bufToB64u(res.getPublicKey()), publicKeyAlgorithm: res.getPublicKeyAlgorithm(), label: $("#label").value, existing_assertion });
		show("ok", "registered", `Registered "${out.label}", fingerprint ${out.fingerprint}. ${out.registered} passkey(s) registered now.`);
		await refresh();
	} catch (e) { show("error", "refused", `Not registered: ${e.name === "NotAllowedError" ? "Touch ID was cancelled or timed out" : e.message}`); }
});
$("#test").addEventListener("click", async () => {
	try {
		const out = await api("/ceremony/passkeys/test", await assertWith(await api("/ceremony/passkeys/test-options", {})));
		show("ok", "works", `Touch ID works: the broker verified a signature from "${out.label}" (${out.fingerprint}).`);
	} catch (e) { show("error", "refused", `Test failed: ${e.name}: ${e.message}`); }
});

initTheme();
document.addEventListener("keydown", (ev) => {
	if (ev.metaKey || ev.ctrlKey || ev.altKey || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? "")) return;
	if (ev.key === "t") $("#theme")?.click();
	if (ev.key === "a") location.href = "/approve/";
});
refresh().catch((e) => show("error", "error", e.message));
