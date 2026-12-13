// ceremony-page-test.mjs: DEV ONLY. The broker's approval page (roadmap 3.2, Task 3) in headless Chrome over the DevTools
// protocol (Node's built-in WebSocket speaks CDP; the same construction as agent/web-dev/ui-test.mjs).
//
//   node projects/management-agent/broker/ceremony-page-test.mjs [screenshot-dir]
//
// It never touches the live broker: it serves the REAL ceremony.ts handler (the real static file list, headers, CSP, Host,
// Origin and Sec-Fetch-Site checks) on a random loopback port, over a SCRATCH plan store (fake VMs, no scripts) and a SCRATCH
// passkey store in a temporary folder. The page is opened at http://localhost:<port>/, so the ceremony runs at that origin
// (the handler is told so); WebAuthn uses Chrome's VIRTUAL authenticator (CDP WebAuthn domain: a software key with user
// verification), never a real passkey. It registers a passkey on the passkey page, tests it, approves one plan, denies
// another, and has the page refuse a plan whose content changed after it was drawn; it fails on any exception, console error
// or CSP report, and writes light and dark screenshots (list, one plan, passkeys, a refusal) to the folder given.
// Exit code = number of failures.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCeremony, isCeremonyPath } from "./ceremony.ts";
import { createPlans } from "./plans.ts";
import { createWebAuthn } from "./webauthn.ts";

const SHOTS = process.argv[2] ?? join(tmpdir(), "ceremony-page-shots");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = "") => { if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`); };
mkdirSync(SHOTS, { recursive: true });

// ---- the scratch broker side -------------------------------------------------------------------------------------------
class VerbError extends Error { constructor(status, message) { super(message); this.status = status; } }
const dir = mkdtempSync(join(tmpdir(), "ceremony-page-test-"));
const fakeVms = [
	{ name: "lab-web-01", uuid: "u-web01", power_state: "Running", ip: "192.0.2.31", tags: [], distro: "rocky" },
	{ name: "lab-db-01", uuid: "u-db01", power_state: "Running", ip: "192.0.2.32", tags: [], distro: "debian" },
	{ name: "lab-off-01", uuid: "u-off01", power_state: "Halted", ip: null, tags: [], distro: "rocky" },
];
const server = createServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const ORIGIN = `http://localhost:${port}`;
// Roadmap 3.2 stage 2: a passkey store has ONE live origin; this scratch one is bound to the page's (never the broker's own).
const wa = createWebAuthn(join(dir, "passkeys.json"), { origin: ORIGIN });
const pp = createPlans({
	stateDir: dir, scripts: join(dir, "scripts"), env: { PATH: "/usr/bin:/bin" },
	vms: async () => fakeVms, vmByName: async (n) => { const v = fakeVms.find((x) => x.name === n); if (!v) throw new VerbError(404, `no VM called ${n}`); return v; },
	xoPost: async () => "ok", invalidate: () => {}, lockAcquire: () => ({ ok: true }), lockRelease: () => true, lockSetPid: () => true, lockHeld: () => null,
	verifyApproval: (a, purpose, origin = ORIGIN) => ({ ...wa.verifyAssertion(a, purpose, origin), origin }),
	approvalOptions: (purpose, origin = ORIGIN) => wa.assertionOptions(purpose, origin),
	logmd: async () => {}, note: () => {}, scrub: (x) => x, VerbError, pollMs: 0, quietOff: true, sandboxes: async () => [], site: { lanPrefix: "192.0.2", reserved: ["192.0.2.1"] },
});
let verifies = 0;
const cer = createCeremony({
	plans: () => pp, wa: () => wa,
	audit: () => ({ status: () => ({ head: { seq: 41, hash: "3f9c1e07b2d45a6e8c0f1b2a3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6a" }, count: 42, off: null }), verify: () => { verifies++; return { ok: true }; } }),
	respond: (res, status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); },
	readBody: (req) => new Promise((resolve, reject) => { let s = ""; req.on("data", (c) => { s += c; }); req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new VerbError(400, "body is not JSON")); } }); }),
	logmd: async () => {}, host: `localhost:${port}`, origin: ORIGIN, VerbError,
	// Stage 2 (Task 5): first use is refused on the page unless the broker's environment holds PASSKEY_FIRST_USE=1. This check
	// gives the handler its own environment and sets the switch only to register the virtual authenticator's key, after the
	// page has shown the refusal: the real gate, not the dev override.
	env: () => pageEnv,
});
let pageEnv = {};
const seen = []; // [method path status host origin sec-fetch-site] for the POSTs, to prove the browser sent what the broker requires
server.on("request", async (req, res) => {
	const url = new URL(req.url ?? "/", "http://broker");
	if (!isCeremonyPath(url.pathname)) { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"missing or wrong bearer token"}'); return; }
	const st = await cer.handle(req, res, url);
	if (req.method === "POST") seen.push({ path: url.pathname, st, host: req.headers.host, origin: req.headers.origin, sfs: req.headers["sec-fetch-site"] });
});
const a = await pp.create({ verb: "snapshot_create", args: { vm: "lab-web-01", name: "before the kernel update" }, key: "page-a" });
const b = await pp.create({ verb: "vm_clean_reboot", args: { name: "lab-db-01" }, key: "page-b" });
const c = await pp.create({ verb: "vm_start", args: { name: "lab-off-01" }, key: "page-c" });
// Fix round 1: a host plan (the quiet-hours `starts` hint) and a plan whose argument hides a right-to-left override, both
// hand-written (create() for these verbs needs the host's gates).
const iso = (ms) => new Date(ms).toISOString();
const hand = (id, verb, resolved, summary) => writeFileSync(join(dir, "plans", `${id}.json`), JSON.stringify({ id, key: id, verb, args: resolved, resolved, summary,
	created: iso(Date.now() - 60_000), expires: iso(Date.now() + 3_600_000), status: "pending" }));
hand("p-pagehostplan01", "host_maintenance", { action: "reboot" }, "Reboot the host (all guests go down)");
hand("p-pagebidiplan01", "snapshot_create", { vm: "lab-web-01", uuid: "u-web01", snapshot: "safe\u202Eexe.txt" }, "Snapshot lab-web-01 as \"safe\u202Eexe.txt\"");
// Task 5 (deferred Task 3 minors): a plan with NO summary, and an unknown verb whose own text carries a bidi override (the
// verb is shown as itself when it has no words): neither "undefined" nor an applied override may reach the screen.
hand("p-pagenosumm0001", "x_\u202Eunknown", { vm: "lab-web-01", uuid: "u-web01" }, undefined);

// ---- Chrome over CDP -----------------------------------------------------------------------------------------------------
const udd = mkdtempSync(join(tmpdir(), "ceremony-page-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", `--user-data-dir=${udd}`, "--window-size=1280,1000", "about:blank"], { stdio: "ignore" });
let cdpPort = null;
for (let i = 0; i < 100 && !cdpPort; i++) { await wait(100); const f = join(udd, "DevToolsActivePort"); if (existsSync(f)) cdpPort = Number(readFileSync(f, "utf8").split("\n")[0]); }
if (!cdpPort) throw new Error("Chrome did not start");
const target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0; const pending = new Map(); const problems = [];
ws.addEventListener("message", (m) => {
	const msg = JSON.parse(m.data);
	if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
	if (msg.method === "Runtime.exceptionThrown") problems.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`.slice(0, 300));
	if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`console.error: ${msg.params.args.map((x) => x.value ?? x.description).join(" ")}`.slice(0, 300));
	if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") problems.push(`log: ${msg.params.entry.text} ${msg.params.entry.url ?? ""}`.slice(0, 300));
});
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${r.result.exceptionDetails.exception?.description}`); return r.result?.result?.value; };
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
await send("WebAuthn.enable", { enableUI: false });
const va = await send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
check("a virtual authenticator (software, user-verifying) is attached", typeof va.result?.authenticatorId === "string", JSON.stringify(va.error ?? ""));
let nav = 0;
async function go(path, theme, settle = 900) { await send("Page.navigate", { url: `${ORIGIN}${path}?theme=${theme}&n=${++nav}` }); await wait(settle); }
async function shot(name) { const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64")); }
const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`);
const click = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)})?.click(), true)`);

try {
	// The passkey page before any passkey: the trust-on-first-use warning.
	for (const theme of ["light", "dark"]) { await go("/approve/passkeys", theme); await shot(`passkeys-none-${theme}`); }
	check("passkeys page: none registered shows the first-use warning and 'none yet'", !(await ev(`document.querySelector("#tofu").hidden`)) && (await text("#list")) === "none yet");
	const csp = await ev(`fetch(location.href).then((r) => r.headers.get("content-security-policy") + " | " + r.headers.get("x-frame-options") + " | " + r.headers.get("cache-control"))`);
	check("the page is served with its CSP, X-Frame-Options DENY and no-store", csp === "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none' | DENY | no-store", csp);
	check("the theme follows ?theme= (dark)", (await ev(`document.documentElement.dataset.theme`)) === "dark");
	await click("#register"); await wait(1500);
	check("passkeys page: the FIRST passkey is refused on the broker page and the page shows why (fix round 1)",
		wa.count() === 0 && /PASSKEY_FIRST_USE=1/.test(await text("#result") ?? "") && !/console/.test(await text("#result") ?? ""), await text("#result"));
	await shot("passkeys-first-refused-dark");
	pageEnv = { PASSKEY_FIRST_USE: "1" };
	await click("#register"); await wait(1500);
	pageEnv = {};
	check("passkeys page: with PASSKEY_FIRST_USE=1 register runs navigator.credentials.create and the broker stores the first passkey", wa.count() === 1 && /Registered/.test(await text("#result") ?? ""), await text("#result"));
	await click("#test"); await wait(1200);
	check("passkeys page: test Touch ID verifies at the broker", /Touch ID works/.test(await text("#result") ?? ""), await text("#result"));
	for (const theme of ["light", "dark"]) { await go("/approve/passkeys", theme); await shot(`passkeys-${theme}`); }
	check("passkeys page: the registered passkey is listed", (await ev(`document.querySelectorAll("#list .meta-row").length`)) === 1);

	// The list of waiting plans.
	for (const theme of ["light", "dark"]) { await go("/approve/", theme); await shot(`list-${theme}`); }
	check("list view: one entry per waiting plan, each linking to its page, with the first 8 hex of its digest",
		(await ev(`[...document.querySelectorAll(".plans a")].map((x) => x.getAttribute("href")).sort().join()`)) === [a.id, b.id, c.id, "p-pagehostplan01", "p-pagebidiplan01", "p-pagenosumm0001"].map((id) => `/approve/${id}`).sort().join()
		&& (await ev(`[...document.querySelectorAll(".plans .hex")].every((x) => /^[0-9a-f]{8}$/.test(x.textContent))`)) === true);
	{
		const item = `document.querySelector('.plans a[href="/approve/p-pagenosumm0001"]')`;
		check("list view (Task 5): a plan with no summary shows an empty summary, never 'undefined'; an unknown verb's bidi override is a visible escape",
			(await ev(`${item}.querySelector(".summary").textContent`)) === "" && (await ev(`${item}.querySelector(".what").textContent`)) === "x_\\u202eunknown"
			&& !(await ev(`document.body.textContent.includes("undefined") || document.body.textContent.includes("\u202e")`)), await ev(`${item}.textContent`));
	}
	check("footer: the audit head (seq and 16 hex) and the verify result", /head seq 41 · 3f9c1e07b2d45a6e/.test(await text("#audit") ?? "") && /chain verified/.test(await text("#audit") ?? ""), await text("#audit"));

	// One plan: full digest, 8 hex large, labelled rows.
	for (const theme of ["light", "dark"]) { await go(`/approve/${a.id}`, theme); await shot(`plan-${theme}`); }
	const dig = pp.get(a.id).digest;
	check("plan view: the action in words, the summary, the FULL digest and its first 8 hex large",
		(await text("h1")) === "snapshot" && (await text(".lede")) === a.summary && (await text(".digest .short")) === dig.slice(0, 8) && (await text(".digest .full")).replace(/ /g, "") === dig);
	check("plan view: every resolved argument is a labelled row", (await ev(`[...document.querySelectorAll(".meta-row dt")].map((x) => x.textContent).join()`)).includes(Object.keys(a.resolved).join()));
	await click(".btn.accent"); await wait(1500);
	const fileA = JSON.parse(readFileSync(join(dir, "plans", `${a.id}.json`), "utf8"));
	check("plan view: approve runs Touch ID (virtual authenticator) and the broker approves, keeping the assertion with this page's origin",
		fileA.status === "approved" && fileA.decision?.assertion?.origin === ORIGIN && fileA.decision.assertion.purpose === `approve:${a.id}:${dig}`, `${fileA.status} ${fileA.decision?.assertion?.origin}`);
	check("plan view: the broker's answer is shown", /recorded your approval of content/.test(await text("[role=status]") ?? ""), await text("[role=status]"));
	const posts = seen.filter((s) => s.path.endsWith("/approve") || s.path.endsWith("/options"));
	check("the browser sent Origin and Sec-Fetch-Site: same-origin on every POST, and the broker accepted them",
		posts.length >= 2 && posts.every((s) => s.origin === ORIGIN && s.sfs === "same-origin" && s.st === 200), JSON.stringify(posts.slice(-2)));

	// A refusal: the plan changes after the page was drawn; approve stops before Touch ID.
	for (const theme of ["light", "dark"]) {
		await go(`/approve/${b.id}`, theme);
		const fb = join(dir, "plans", `${b.id}.json`);
		const j = JSON.parse(readFileSync(fb, "utf8")); const keep = j.summary; j.summary = `${keep} (edited after the page was drawn)`; writeFileSync(fb, JSON.stringify(j));
		await click(".btn.accent"); await wait(900);
		await shot(`refusal-${theme}`);
		check(`refusal (${theme}): a plan changed after the page was drawn is not approved and the page says so`,
			JSON.parse(readFileSync(fb, "utf8")).status === "pending" && /changed since this page was drawn/.test(await text("[role=status]") ?? ""), await text("[role=status]"));
		j.summary = keep; writeFileSync(fb, JSON.stringify(j));
	}
	// Fix round 1: the quiet-hours hint row on a host plan, and a hidden bidi override shown as an escape.
	await go("/approve/p-pagehostplan01", "dark");
	check("plan view: a host plan shows the plan store's `starts` hint as a labelled row",
		/quiet hours/.test(await ev(`[...document.querySelectorAll(".meta-row")].find((r) => r.querySelector("dt").textContent === "starts")?.querySelector("dd").textContent ?? ""`) ?? ""));
	await go("/approve/p-pagebidiplan01", "light");
	await shot("plan-bidi-light");
	const bidiRow = await ev(`[...document.querySelectorAll(".meta-row")].find((r) => r.querySelector("dt").textContent === "snapshot")?.querySelector("dd").textContent ?? ""`);
	check("plan view: a right-to-left override in an argument or the summary is shown as a visible escape, never applied",
		bidiRow === "safe\\u202eexe.txt" && (await text(".lede")).includes("\\u202e") && !(await ev(`document.body.textContent.includes("\u202e")`)), bidiRow);
	// Task 5: the page of the plan with no summary and the unknown verb: an empty lede, the heading (and the title) escaped.
	await go("/approve/p-pagenosumm0001", "dark");
	check("plan view (Task 5): no summary gives an empty lede, never 'undefined'; the heading shows an unknown verb's bidi override as an escape",
		(await text(".lede")) === "" && (await text("h1")) === "x_\\u202eunknown" && !(await ev(`document.title.includes("\u202e")`))
		&& !(await ev(`document.body.textContent.includes("undefined") || document.body.textContent.includes("\u202e")`)), `${await text("h1")} | ${await text(".lede")}`);
	// Final review I3: an approved plan (a, approved above) has no deny or withdraw button on this page; it points to the console.
	await go(`/approve/${a.id}`, "light");
	check("plan view (I3): an approved plan offers no withdraw here (no button) and names the console's approval card",
		(await ev(`document.querySelectorAll("#view .btn").length`)) === 0 && /console's approval card/.test(await text("#view") ?? ""), await text("#view"));
	// Deny.
	await go(`/approve/${c.id}`, "dark");
	await click(".btn.danger"); await wait(900);
	check("plan view: deny needs no Touch ID and the broker records it", pp.get(c.id).status === "denied" && /Denied/.test(await text("[role=status]") ?? ""));
	// An unknown plan page.
	await go("/approve/p-nosuchplan000", "dark");
	check("an unknown plan's page says so", (await text("h1")) === "Plan not found.");
	check("the audit verify ran at most once for all these page loads (10-minute cache)", verifies === 1, String(verifies));
	// Approval follow-up F1/F3: the footer's words for the approval kinds, drawn by the page's own common.js renderAudit in the
	// real page (its CSP on): proof-failed apart from key-missing, "intact" only for them, never for a broken chain; retired.
	const foot = (v) => ev(`import("/approve/common.js").then((m) => { m.renderAudit(${JSON.stringify({ available: true, head: { seq: 41, hash16: "3f9c1e07b2d45a6e" }, count: 42, verify: v })}); return document.querySelector("#audit").textContent; })`);
	const fPf = await foot({ ok: false, kind: "proof-failed", seq: 4, why: "w", failed: 3, proof_failed: 1, key_missing: 2 });
	const fKm = await foot({ ok: false, kind: "key-missing", seq: 1, why: "w", failed: 1, proof_failed: 0, key_missing: 1 });
	const fIt = await foot({ ok: false, kind: "integrity", seq: 5, why: "w", failed: 0 });
	const fRt = await foot({ ok: true, retired: 2, retired_error: "the retired passkey file is unreadable" });
	check("F1 footer: proof-failed says NOT proven (a rewrite by the audit key's holder) and the key-missing count apart; links intact",
		/1 approval NOT proven: looks like a rewrite by someone holding the broker's audit key, first at seq 4/.test(fPf) && /2 approvals cannot be checked: signed by a passkey that is no longer registered or retired/.test(fPf)
		&& /hash links, broker signatures and anchors are intact/.test(fPf), fPf);
	check("F1 footer: key-missing alone never says NOT proven; a broken chain never says intact",
		/1 approval cannot be checked/.test(fKm) && !/NOT proven/.test(fKm) && /chain broken at seq 5/.test(fIt) && !/intact/.test(fIt), `${fKm} | ${fIt}`);
	check("F3 footer: approvals on retired passkeys and an unreadable retired file are named", /2 approvals on retired passkeys/.test(fRt) && /retired passkey file unreadable/.test(fRt), fRt);
	// The two refusals this check provokes on purpose are logged by Chrome as failed loads: the unknown plan's 404 and the
	// first-use 409 of register-options. Anything else fails.
	const expected = (p) => (/status of 404/.test(p) && /p-nosuchplan000/.test(p)) || (/status of 409/.test(p) && /\/ceremony\/passkeys\/register-options/.test(p));
	const real = problems.filter((p) => !expected(p));
	check("no exceptions, console errors or CSP reports on any page (the deliberate 404 and first-use 409 aside)", real.length === 0, real.join(" | "));
} finally {
	ws.close(); chrome.kill(); server.close();
	await wait(300);
	rmSync(udd, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
}
console.log(`${failures} failure(s); screenshots in ${SHOTS}`);
process.exit(failures);
