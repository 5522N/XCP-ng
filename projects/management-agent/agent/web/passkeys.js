// passkeys.js: the console's passkey page (PHASE5.md), read only since roadmap 3.2 stage 2.
// It lists the passkeys registered with the broker (GET /api/passkeys, relayed by the agent: labels, fingerprints, algorithm,
// dates and shortened ids; never a key). Registering, testing Touch ID and approving happen on the broker's own page
// (http://localhost:8471/approve/passkeys, linked from passkeys.html): this file runs no WebAuthn ceremony at all.
// Dates go through core.js's fmtDate (the one Intersect date rule; core.js has no top-level side effects, so importing it
// here only brings the helpers).
import { fmtDate, initMotion } from "./core.js";

const $ = (s) => document.querySelector(s);

// Theme (Atlas phase 1 Task 1): the page ships in atlas (passkeys.html); the console's stored choice (vmh-theme, a plain
// string) is applied when it is one of the three themes, so the page matches the console. Storage can throw (blocked site
// data): then the shipped atlas stays.
{ let t = null; try { t = localStorage.getItem("vmh-theme"); } catch {} if (["atlas", "light", "dark"].includes(t)) document.documentElement.dataset.theme = t; }
initMotion(); // the console's motion switch (vmh-motion) holds here too

/** GET one agent route; a signed-out session goes back to the sign-in page. */
async function api(path) {
	const r = await fetch(path, { credentials: "same-origin", headers: { "x-requested-with": "vmh000-ui" } });
	if (r.status === 401) { location.href = "/"; throw new Error("signed out"); }
	const j = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
	return j;
}

/** Draw the registered passkeys (every string as text), or "none yet" with where to register the first one. */
async function refresh() {
	const p = await api("/api/passkeys");
	if (!p.credentials?.length) { $("#list").replaceChildren(Object.assign(document.createElement("span"), { className: "hint", textContent: "none yet: register the first one on the broker's passkey page" })); return; }
	const dl = document.createElement("dl");
	for (const c of p.credentials) {
		const row = document.createElement("div"); row.className = "meta-row";
		const dt = document.createElement("dt"); dt.textContent = c.label;
		const dd = document.createElement("dd"); dd.textContent = `${c.fingerprint} · ${c.alg} · ${fmtDate(c.created)} · ${c.id}`;
		row.append(dt, dd); dl.append(row);
	}
	$("#list").replaceChildren(dl);
}
refresh().catch((e) => {
	const box = document.createElement("div"); box.className = "callout error";
	const l = document.createElement("span"); l.className = "label"; l.textContent = "error";
	const t = document.createElement("div"); t.textContent = e.message;
	box.append(l, t); $("#list").replaceChildren(box);
});
