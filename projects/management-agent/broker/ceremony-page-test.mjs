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
import { batchHash, createMemory } from "./memory.ts";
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
// Roadmap 3.3 Task 3: a SCRATCH memory store. Draft d1 is hand-written (the store's cleaner would remove U+202E and refuse 5,000
// characters), holding planted markup, a right-to-left override and a 5,000-character cause, plus evidence with the same; d2 is
// an ordinary draft filed through the store. The write is store-only (prepare + appendPrepared): broker.ts's memoryWrite and
// its audit record are proven by the broker self-test; this check is about the page.
const memDir = join(dir, "memory");
mkdirSync(memDir, { recursive: true, mode: 0o700 });
const PLANT = "<script>window.__pwned=1</script><img src=x onerror=\"window.__pwned=2\">";
const LONG = `${"long cause ".repeat(454)}endend`; // 5,000 characters, no line end
writeFileSync(join(memDir, "drafts.jsonl"), `${JSON.stringify({ id: "d1", kind: "entry", match: { duty: "health", pattern: "planted \u202Epattern" }, title: `${PLANT} safe\u202Eexe.txt`,
	cause: LONG, fix: "", plans: [], refs: [], at: new Date(Date.now() - 60_000).toISOString(), expires: new Date(Date.now() + 86_400_000).toISOString(), source: { conversation: "triage", submission: 7, by: "triage" }, status: "open",
	evidence: { alerts: [`${PLANT} alert \u202Ereversed`], plans: ["p-pageevidence01"] } })}\n`, { mode: 0o600 });
const mem = createMemory(memDir, { now: () => new Date(), scrub: (x) => x, planExists: () => false });
mem.addDraft({ match: { duty: "health", pattern: "disk filling on lab-db-01" }, title: "Disk fills when the log rotation stops", cause: "logrotate.timer was masked.", fix: "Unmask the timer.", plans: [], refs: [] }, { conversation: "explain-0123456789", by: "explain" });
// d2 is filed from an explanation (roadmap 3.6): the page must say so in text.
// Fix round 1 (review I1): an entry m1 (Claude Code's) and a supersede draft d3 of it: the page must show m1's text under "Replaces m1".
mem.append("entry", { match: { duty: "hardware", pattern: "controller temperature high" }, title: "Controller sensor reads hot after a firmware flash", cause: "The slot sensor reads 8 C higher for an hour.", fix: "Wait an hour.", plans: [], refs: [] }, { author: "claude-code" });
mem.addDraft({ match: { duty: "hardware", pattern: "controller temperature high" }, title: "Controller sensor reads hot after any reboot", cause: "Seen after reboots too.", fix: "Wait an hour.", plans: [], refs: [] }, { conversation: "triage", by: "triage" }, { kind: "supersede", target: "m1", reason: "seen after reboots too" });
const memWrites = [];
// RSI R1 Task 5: each card's TRIAL line (a fixed fake of trials.ts trialCard): d1 carries planted markup in its text (must stay
// inert), d2 hurts (marked), d3 helps. The dry-run prepare is the store's own (ruling T2d).
const TRIALS = {
	d1: { state: "tested", verdict: "helps", night: "2026-12-16", text: `helps · 3 cases · ${PLANT} · 2026.12.16`, warn: false, origin_unknown: false, earlier: [] },
	d2: { state: "tested", verdict: "hurts", night: "2026-12-16", text: "hurts · 3 cases · \u22120.40 [\u22120.70, \u22120.10] · 2026.12.16", warn: true, origin_unknown: false, earlier: [{ verdict: "hurts", night: "2026-12-15" }] },
	// RSI R1 Task 9: d3 also carries a variants line (separate evidence; "hurts" there must never mark the card or the batch sentence),
	// with planted markup that must stay text.
	d3: { state: "tested", verdict: "helps", night: "2026-12-16", text: "helps · 4 cases (1 sealed) · +0.35 [+0.10, +0.60] · sealed: too few · 2026.12.16", warn: false, origin_unknown: false, earlier: [],
		variants: `variants: hurts · 6 variants of 2 cases ${PLANT}` },
};
const memory = { openDrafts: () => mem.openDrafts(), getDraft: (id) => mem.getDraft(id), validate: (c) => mem.validate(c), setDraft: (id, st) => mem.setDraft(id, st), ownedDrafts: () => mem.ownedDraftIds(), current: () => mem.current(),
	prepare: (items) => mem.prepare(items), trialOf: (d) => TRIALS[d.id] ?? null,
	write: async (items, rec) => { const lines = mem.prepare(items); if (batchHash(lines) !== rec.content_hash) throw new VerbError(409, "content hash mismatch"); mem.appendPrepared(lines); memWrites.push(rec); return lines; } };
let verifies = 0;
const cer = createCeremony({
	memory: () => memory,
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

	// ---- roadmap 3.3 Task 3: the memory drafts page ----
	await go("/approve/", "dark");
	check("list view: the 'Memory drafts' section says how many drafts wait and links to the memory page",
		/3 memory drafts wait/.test(await text(".memory-note") ?? "") && (await ev(`document.querySelector('.memory-note a').getAttribute("href")`)) === "/approve/memory", await text(".memory-note"));
	for (const theme of ["light", "dark"]) { await go("/approve/memory", theme); await shot(`memory-${theme}`); }
	const sec1 = `document.querySelectorAll("section.draft")[0]`;
	check("memory page: the drafts in the broker's order (d1, d2), each with a checkbox, editable fields (textarea/input) and a dismiss button",
		(await ev(`[...document.querySelectorAll("section.draft .draft-id")].map((x) => x.textContent.split(" ")[0]).join()`)) === "d1,d2,d3"
		&& (await ev(`${sec1}.querySelectorAll("textarea").length`)) === 3 && (await ev(`${sec1}.querySelectorAll("input[type=text]").length`)) === 5 && (await ev(`${sec1}.querySelectorAll("input[type=checkbox]").length`)) === 1);
	const titleVal = await ev(`${sec1}.querySelector("textarea[name=title]").value`);
	const causeVal = await ev(`${sec1}.querySelector("textarea[name=cause]").value`);
	check("memory page: planted markup is inert text (the value holds '<script>' and '<img', no script ran, no element was made from it)",
		titleVal.includes("<script>window.__pwned=1</script>") && titleVal.includes("<img src=x") && (await ev(`window.__pwned === undefined`)) && (await ev(`document.querySelectorAll("img").length`)) === 0
		&& (await ev(`document.querySelectorAll("script").length`)) === 1, titleVal.slice(0, 120));
	check("memory page: a right-to-left override in a draft (title, pattern, evidence) is shown as a visible escape, never applied",
		titleVal.includes("safe\\u202eexe.txt") && (await ev(`${sec1}.querySelector("input[name=pattern]").value`)) === "planted \\u202epattern"
		&& !(await ev(`document.body.textContent.includes("\u202e") || [...document.querySelectorAll("textarea,input")].some((x) => x.value.includes("\u202e"))`)), titleVal.slice(-30));
	check("memory page: the 5,000-character cause is all there, in a textarea that wraps; nothing widens the page",
		causeVal.length === 5000 && (await ev(`getComputedStyle(${sec1}.querySelector("textarea[name=cause]")).whiteSpace`)) === "pre-wrap"
		&& (await ev(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)), String(causeVal.length));
	check("memory page (3.6): a draft filed from an explanation says 'from an explanation' (text), a triage draft still says 'from triage'",
		/^from an explanation · conversation explain-0123456789/.test(await ev(`document.querySelectorAll("section.draft")[1].querySelector(".draft-meta").textContent`))
		&& /^from triage · conversation triage/.test(await ev(`document.querySelectorAll("section.draft")[0].querySelector(".draft-meta").textContent`)), await ev(`document.querySelectorAll("section.draft")[1].querySelector(".draft-meta").textContent`));
	check("memory page (ruling): the evidence is shown as text under 'Backed by', with its plan ids, inert and escaped",
		/backed by/i.test(await ev(`${sec1}.textContent`)) && (await ev(`${sec1}.querySelector(".evidence li").textContent`)).includes("<script>") && (await ev(`${sec1}.querySelector(".evidence li").textContent`)).includes("\\u202ereversed")
		&& /p-pageevidence01/.test(await ev(`${sec1}.querySelector(".evidence-plans").textContent`)), await ev(`${sec1}.querySelector(".evidence li")?.textContent ?? ""`));
	// RSI R1 Task 5: the TRIAL line per card, as text, marked for hurts; the batch sentence only while a marked draft is ticked.
	const trialText = (i) => ev(`document.querySelectorAll("section.draft")[${i}].querySelector(".trial-line")?.textContent ?? ""`);
	check("memory page (R1 T5): every card shows ONE TRIAL line under its content; d2's hurts line is marked (warning colour), d3's helps is not; d2 shows its earlier night",
		(await ev(`[...document.querySelectorAll("section.draft")].every((x) => x.querySelectorAll(".trial-line").length === 1)`)) && /^trialhurts · 3 cases · −0\.40/.test(await trialText(1))
		&& (await ev(`document.querySelectorAll("section.draft")[1].querySelector(".trial-line").classList.contains("trial-warn")`)) && !(await ev(`document.querySelectorAll("section.draft")[2].querySelector(".trial-line").classList.contains("trial-warn")`))
		&& /earlier nights: hurts 2026\.12\.15/.test(await ev(`document.querySelectorAll("section.draft")[1].querySelector(".trial-earlier")?.textContent ?? ""`)), await trialText(1));
	check("memory page (R1 T5): a TRIAL line's text is inert (planted markup in it is shown as text; nothing ran, no element made)",
		(await trialText(0)).includes("<script>window.__pwned=1</script>") && (await ev(`window.__pwned === undefined`)) && (await ev(`document.querySelectorAll("img").length`)) === 0, await trialText(0));
	// RSI R1 Task 9: the variants line is its own line, as inert text, never marked; cards without one show none.
	const varText = (i) => ev(`document.querySelectorAll("section.draft")[${i}].querySelector(".trial-variants")?.textContent ?? ""`);
	check("memory page (R1 T9): d3 shows a separate 'variants:' line as text (planted markup inert), unmarked; d1 and d2 show none",
		/^variants: hurts · 6 variants of 2 cases /.test(await varText(2)) && (await varText(2)).includes("<script>window.__pwned=1</script>") && (await ev(`window.__pwned === undefined`))
		&& (await varText(0)) === "" && (await varText(1)) === "" && !(await ev(`document.querySelectorAll("section.draft")[2].querySelector(".trial-line").classList.contains("trial-warn")`)), await varText(2));
	const batchNote = () => ev(`(() => { const x = document.querySelector(".trial-batch"); return x && !x.hidden ? x.textContent : ""; })()`);
	const before = await batchNote();
	await ev(`(document.querySelectorAll("section.draft .pick")[1].click(), true)`); await wait(100);
	const ticked = await batchNote();
	await shot("memory-trial-dark");
	await ev(`(document.querySelectorAll("section.draft .pick")[1].click(), true)`); await wait(100);
	const after = await batchNote();
	check("memory page (R1 T5): ticking the hurts draft shows ONE sentence above the Touch ID button saying how many; unticking hides it",
		before === "" && /^1 of the ticked drafts has a trial verdict of hurts or floor/.test(ticked) && after === ""
		&& (await ev(`document.querySelector(".trial-batch").nextElementSibling === document.querySelector(".confirm-row")`)), `${before}|${ticked}|${after}`);
	await ev(`(document.querySelectorAll("section.draft .pick")[2].click(), true)`); await wait(100);
	const ticked3 = await batchNote();
	await ev(`(document.querySelectorAll("section.draft .pick")[2].click(), true)`); await wait(100);
	check("memory page (R1 T9): ticking a draft whose only 'hurts' is on variants shows no batch sentence (variants never count)", ticked3 === "", ticked3);
	check("memory page: before a review the Touch ID button is disabled and the hash beside it is blank", (await ev(`document.querySelector(".confirm-row .btn.accent").disabled`)) && (await text(".purpose-hex")) === "--------");
	// d1 is over the limits: the review is refused by the broker and the page says why; nothing is written.
	await ev(`(document.querySelectorAll("section.draft .pick")[0].click(), true)`);
	await click(".confirm-row .btn:not(.accent)"); await wait(900);
	await shot("memory-refused-dark");
	check("memory page: reviewing the planted draft is refused (over the limits) and the page says so; no entry written",
		/Not ready/.test(await text("[role=status]") ?? "") && /title|cause/.test(await text("[role=status]") ?? "") && mem.verifyFile().count === 1, await text("[role=status]"));
	// Fix round 1 (review I1): the supersede draft d3 shows the CURRENT m1 it replaces, read-only, with the console hint as text.
	const sec3 = `document.querySelectorAll("section.draft")[2]`;
	check("memory page (fix 1, I1): a supersede draft shows the entry it replaces (m1's title and cause, read-only) under 'Replaces m1'; every draft names its investigation as text with the console hint",
		/replaces m1/i.test(await ev(`${sec3}.querySelector(".replaces-label").textContent`)) && (await ev(`${sec3}.querySelector(".replaces").textContent`)).includes("Controller sensor reads hot after a firmware flash")
		&& (await ev(`${sec3}.querySelector(".replaces").textContent`)).includes("The slot sensor reads 8 C higher") && (await ev(`${sec3}.querySelectorAll(".replaces textarea, .replaces input").length`)) === 0
		&& (await ev(`[...document.querySelectorAll("section.draft")].every((x) => x.textContent.includes("Open the console's Watch feed to read this investigation."))`)) && (await ev(`document.querySelectorAll("a[href^='http']").length`)) === 0,
		await ev(`${sec3}.querySelector(".replaces")?.textContent ?? ""`));
	// d2 alone, with an edit: review shows the hash's first 8 hex beside the Touch ID button; Touch ID confirms it. First the duty
	// typed in capitals: the broker stores it lower-cased, so the page writes it back and asks for another review (review M5).
	await ev(`(document.querySelectorAll("section.draft .pick")[0].click(), document.querySelectorAll("section.draft .pick")[1].click(), true)`);
	await ev(`(() => { const t = document.querySelectorAll("section.draft")[1].querySelector("textarea[name=title]"); t.value = "Disk fills when log rotation is masked"; t.dispatchEvent(new Event("input")); return true; })()`);
	await ev(`(() => { const t = document.querySelectorAll("section.draft")[1].querySelector("input[name=duty]"); t.value = "HEALTH"; t.dispatchEvent(new Event("input")); return true; })()`);
	await click(".confirm-row .btn:not(.accent)"); await wait(900);
	check("memory page (fix 1, M5): when the broker's cleaning changes a field the page writes it back, says so and keeps Touch ID off until another review",
		/cleaned/i.test(await text("[role=status]") ?? "") && (await ev(`document.querySelectorAll("section.draft")[1].querySelector("input[name=duty]").value`)) === "health"
		&& (await ev(`document.querySelector(".confirm-row .btn.accent").disabled`)) && (await text(".purpose-hex")) === "--------", await text("[role=status]"));
	await click(".confirm-row .btn:not(.accent)"); await wait(900);
	const want = batchHash([{ kind: "entry", ...mem.validate({ match: { duty: "health", pattern: "disk filling on lab-db-01" }, title: "Disk fills when log rotation is masked", cause: "logrotate.timer was masked.", fix: "Unmask the timer.", plans: [], refs: [] }).content }]);
	for (const theme of ["dark"]) await shot(`memory-reviewed-${theme}`);
	check("memory page: the review shows the content hash's first 8 hex beside the Touch ID button (the hash the broker binds) and freezes the fields",
		(await text(".purpose-hex")) === want.slice(0, 8) && !(await ev(`document.querySelector(".confirm-row .btn.accent").disabled`)) && (await ev(`document.querySelectorAll("section.draft")[1].querySelector("textarea[name=title]").readOnly`)),
		`${await text(".purpose-hex")} vs ${want.slice(0, 8)}`);
	await click(".confirm-row .btn.accent"); await wait(1500);
	const e1 = mem.allEntries()[1];
	check("memory page: Touch ID (virtual authenticator) confirms the batch: one owner entry from d2 with the edited title, the assertion kept with this page's origin and purpose memory:d2:<hash>; d2 confirmed",
		mem.verifyFile().count === 2 && e1?.author === "owner" && e1.draft === "d2" && e1.title === "Disk fills when log rotation is masked" && e1.assertion?.origin === ORIGIN && e1.assertion?.purpose === `memory:d2:${want}`
		&& mem.getDraft("d2")?.status === "confirmed" && memWrites.length === 1 && /d2 → m2/.test(await text("[role=status]") ?? ""), `${await text("[role=status]")} ${JSON.stringify(e1 ?? null).slice(0, 160)}`);
	// Dismiss d1 (no passkey).
	await go("/approve/memory", "light");
	await click("section.draft .btn.danger"); await wait(900);
	check("memory page: dismissing a draft needs no Touch ID and the broker records it", mem.getDraft("d1")?.status === "dismissed" && /dismissed/.test(await text("[role=status]") ?? ""), await text("[role=status]"));
	await go("/approve/memory", "dark");
	await click("section.draft .btn.danger"); await wait(900); // d3 too
	await go("/approve/memory", "dark");
	check("memory page: with nothing open the page says so", (await text("h1")) === "No memory draft is waiting.");
	await shot("memory-empty-dark");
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
	const expected = (p) => (/status of 404/.test(p) && /p-nosuchplan000/.test(p)) || (/status of 409/.test(p) && /\/ceremony\/passkeys\/register-options/.test(p))
		|| (/status of 400/.test(p) && /\/ceremony\/memory\/options/.test(p)); // Task 3: the planted draft's refused review
	const real = problems.filter((p) => !expected(p));
	check("no exceptions, console errors or CSP reports on any page (the deliberate 404 and first-use 409 aside)", real.length === 0, real.join(" | "));
} finally {
	ws.close(); chrome.kill(); server.close();
	await wait(300);
	rmSync(udd, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
}
console.log(`${failures} failure(s); screenshots in ${SHOTS}`);
process.exit(failures);
